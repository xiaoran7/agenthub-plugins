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
  discoverHermesBinary,
  listModels,
  discoverSessions,
  loadHistory,
  externalToRoute,
  makeInvalidParamsError,
} from "./support.mjs";
export { toPrefixedId, toNativeId, isValidNativeSessionId, isValidProfileName, resolveProfileContext, makeExternalSessionId, parseExternalSessionId, resolveSpawnSpec, buildHermesCliArgs, discoverHermesBinary, parseConfigYamlModels } from "./support.mjs";


const PLUGIN_NAME = "agenthub-hermes-agent-acp";
const PLUGIN_VERSION = "1.0.0";
const PROBE_TIMEOUT_MS = 2000;

function runProbe(profileCtx) {
  const bin = discoverHermesBinary();
  if (!bin) {
    return {
      available: false,
      binary_path: null,
      version: null,
      error: "hermes CLI 未在 PATH 或 ~/.local/bin 中找到",
    };
  }

  const childEnv = buildChildEnv(profileCtx);
  let version = null;
  let versionStatus = null;
  let versionErr = "";

  try {
    const versionArgs = buildHermesCliArgs(bin, ["--version"], profileCtx);
    const versionSpec = resolveSpawnSpec(bin, versionArgs);
    const out = spawnSync(versionSpec.command, versionSpec.args, {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      env: childEnv,
      ...versionSpec.options,
    });
    versionStatus = out.status;
    if (out.status === 0) {
      version = (out.stdout || out.stderr || "").trim().split(/\r?\n/)[0]?.slice(0, 80) || null;
    } else if (out.error) {
      versionErr = out.error.message;
    } else {
      versionErr = (out.stderr || out.stdout || "").trim().slice(0, 200);
    }
  } catch (err) {
    versionErr = err instanceof Error ? err.message : String(err);
  }

  let checkOk = false;
  let checkErr = "";
  try {
    const checkArgs = buildHermesCliArgs(bin, ["--check"], profileCtx);
    const checkSpec = resolveSpawnSpec(bin, checkArgs);
    const out = spawnSync(checkSpec.command, checkSpec.args, {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      env: childEnv,
      ...checkSpec.options,
    });
    if (out.status === 0) {
      checkOk = true;
    } else if (out.error) {
      checkErr = out.error.message;
    } else {
      checkErr = (out.stderr || out.stdout || `hermes acp --check exited with status ${out.status}`)
        .trim()
        .slice(0, 200);
    }
  } catch (err) {
    checkErr = err instanceof Error ? err.message : String(err);
  }

  if (!checkOk) {
    return {
      available: false,
      binary_path: bin,
      version,
      error: checkErr || versionErr || "hermes acp --check failed",
    };
  }

  return {
    available: true,
    binary_path: bin,
    version: version || (versionStatus === 0 ? "unknown" : null),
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
  if (state && state.proc && !state.proc.killed && state.proc.exitCode === null) {
    return state;
  }
  return null;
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
  if (existing && existing.proc && !existing.proc.killed && existing.proc.exitCode === null) {
    return existing;
  }

  const bin = discoverHermesBinary();
  if (!bin) {
    throw new Error("hermes CLI 未在 PATH 或 ~/.local/bin 中找到");
  }

  const cliArgs = buildHermesCliArgs(bin, [], profileCtx);
  const spec = resolveSpawnSpec(bin, cliArgs);
  const proc = spawn(spec.command, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: buildChildEnv(profileCtx, extraMeta),
    ...spec.options,
  });

  // Drain stderr so child never blocks on a full pipe buffer
  if (proc.stderr) {
    proc.stderr.resume();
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

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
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
      const p = state.pending.get(String(msg.id));
      if (p) {
        state.pending.delete(String(msg.id));
        if (msg.error) {
          const err = new Error(msg.error.message || "hermes_acp_error");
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
      permCounter += 1;
      const hostReqId = `hermesperm_${Date.now()}_${permCounter}`;
      hostPermissions.set(hostReqId, { state, childReqId: msg.id });
      const forwarded = { ...msg, id: hostReqId };
      if (forwarded.params?.sessionId) {
        const nativeSid = toNativeId(String(forwarded.params.sessionId));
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

  proc.on("exit", () => {
    for (const [, p] of state.pending.entries()) {
      p.reject(new Error("hermes_acp_exited"));
    }
    state.pending.clear();
    for (const nativeSid of state.sessions.keys()) {
      const byProfile = nativeToRoutes.get(nativeSid);
      if (byProfile) {
        byProfile.delete(profileCtx.key);
        if (byProfile.size === 0) {
          nativeToRoutes.delete(nativeSid);
        }
      }
    }
    state.sessions.clear();
    state.initialized = false;
    state.initPromise = null;
    if (childStates.get(profileCtx.key) === state) {
      childStates.delete(profileCtx.key);
    }
  });

  childStates.set(profileCtx.key, state);
  return state;
}

function childRequest(state, method, params) {
  const id = state.nextId++;
  return new Promise((resolve, reject) => {
    state.pending.set(String(id), { resolve, reject });
    try {
      state.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (err) {
      state.pending.delete(String(id));
      reject(err);
    }
  });
}

function childNotify(state, method, params) {
  if (!state?.proc || state.proc.killed || state.proc.exitCode !== null) return false;
  try {
    state.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    return true;
  } catch {
    return false;
  }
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
        const sent = route.state
          ? childNotify(route.state, "session/cancel", { ...params, sessionId: route.nativeId })
          : false;
        sendResult(id, { cancelled: sent, sessionId: route.externalId });
        break;
      }
      case "session/close": {
        const route = resolveSessionRoute(params.sessionId, params);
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
    if (state.proc && !state.proc.killed) {
      try {
        state.proc.kill();
      } catch {
        // ignore
      }
    }
  }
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
        if (state.proc && !state.proc.killed && state.proc.exitCode === null) {
          const reply = msg.error
            ? { jsonrpc: "2.0", id: childReqId, error: msg.error }
            : { jsonrpc: "2.0", id: childReqId, result: msg.result };
          state.proc.stdin.write(JSON.stringify(reply) + "\n");
        }
      }
      return;
    }
    if (msg.method === "session/cancel" && msg.id === undefined) {
      try {
        const route = resolveSessionRoute(msg.params?.sessionId, msg.params || {});
        if (route.state) {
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

  rl.on("close", () => {
    shutdownChildren();
    process.exit(0);
  });
}
