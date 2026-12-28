import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  toNativeId,
  resolveProfileContext,
  profileHomeHash,
  makeExternalSessionId,
  parseExternalSessionId,
  resolveSpawnSpec,
  buildHermesCliArgs,
  buildChildEnv,
  inspectHermesBinary,
  listModels,
  discoverSessions,
  loadHistory,
  externalToRoute,
  makeInvalidParamsError,
} from "./support.mjs";
export { toPrefixedId, toNativeId, isValidNativeSessionId, isValidProfileName, resolveProfileContext, makeExternalSessionId, parseExternalSessionId, resolveSpawnSpec, buildHermesCliArgs, inspectHermesBinary, discoverHermesBinary, parseConfigYamlModels } from "./support.mjs";


const PLUGIN_NAME = "agenthub-hermes-agent-acp";
const PLUGIN_VERSION = "1.0.1";
const STDERR_CAPTURE_LIMIT = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 2500;
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;

function resolveTimeoutMs(envName, fallbackMs) {
  const raw = String(process.env[envName] || "").trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallbackMs;
}

function formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function createStderrCollector(limit = STDERR_CAPTURE_LIMIT) {
  let text = "";
  let bytes = 0;
  return {
    append(chunk) {
      if (bytes >= limit) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remaining = limit - bytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      text += slice.toString("utf8");
      bytes += slice.length;
    },
    getText() {
      return text.trim();
    },
  };
}

function formatHermesSpawnError(bin, err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return new Error(
      `Failed to launch Hermes CLI (${bin}): permission denied (${code}). Ensure the binary is executable (for example, chmod +x) or update HERMES_BINARY.`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      `Failed to launch Hermes CLI (${bin}): executable or interpreter not found (ENOENT). Verify that Hermes CLI is installed properly or update HERMES_BINARY.`,
    );
  }
  if (code === "ENOEXEC") {
    return new Error(
      `Failed to launch Hermes CLI (${bin}): invalid executable format (ENOEXEC). Verify that HERMES_BINARY points to a runnable executable.`,
    );
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to launch Hermes CLI (${bin}): ${detail}. Verify that Hermes CLI is installed and HERMES_BINARY points to a valid executable.`,
  );
}

function classifyHermesExitDiagnostics(code, signal, stderrText) {
  if (signal) {
    return {
      category: "signal termination",
      hint: "Retry the request or run 'hermes acp --check' in a terminal to check your installation.",
    };
  }
  const text = String(stderrText || "");
  if (
    /\b(unauthenticated|unauthorized|auth(?:entication|orization)?\s*(?:required|failed|error|expired)|invalid\s+api[\s_-]?key|api[\s_-]?key\s+(?:missing|invalid|required)|please\s+(?:sign\s*in|log\s*in|login|authenticate)|not\s+(?:logged|signed)\s+in|401)\b/i.test(
      text,
    )
  ) {
    return {
      category: "authentication error",
      hint: "Verify your Hermes provider credentials or run 'hermes acp --check' in a terminal to sign in.",
    };
  }
  if (/\b(eacces|eperm|permission\s+denied)\b/i.test(text)) {
    return {
      category: "permission error",
      hint: "Check executable and workspace file permissions, then run 'hermes acp --check' in a terminal to verify.",
    };
  }
  if (
    code === 127 ||
    /\b(enoent|command\s+not\s+found|cannot\s+find\s+module|err_module_not_found)\b/i.test(text)
  ) {
    return {
      category: "missing binary or dependency",
      hint: "Verify that Hermes CLI is installed properly or update HERMES_BINARY.",
    };
  }
  if (
    /\b(econnrefused|econnreset|etimedout|enotfound|fetch\s+failed|network\s+error|rate[\s_-]?limit|too\s+many\s+requests|429)\b/i.test(
      text,
    )
  ) {
    return {
      category: "network or rate-limit error",
      hint: "Check your network connection and retry, or run 'hermes acp --check' in a terminal to inspect local diagnostics.",
    };
  }
  return {
    category: "process exit error",
    hint: "Run 'hermes acp --check' in a terminal to inspect local diagnostics and check your installation or profile configuration.",
  };
}

function formatHermesExitError(code, signal, stderrText) {
  const status = signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code ?? "unknown"}`;
  const { category, hint } = classifyHermesExitDiagnostics(code, signal, stderrText);
  return new Error(`Hermes CLI ACP process ${status} (${category}). ${hint}`);
}

function classifyHermesProbeSpawnError(probeLabel, err, timeoutMs) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ETIMEDOUT") {
    return `Hermes CLI ${probeLabel} timed out after ${formatDuration(timeoutMs)} (probe timeout). Run 'hermes acp --check' in a terminal to verify the CLI is responsive.`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `Hermes CLI ${probeLabel} failed (permission error: ${code}). Ensure the binary is executable (for example, chmod +x) or update HERMES_BINARY.`;
  }
  if (code === "ENOENT") {
    return `Hermes CLI ${probeLabel} failed (missing binary or dependency: ENOENT). Verify that Hermes CLI is installed properly or update HERMES_BINARY.`;
  }
  if (code === "ENOEXEC") {
    return `Hermes CLI ${probeLabel} failed (invalid executable: ENOEXEC). Verify that HERMES_BINARY points to a runnable executable.`;
  }
  return `Hermes CLI ${probeLabel} failed (spawn error${code ? `: ${code}` : ""}). Verify that Hermes CLI is installed and HERMES_BINARY points to a valid executable.`;
}

function runProbeStep(bin, subArgs, profileCtx, childEnv, probeTimeoutMs, probeLabel) {
  let spec;
  try {
    spec = resolveSpawnSpec(bin, buildHermesCliArgs(bin, subArgs, profileCtx));
  } catch {
    return {
      ok: false,
      fatal: true,
      error: `Hermes CLI ${probeLabel} failed (invalid executable specification). Verify HERMES_BINARY points to a valid executable.`,
    };
  }
  const out = spawnSync(spec.command, spec.args, {
    encoding: "utf8",
    timeout: probeTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    env: childEnv,
    ...spec.options,
  });
  if (out.error) {
    return {
      ok: false,
      fatal: true,
      error: classifyHermesProbeSpawnError(probeLabel, out.error, probeTimeoutMs),
    };
  }
  if (out.signal) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyHermesExitDiagnostics(out.status, out.signal, stderrText);
    return {
      ok: false,
      fatal: false,
      error: `Hermes CLI ${probeLabel} terminated by signal ${out.signal} (${category}). ${hint}`,
    };
  }
  if (out.status !== 0) {
    const stderrText = String(out.stderr || "").slice(0, STDERR_CAPTURE_LIMIT);
    const { category, hint } = classifyHermesExitDiagnostics(out.status, null, stderrText);
    return {
      ok: false,
      fatal: false,
      error: `Hermes CLI ${probeLabel} exited with code ${out.status ?? "unknown"} (${category}). ${hint}`,
    };
  }
  return {
    ok: true,
    fatal: false,
    stdout: out.stdout || "",
    error: null,
  };
}

function runProbe(profileCtx) {
  const { binary: bin, error: inspectError } = inspectHermesBinary();
  if (!bin) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: inspectError,
    };
  }

  const probeTimeoutMs = resolveTimeoutMs("HERMES_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS);
  const childEnv = buildChildEnv(profileCtx);

  const versionStep = runProbeStep(bin, ["--version"], profileCtx, childEnv, probeTimeoutMs, "version probe");
  if (!versionStep.ok && versionStep.fatal) {
    return {
      available: false,
      binary_path: bin,
      version: null,
      error: versionStep.error,
    };
  }

  let version = null;
  if (versionStep.ok) {
    const firstLine = versionStep.stdout.trim().split(/\r?\n/, 1)[0].trim();
    if (/^(?:hermes(?:[- ]acp)?\s+)?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/i.test(firstLine)) {
      version = firstLine.slice(0, 80);
    }
  }

  const checkStep = runProbeStep(bin, ["--check"], profileCtx, childEnv, probeTimeoutMs, "health check probe");
  if (!checkStep.ok) {
    return {
      available: false,
      binary_path: bin,
      version,
      error: checkStep.error || versionStep.error || "Hermes CLI health check probe failed.",
    };
  }

  return {
    available: true,
    binary_path: bin,
    version: version || (versionStep.ok ? "unknown" : null),
    error: null,
  };
}

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeOut({ jsonrpc: "2.0", id, error: { code, message } });
}

const childStates = new Map();
const nativeToRoutes = new Map();
const hostPermissions = new Map();
let permCounter = 0;

function getRunningChild(profileKey) {
  const state = childStates.get(profileKey);
  if (
    state &&
    state.proc &&
    !state.proc.killed &&
    state.proc.exitCode === null &&
    state.proc.signalCode === null
  ) {
    return state;
  }
  return null;
}

function writeToChild(state, msg) {
  if (
    !state?.proc ||
    state.proc.killed ||
    state.proc.exitCode !== null ||
    state.proc.signalCode !== null ||
    !state.proc.stdin?.writable
  ) {
    return false;
  }
  try {
    state.proc.stdin.write(JSON.stringify(msg) + "\n");
    return true;
  } catch {
    return false;
  }
}

function clearHostPermissionsForChild(state) {
  for (const [hostReqId, entry] of Array.from(hostPermissions.entries())) {
    if (entry.state === state) {
      hostPermissions.delete(hostReqId);
    }
  }
}

function clearHostPermissionsForSession(state, nativeSessionId, { notifyCancelled = false } = {}) {
  for (const [hostReqId, entry] of Array.from(hostPermissions.entries())) {
    if (entry.state !== state) continue;
    if (nativeSessionId && entry.nativeSessionId !== nativeSessionId) continue;
    hostPermissions.delete(hostReqId);
    if (notifyCancelled) {
      writeToChild(state, {
        jsonrpc: "2.0",
        id: entry.childReqId,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
  }
}

function registerSessionRoute(profileCtx, nativeId, externalId) {
  const route = { profileKey: profileCtx.key, profileCtx, nativeId, externalId };
  const state = childStates.get(profileCtx.key);
  if (state) {
    state.sessions.set(nativeId, externalId);
  }
  externalToRoute.set(externalId, route);
  let byProfile = nativeToRoutes.get(nativeId);
  if (!byProfile) {
    byProfile = new Map();
    nativeToRoutes.set(nativeId, byProfile);
  }
  byProfile.set(profileCtx.key, route);
  return route;
}

function unregisterSessionRoute(profileKey, nativeId) {
  const state = childStates.get(profileKey);
  if (state) {
    state.sessions.delete(nativeId);
  }
  const byProfile = nativeToRoutes.get(nativeId);
  if (byProfile) {
    const existing = byProfile.get(profileKey);
    if (existing) {
      externalToRoute.delete(existing.externalId);
    }
    byProfile.delete(profileKey);
    if (byProfile.size === 0) {
      nativeToRoutes.delete(nativeId);
    }
  }
}

function ensureChildState(profileCtx, extraMeta = {}) {
  const existing = childStates.get(profileCtx.key);
  if (
    existing &&
    existing.proc &&
    !existing.proc.killed &&
    existing.proc.exitCode === null &&
    existing.proc.signalCode === null
  ) {
    return existing;
  }

  const { binary: bin, error: inspectError } = inspectHermesBinary();
  if (!bin) {
    throw new Error(inspectError);
  }

  const cliArgs = buildHermesCliArgs(bin, [], profileCtx);
  const spec = resolveSpawnSpec(bin, cliArgs);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: buildChildEnv(profileCtx, extraMeta),
    ...spec.options,
  });

  const stderrCollector = createStderrCollector();
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => stderrCollector.append(chunk));
  }
  if (proc.stdin) {
    proc.stdin.on("error", () => {
      // Handled by proc error/close listeners
    });
  }

  const state = {
    key: profileCtx.key,
    profileCtx,
    proc,
    initialized: false,
    initPromise: null,
    nextId: 1,
    pending: new Map(),
    sessions: new Map(),
  };

  let closed = false;
  const handleChildExit = (err) => {
    if (closed) return;
    closed = true;
    const exitErr =
      err instanceof Error ? err : new Error(err || "Hermes CLI ACP process exited unexpectedly.");
    for (const [, p] of Array.from(state.pending.entries())) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(exitErr);
    }
    state.pending.clear();
    clearHostPermissionsForChild(state);
    state.initialized = false;
    state.initPromise = null;
    if (childStates.get(profileCtx.key) === state) {
      for (const nativeSid of state.sessions.keys()) unregisterSessionRoute(profileCtx.key, nativeSid);
      childStates.delete(profileCtx.key);
    }
  };

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (childStates.get(state.key) !== state) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const key = String(msg.id);
      const p = state.pending.get(key);
      if (p) {
        state.pending.delete(key);
        if (p.timer) clearTimeout(p.timer);
        if (msg.error) {
          const err = new Error(
            msg.error.message ||
              "Hermes CLI ACP returned an unspecified error. Check your Hermes CLI configuration and try again.",
          );
          if (typeof msg.error.code === "number") err.code = msg.error.code;
          p.reject(err);
        } else {
          p.resolve(msg.result ?? null);
        }
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.sessionId) {
      const nativeSid = toNativeId(String(msg.params.sessionId));
      const externalSid =
        state.sessions.get(nativeSid) || makeExternalSessionId(state.profileCtx, nativeSid);
      msg.params.sessionId = externalSid;
      writeOut(msg);
      return;
    }
    if (msg.method === "session/request_permission") {
      const nativeSid = msg.params?.sessionId ? toNativeId(String(msg.params.sessionId)) : "";
      permCounter += 1;
      const hostReqId = `hermesperm_${Date.now()}_${permCounter}`;
      hostPermissions.set(hostReqId, { state, childReqId: msg.id, nativeSessionId: nativeSid });
      const forwarded = { ...msg, id: hostReqId };
      if (forwarded.params?.sessionId) {
        const externalSid =
          state.sessions.get(nativeSid) || makeExternalSessionId(state.profileCtx, nativeSid);
        forwarded.params = {
          ...forwarded.params,
          sessionId: externalSid,
        };
      }
      writeOut(forwarded);
    }
  });

  proc.on("error", (err) => {
    handleChildExit(formatHermesSpawnError(bin, err));
  });

  proc.on("close", (code, signal) => {
    handleChildExit(formatHermesExitError(code, signal, stderrCollector.getText()));
  });

  childStates.set(profileCtx.key, state);
  return state;
}

function childRequest(state, method, params, timeoutMs) {
  const id = state.nextId++;
  const key = String(id);
  const effectiveTimeoutMs =
    timeoutMs !== undefined
      ? timeoutMs
      : method === "session/prompt"
        ? resolveTimeoutMs("HERMES_ACP_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)
        : resolveTimeoutMs("HERMES_ACP_REQUEST_TIMEOUT_MS", DEFAULT_CONTROL_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    let timer = null;
    if (effectiveTimeoutMs > 0) {
      timer = setTimeout(() => {
        if (!state.pending.has(key)) return;
        state.pending.delete(key);
        if (method === "initialize" && !state.initialized) {
          clearHostPermissionsForChild(state);
          if (state.proc.exitCode === null && state.proc.signalCode === null) state.proc.kill("SIGKILL");
          state.initialized = false;
          state.initPromise = null;
          if (childStates.get(state.key) === state) {
            childStates.delete(state.key);
          }
        } else if (method === "session/prompt") {
          const nativeSid = params?.sessionId ? toNativeId(String(params.sessionId)) : "";
          if (nativeSid) {
            clearHostPermissionsForSession(state, nativeSid, { notifyCancelled: true });
            childNotify(state, "session/cancel", { sessionId: nativeSid });
          }
        }
        reject(
          new Error(
            `Hermes CLI request '${method}' timed out after ${formatDuration(effectiveTimeoutMs)}. Run 'hermes acp --check' in a terminal to verify the CLI is responsive.`,
          ),
        );
      }, effectiveTimeoutMs);
    }

    state.pending.set(key, { resolve, reject, timer });
    const ok = writeToChild(state, { jsonrpc: "2.0", id, method, params });
    if (!ok) {
      state.pending.delete(key);
      if (timer) clearTimeout(timer);
      reject(new Error("Hermes CLI ACP stdin is not writable. Retry or restart the session."));
    }
  });
}

function childNotify(state, method, params) {
  return writeToChild(state, { jsonrpc: "2.0", method, params });
}

async function ensureChildInit(profileCtx, extraMeta = {}) {
  const state = ensureChildState(profileCtx, extraMeta);
  if (state.initialized) return state;
  if (!state.initPromise) {
    state.initPromise = childRequest(state, "initialize", {
      protocolVersion: "1.0",
      clientInfo: { name: "AgentHub", version: "2.8.0" },
      clientCapabilities: {},
    })
      .then(() => {
        state.initialized = true;
        return state;
      })
      .catch((err) => {
        state.initPromise = null;
        throw err;
      });
  }
  return state.initPromise;
}

function resolveSessionRoute(rawSessionId, params = {}) {
  const parsed = parseExternalSessionId(rawSessionId);
  if (!parsed) {
    throw makeInvalidParamsError(`Invalid sessionId: ${String(rawSessionId || "")}`);
  }
  const reqProfileCtx = resolveProfileContext(process.env, params);

  if (parsed.scoped) {
    const registered = externalToRoute.get(parsed.externalId);
    let targetProfileCtx = registered ? registered.profileCtx : null;
    if (!targetProfileCtx) {
      if (parsed.scopeType === "profile") {
        targetProfileCtx = resolveProfileContext(process.env, {
          _meta: { profile: parsed.profileName },
        });
      } else if (
        parsed.scopeType === "home" &&
        reqProfileCtx.hasExplicitMeta &&
        profileHomeHash(reqProfileCtx.key) === parsed.homeHash
      ) {
        targetProfileCtx = reqProfileCtx;
      } else {
        throw makeInvalidParamsError(`Unknown scoped sessionId: ${String(rawSessionId || "")}`);
      }
    }
    if (reqProfileCtx.hasExplicitMeta && reqProfileCtx.key !== targetProfileCtx.key) {
      throw makeInvalidParamsError(
        `Session ${String(rawSessionId || "")} does not belong to requested profile`,
      );
    }
    return {
      profileCtx: targetProfileCtx,
      nativeId: parsed.nativeId,
      externalId: parsed.externalId,
      state: getRunningChild(targetProfileCtx.key),
    };
  }

  if (reqProfileCtx.hasExplicitMeta) {
    const existing = nativeToRoutes.get(parsed.nativeId)?.get(reqProfileCtx.key);
    const externalId = existing
      ? existing.externalId
      : makeExternalSessionId(reqProfileCtx, parsed.nativeId);
    return {
      profileCtx: reqProfileCtx,
      nativeId: parsed.nativeId,
      externalId,
      state: getRunningChild(reqProfileCtx.key),
    };
  }

  const byProfile = nativeToRoutes.get(parsed.nativeId);
  if (byProfile && byProfile.size > 1) {
    throw makeInvalidParamsError(
      `Ambiguous sessionId "${String(rawSessionId || "")}" exists in multiple profiles; specify _meta.profile or use the scoped sessionId`,
    );
  }
  if (byProfile && byProfile.size === 1) {
    const onlyRoute = byProfile.values().next().value;
    return {
      profileCtx: onlyRoute.profileCtx,
      nativeId: onlyRoute.nativeId,
      externalId: onlyRoute.externalId,
      state: getRunningChild(onlyRoute.profileKey),
    };
  }

  return {
    profileCtx: reqProfileCtx,
    nativeId: parsed.nativeId,
    externalId: makeExternalSessionId(reqProfileCtx, parsed.nativeId),
    state: getRunningChild(reqProfileCtx.key),
  };
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: params.protocolVersion || "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: true },
          capabilities: {
            discover: true,
            launch: true,
            resume: true,
            models: true,
            history: true,
            approvals: true,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const profileCtx = resolveProfileContext(process.env, params);
        sendResult(id, runProbe(profileCtx));
        break;
      }
      case "agenthub/discover": {
        const profileCtx = resolveProfileContext(process.env, params);
        sendResult(id, { sessions: await discoverSessions(profileCtx) });
        break;
      }
      case "agenthub/models": {
        const profileCtx = resolveProfileContext(process.env, params);
        sendResult(id, { models: listModels(profileCtx) });
        break;
      }
      case "agenthub/history": {
        const profileCtx = resolveProfileContext(process.env, params);
        sendResult(id, { items: await loadHistory(profileCtx, String(params.sessionId || "")) });
        break;
      }
      case "session/new": {
        const profileCtx = resolveProfileContext(process.env, params);
        const state = await ensureChildInit(profileCtx, params._meta);
        const res = await childRequest(state, "session/new", params);
        const nativeSid = res?.sessionId ? toNativeId(String(res.sessionId)) : "";
        const externalSid = nativeSid ? makeExternalSessionId(profileCtx, nativeSid) : "";
        if (nativeSid) {
          registerSessionRoute(profileCtx, nativeSid, externalSid);
        }
        sendResult(id, { ...res, sessionId: externalSid });
        break;
      }
      case "session/load": {
        const route = resolveSessionRoute(params.sessionId, params);
        const state = await ensureChildInit(route.profileCtx, params._meta);
        const nextParams = { ...params, sessionId: route.nativeId };
        const res = await childRequest(state, "session/load", nextParams);
        registerSessionRoute(route.profileCtx, route.nativeId, route.externalId);
        sendResult(id, { ...res, sessionId: route.externalId });
        break;
      }
      case "session/resume": {
        const route = resolveSessionRoute(params.sessionId, params);
        const state = await ensureChildInit(route.profileCtx, params._meta);
        const nextParams = { ...params, sessionId: route.nativeId };
        const res = await childRequest(state, "session/resume", nextParams);
        registerSessionRoute(route.profileCtx, route.nativeId, route.externalId);
        sendResult(id, { ...res, sessionId: route.externalId });
        break;
      }
      case "session/prompt": {
        const route = resolveSessionRoute(params.sessionId, params);
        const state = route.state || (await ensureChildInit(route.profileCtx, params._meta));
        registerSessionRoute(route.profileCtx, route.nativeId, route.externalId);
        const nextParams = { ...params, sessionId: route.nativeId };
        const res = await childRequest(state, "session/prompt", nextParams);
        sendResult(id, res);
        break;
      }
      case "session/cancel": {
        const route = resolveSessionRoute(params.sessionId, params);
        if (route.state) {
          clearHostPermissionsForSession(route.state, route.nativeId, { notifyCancelled: true });
        }
        const sent = route.state
          ? childNotify(route.state, "session/cancel", { ...params, sessionId: route.nativeId })
          : false;
        sendResult(id, { cancelled: sent, sessionId: route.externalId });
        break;
      }
      case "session/close": {
        const route = resolveSessionRoute(params.sessionId, params);
        if (route.state) {
          clearHostPermissionsForSession(route.state, route.nativeId, { notifyCancelled: true });
        }
        unregisterSessionRoute(route.profileCtx.key, route.nativeId);
        if (route.state) {
          const res = await childRequest(route.state, "session/close", {
            ...params,
            sessionId: route.nativeId,
          });
          sendResult(id, { ...res, sessionId: route.externalId });
        } else {
          sendResult(id, { closed: true, sessionId: route.externalId });
        }
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : -32000;
    sendError(id, code, err instanceof Error ? err.message : String(err));
  }
}

function shutdownChildren() {
  for (const state of childStates.values()) {
    const proc = state.proc;
    if (proc.exitCode !== null || proc.signalCode !== null) continue;
    proc.stdin.end();
    proc.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }, 500);
    proc.once("exit", () => clearTimeout(timer));
  }
  hostPermissions.clear();
  childStates.clear();
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const pendingPerm = hostPermissions.get(String(msg.id));
      if (pendingPerm) {
        hostPermissions.delete(String(msg.id));
        const { state, childReqId } = pendingPerm;
        const reply = msg.error
          ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
          : { jsonrpc: "2.0", id: childReqId, result: msg.result };
        writeToChild(state, reply);
      }
      return;
    }
    if (msg.method === "session/cancel" && msg.id === undefined) {
      try {
        const route = resolveSessionRoute(msg.params?.sessionId, msg.params || {});
        if (route.state) {
          clearHostPermissionsForSession(route.state, route.nativeId, { notifyCancelled: true });
          childNotify(route.state, "session/cancel", {
            ...(msg.params || {}),
            sessionId: route.nativeId,
          });
        }
      } catch {
        // ignore malformed or ambiguous cancel notification
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleRequest(msg);
    }
  });

  rl.on("close", shutdownChildren);
  process.once("SIGTERM", () => rl.close());
  process.once("SIGINT", () => rl.close());
}
