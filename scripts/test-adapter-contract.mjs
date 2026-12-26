import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHARED_FAKE_CLI = path.join(REPO_ROOT, "examples", "minimal-acp", "fixtures", "fake-cli.mjs");

const RESERVED_NATIVE_AGENTS = new Set([
  "antigravity",
  "codex",
  "claude_desktop",
  "claude_code",
  "claude",
  "deepseek_harness",
  "acp",
]);

const RESERVED_PREFIXES = [
  "codex",
  "claude_",
  "antigravity_",
  "acp_",
  "deepseek_harness",
];

const FORBIDDEN_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SHELL",
  "IFS",
  "BASH_ENV",
  "ENV",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
]);

const FORBIDDEN_NODE_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--experimental-vm-modules",
]);

const FORBIDDEN_NODE_FLAG_PREFIXES = [
  "--eval=",
  "--print=",
  "--require=",
  "--import=",
  "--loader=",
  "--experimental-loader=",
];

const KNOWN_CAPABILITIES = [
  "discover",
  "launch",
  "resume",
  "models",
  "history",
  "approvals",
];

const SHELL_METACHAR_CASES = [
  ["&", "--version&calc"],
  ["|", "--version|whoami"],
  ["<", "--version<input.txt"],
  [">", "--version>output.txt"],
  ["^", "--version^foo"],
  ["%", "%TEMP%"],
  ["!", "!PATH!"],
  ['"', '"quoted"'],
  ["'", "'quoted'"],
  ["CR", "line1\rline2"],
  ["LF", "line1\nline2"],
];

function printUsage() {
  console.log(
    "Usage: node scripts/test-adapter-contract.mjs --dir <plugin-dir> [--cli-env <ENV_VAR>] [--fake-cli <path>]",
  );
}

function parseArgs(argv) {
  let dir = null;
  let cliEnv = null;
  let fakeCli = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg === "--dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("--dir requires a directory path");
      dir = path.resolve(next);
      i += 1;
    } else if (arg === "--cli-env") {
      const next = argv[i + 1];
      if (!next) throw new Error("--cli-env requires an environment variable name");
      cliEnv = next.trim();
      i += 1;
    } else if (arg === "--fake-cli") {
      const next = argv[i + 1];
      if (!next) throw new Error("--fake-cli requires a file path");
      fakeCli = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!dir) {
    throw new Error("Missing required argument: --dir <plugin-dir>");
  }

  return { dir, cliEnv, fakeCli };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateRelativePath(rel, fieldName) {
  assert.equal(typeof rel, "string", `${fieldName} must be a string`);
  const trimmed = rel.trim();
  assert.ok(trimmed.length > 0, `${fieldName} must not be empty`);
  assert.ok(
    !trimmed.startsWith("/") &&
      !trimmed.startsWith("\\") &&
      !trimmed.includes("\\") &&
      !trimmed.includes(":") &&
      !trimmed.includes("\0"),
    `${fieldName} contains unsafe path characters: ${rel}`,
  );
  const parts = trimmed.split("/");
  for (const part of parts) {
    assert.ok(
      part.length > 0 && part !== "." && part !== "..",
      `${fieldName} contains unsafe path segment: ${rel}`,
    );
  }
  return parts.join(path.sep);
}

function isForbiddenNodeArg(arg) {
  const trimmed = String(arg).trim();
  if (FORBIDDEN_NODE_FLAGS.has(trimmed)) return true;
  return FORBIDDEN_NODE_FLAG_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function validateIdentifierToken(value, fieldName) {
  assert.equal(typeof value, "string", `${fieldName} entry must be a string`);
  const trimmed = value.trim();
  assert.ok(
    trimmed.length >= 4 && trimmed.length <= 64,
    `${fieldName} "${value}" must be 4..64 characters (got ${trimmed.length})`,
  );
  const lower = trimmed.toLowerCase();
  const bare = lower.replace(/_+$/, "");
  assert.ok(
    !RESERVED_NATIVE_AGENTS.has(lower) &&
      !RESERVED_NATIVE_AGENTS.has(bare) &&
      !RESERVED_PREFIXES.some((prefix) => lower.startsWith(prefix)),
    `${fieldName} "${trimmed}" conflicts with a reserved native agent identifier`,
  );
}

function validateManifest(pluginDir) {
  assert.ok(
    fs.existsSync(pluginDir) && fs.statSync(pluginDir).isDirectory(),
    `Plugin directory does not exist: ${pluginDir}`,
  );

  const manifestPath = path.join(pluginDir, "plugin.json");
  assert.ok(
    fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile(),
    `Missing plugin.json in ${pluginDir}`,
  );

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  assert.ok(isPlainObject(manifest), "plugin.json must contain a JSON object");

  // Schema version & core metadata
  assert.equal(manifest.schema_version, 1, "manifest.schema_version must be 1");
  assert.equal(typeof manifest.id, "string", "manifest.id must be a string");
  const id = manifest.id.trim();
  assert.match(
    id,
    /^[a-z][a-z0-9_-]{1,63}$/,
    `manifest.id "${manifest.id}" must be 2..64 chars matching ^[a-z][a-z0-9_-]{1,63}$`,
  );
  assert.ok(
    !RESERVED_NATIVE_AGENTS.has(id.toLowerCase()),
    `manifest.id "${id}" is a reserved native agent ID`,
  );
  assert.ok(
    typeof manifest.name === "string" && manifest.name.trim().length > 0,
    "manifest.name must be a non-empty string",
  );
  assert.ok(
    typeof manifest.version === "string" && manifest.version.trim().length > 0,
    "manifest.version must be a non-empty string",
  );

  // Identifiers: session_prefix, session_prefixes, aliases
  const effectiveSessionPrefix =
    typeof manifest.session_prefix === "string" && manifest.session_prefix.trim().length > 0
      ? manifest.session_prefix.trim()
      : `${id}_`;
  validateIdentifierToken(effectiveSessionPrefix, "session_prefix");

  const effectiveSessionPrefixes = [effectiveSessionPrefix];
  if (manifest.session_prefixes !== undefined) {
    assert.ok(Array.isArray(manifest.session_prefixes), "manifest.session_prefixes must be an array");
    for (const prefix of manifest.session_prefixes) {
      validateIdentifierToken(prefix, "session_prefixes");
      const trimmed = prefix.trim();
      if (!effectiveSessionPrefixes.includes(trimmed)) {
        effectiveSessionPrefixes.push(trimmed);
      }
    }
  }

  if (manifest.aliases !== undefined) {
    assert.ok(Array.isArray(manifest.aliases), "manifest.aliases must be an array");
    for (const alias of manifest.aliases) {
      validateIdentifierToken(alias, "aliases");
    }
  }

  // Icon file
  const iconRel = validateRelativePath(manifest.icon, "icon");
  const iconAbs = path.join(pluginDir, iconRel);
  assert.ok(
    fs.existsSync(iconAbs) && fs.statSync(iconAbs).isFile(),
    `manifest.icon file does not exist: ${iconAbs}`,
  );

  // Runtime spec & security constraints
  assert.ok(isPlainObject(manifest.runtime), "manifest.runtime must be an object");
  assert.equal(
    manifest.runtime.protocol,
    "acp",
    `manifest.runtime.protocol must be "acp" (got ${JSON.stringify(manifest.runtime.protocol)})`,
  );
  assert.equal(
    typeof manifest.runtime.command,
    "string",
    "manifest.runtime.command must be a string",
  );
  const cmd = manifest.runtime.command.trim();
  assert.equal(
    cmd.toLowerCase(),
    "node",
    `manifest.runtime.command must be "node" for portable ACP plugins (got ${JSON.stringify(cmd)})`,
  );

  if (manifest.runtime.env !== undefined) {
    assert.ok(isPlainObject(manifest.runtime.env), "manifest.runtime.env must be an object");
    for (const key of Object.keys(manifest.runtime.env)) {
      const upper = key.trim().toUpperCase();
      assert.ok(
        !FORBIDDEN_ENV_KEYS.has(upper),
        `manifest.runtime.env contains forbidden key "${key}"`,
      );
    }
  }

  assert.ok(
    Array.isArray(manifest.runtime.args) && manifest.runtime.args.length > 0,
    "manifest.runtime.args must be a non-empty array",
  );
  for (const arg of manifest.runtime.args) {
    assert.equal(typeof arg, "string", "manifest.runtime.args entries must be strings");
    assert.ok(!isForbiddenNodeArg(arg), `manifest.runtime.args contains forbidden Node flag "${arg}"`);
  }

  const firstArg = manifest.runtime.args[0];
  const lowerFirst = firstArg.trim().toLowerCase();
  assert.ok(
    lowerFirst.endsWith(".mjs") || lowerFirst.endsWith(".js"),
    `manifest.runtime.args[0] must be a .mjs or .js entrypoint (got "${firstArg}")`,
  );
  const entryRel = validateRelativePath(firstArg, "runtime.args[0]");
  const entryAbs = path.join(pluginDir, entryRel);
  assert.ok(
    fs.existsSync(entryAbs) && fs.statSync(entryAbs).isFile(),
    `Adapter entrypoint file does not exist: ${entryAbs}`,
  );

  // Capabilities
  assert.ok(isPlainObject(manifest.capabilities), "manifest.capabilities must be an object");
  const capabilities = {};
  for (const cap of KNOWN_CAPABILITIES) {
    if (manifest.capabilities[cap] !== undefined) {
      assert.equal(
        typeof manifest.capabilities[cap],
        "boolean",
        `manifest.capabilities.${cap} must be a boolean`,
      );
      capabilities[cap] = manifest.capabilities[cap];
    } else {
      capabilities[cap] = cap !== "approvals";
    }
  }

  return {
    manifest,
    entryAbs,
    effectiveSessionPrefix,
    effectiveSessionPrefixes,
    capabilities,
  };
}

function createAdapterSession(pluginDir, manifest, envOverrides) {
  const args = [...manifest.runtime.args];
  args[0] = path.join(pluginDir, validateRelativePath(args[0], "runtime.args[0]"));

  const child = spawn(process.execPath, args, {
    cwd: pluginDir,
    env: {
      ...process.env,
      ...(manifest.runtime.env || {}),
      ...envOverrides,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  const responseCounts = new Map();
  const duplicateResponses = [];
  const notifications = [];
  const notificationWaiters = [];
  const nonJsonLines = [];
  let stderrBuf = "";
  let exited = false;
  let exitInfo = null;
  let nextId = 1;

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk;
  });

  const formatDiagnostics = () => {
    const parts = [];
    if (exitInfo) parts.push(`exit=${exitInfo}`);
    if (nonJsonLines.length > 0) {
      parts.push(`stdout=${JSON.stringify(nonJsonLines.slice(0, 3).join(" | ").slice(0, 200))}`);
    }
    if (stderrBuf.trim()) {
      parts.push(`stderr=${JSON.stringify(stderrBuf.trim().slice(0, 300))}`);
    }
    return parts.length > 0 ? ` (${parts.join(", ")})` : "";
  };

  const rejectAllPending = (reason) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${reason}${formatDiagnostics()}`));
      pending.delete(id);
    }
  };

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith("{")) {
      nonJsonLines.push(trimmed);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      nonJsonLines.push(trimmed);
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const count = (responseCounts.get(msg.id) || 0) + 1;
      responseCounts.set(msg.id, count);
      if (count > 1) {
        duplicateResponses.push(msg);
        return;
      }
      if (pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
      return;
    }
    if (typeof msg.method === "string" && msg.id === undefined) {
      notifications.push(msg);
      for (let i = notificationWaiters.length - 1; i >= 0; i -= 1) {
        const waiter = notificationWaiters[i];
        if (waiter.predicate(msg)) {
          clearTimeout(waiter.timer);
          notificationWaiters.splice(i, 1);
          waiter.resolve(msg);
        }
      }
    }
  });

  child.on("error", (err) => {
    exited = true;
    exitInfo = `error:${err.message}`;
    rejectAllPending(`Adapter process error`);
  });

  child.on("close", (code, signal) => {
    exited = true;
    exitInfo = signal ? `signal:${signal}` : `code:${code}`;
    rejectAllPending("Adapter exited before responding to JSON-RPC request");
  });

  function requestRaw(method, params = {}, timeoutMs = 5000) {
    if (exited) {
      return Promise.reject(
        new Error(`Adapter already exited before calling ${method}${formatDiagnostics()}`),
      );
    }
    return new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${method}${formatDiagnostics()}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async function request(method, params = {}, timeoutMs = 5000) {
    const resp = await requestRaw(method, params, timeoutMs);
    if (resp.error) {
      throw new Error(
        `RPC ${method} failed (code ${resp.error.code}): ${resp.error.message || "unknown error"}`,
      );
    }
    return resp.result;
  }

  function notify(method, params = {}) {
    if (!exited) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    }
  }

  function waitForNotification(predicate, timeoutMs = 1000) {
    const existing = notifications.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const idx = notificationWaiters.indexOf(waiter);
          if (idx >= 0) notificationWaiters.splice(idx, 1);
          resolve(null);
        }, timeoutMs),
      };
      notificationWaiters.push(waiter);
    });
  }

  function close() {
    rl.close();
    for (const waiter of notificationWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    for (const [, entry] of pending.entries()) {
      clearTimeout(entry.timer);
    }
    pending.clear();
    if (!exited && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }

  return {
    requestRaw,
    request,
    notify,
    waitForNotification,
    notifications,
    responseCounts,
    duplicateResponses,
    close,
  };
}

function buildCliEnv(cliEnvName, cliPath, extra = {}) {
  const env = {
    AGENTHUB_TEST_CLI_BIN: cliPath,
    ...extra,
  };
  if (cliEnvName) {
    env[cliEnvName] = cliPath;
  }
  return env;
}

async function runScenarioA(ctx, fakeCliPath, cliEnvName, tmpDir) {
  const tmpHome = path.join(tmpDir, "home-a");
  const tmpWork = path.join(tmpDir, "work-a");
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpWork, { recursive: true });

  const session = createAdapterSession(
    ctx.pluginDir,
    ctx.manifest,
    buildCliEnv(cliEnvName, fakeCliPath, { HOME: tmpHome, USERPROFILE: tmpHome }),
  );
  try {
    const init = await session.request("initialize", { protocolVersion: "1.0" });
    assert.ok(
      typeof init?.protocolVersion === "string" && init.protocolVersion.length > 0,
      "initialize must return a non-empty protocolVersion",
    );

    if (isPlainObject(init.capabilities)) {
      for (const cap of KNOWN_CAPABILITIES) {
        if (init.capabilities[cap] !== undefined) {
          assert.equal(
            init.capabilities[cap],
            ctx.capabilities[cap],
            `initialize.capabilities.${cap} (${init.capabilities[cap]}) does not match plugin.json (${ctx.capabilities[cap]})`,
          );
        }
      }
    }

    const probe = await session.request("agenthub/probe", {});
    assert.equal(
      probe?.available,
      true,
      `Scenario A: agenthub/probe must return available: true (got ${JSON.stringify(probe)})`,
    );
    assert.ok(
      typeof probe.binary_path === "string" && probe.binary_path.length > 0,
      "Scenario A: agenthub/probe must return a non-empty binary_path",
    );

    // Capability-to-RPC alignment checks for claimed true capabilities
    if (ctx.capabilities.discover) {
      const discResp = await session.requestRaw("agenthub/discover", {});
      assert.notEqual(
        discResp.error?.code,
        -32601,
        "manifest.capabilities.discover is true, but agenthub/discover returned -32601",
      );
      assert.ok(
        Array.isArray(discResp.result?.sessions),
        "agenthub/discover must return { sessions: [...] }",
      );
    }

    if (ctx.capabilities.models) {
      const modelsResp = await session.requestRaw("agenthub/models", {});
      assert.notEqual(
        modelsResp.error?.code,
        -32601,
        "manifest.capabilities.models is true, but agenthub/models returned -32601",
      );
      assert.ok(
        Array.isArray(modelsResp.result?.models),
        "agenthub/models must return { models: [...] }",
      );
    }

    if (ctx.capabilities.history) {
      const histResp = await session.requestRaw("agenthub/history", {
        sessionId: `${ctx.effectiveSessionPrefix}contract_check`,
        cwd: tmpWork,
      });
      assert.notEqual(
        histResp.error?.code,
        -32601,
        "manifest.capabilities.history is true, but agenthub/history returned -32601",
      );
      assert.ok(
        Array.isArray(histResp.result?.items),
        "agenthub/history must return { items: [...] }",
      );
    }

    if (ctx.capabilities.resume) {
      const loadResp = await session.requestRaw("session/load", {
        sessionId: `${ctx.effectiveSessionPrefix}contract_check`,
        cwd: tmpWork,
        mcpServers: [],
      });
      assert.notEqual(
        loadResp.error?.code,
        -32601,
        "manifest.capabilities.resume is true, but session/load returned -32601",
      );
    }

    const created = await session.request("session/new", { cwd: tmpWork, mcpServers: [] });
    assert.ok(
      typeof created?.sessionId === "string" && created.sessionId.length > 0,
      "session/new must return a non-empty sessionId",
    );
    assert.ok(
      ctx.effectiveSessionPrefixes.some((prefix) => created.sessionId.startsWith(prefix)),
      `session/new sessionId "${created.sessionId}" must start with one of ${JSON.stringify(ctx.effectiveSessionPrefixes)}`,
    );

    const promptResult = await session.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Hello ACP contract test" }],
    });
    assert.ok(
      typeof promptResult?.stopReason === "string" && promptResult.stopReason.length > 0,
      "session/prompt must return a non-empty stopReason",
    );
    assert.notEqual(
      promptResult.stopReason,
      "cancelled",
      "Scenario A: session/prompt should not resolve as cancelled",
    );

    const updates = session.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === created.sessionId,
    );
    assert.ok(
      updates.length >= 1,
      "Scenario A: session/prompt must emit at least one session/update notification",
    );
    assert.ok(
      typeof updates[0].params?.update?.sessionUpdate === "string",
      "Scenario A: session/update notification must include params.update.sessionUpdate",
    );
    assert.equal(
      session.duplicateResponses.length,
      0,
      `Scenario A: duplicate JSON-RPC responses detected: ${JSON.stringify(session.duplicateResponses)}`,
    );
  } finally {
    session.close();
  }
}

async function runScenarioB(ctx, cliEnvName, tmpDir) {
  const tmpHome = path.join(tmpDir, "home-b");
  const tmpWork = path.join(tmpDir, "work-b");
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpWork, { recursive: true });

  const missingBin = path.join(tmpDir, "definitely-missing-cli-binary");
  const session = createAdapterSession(
    ctx.pluginDir,
    ctx.manifest,
    buildCliEnv(cliEnvName, missingBin, { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "" }),
  );
  try {
    await session.request("initialize", { protocolVersion: "1.0" });

    const probe = await session.request("agenthub/probe", {});
    assert.equal(
      probe?.available,
      false,
      `Scenario B: agenthub/probe must return available: false when CLI is missing (got ${JSON.stringify(probe)})`,
    );
    assert.ok(
      typeof probe.error === "string" && probe.error.trim().length > 0,
      "Scenario B: agenthub/probe must include an actionable non-empty error string",
    );

    const created = await session.request("session/new", { cwd: tmpWork, mcpServers: [] });
    const promptResp = await session.requestRaw("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Hello without CLI" }],
    });
    assert.ok(
      isPlainObject(promptResp.error) &&
        typeof promptResp.error.code === "number" &&
        typeof promptResp.error.message === "string" &&
        promptResp.error.message.trim().length > 0,
      `Scenario B: session/prompt must return a structured JSON-RPC error when CLI is missing (got ${JSON.stringify(promptResp)})`,
    );

    // Verify adapter remained alive after returning the error
    const probeAfter = await session.request("agenthub/probe", {});
    assert.equal(probeAfter?.available, false, "Scenario B: adapter crashed after session/prompt error");
    assert.equal(
      session.duplicateResponses.length,
      0,
      `Scenario B: duplicate JSON-RPC responses detected: ${JSON.stringify(session.duplicateResponses)}`,
    );
  } finally {
    session.close();
  }
}

async function runScenarioC(ctx, fakeCliPath, cliEnvName, tmpDir) {
  const tmpHome = path.join(tmpDir, "home-c");
  const tmpWork = path.join(tmpDir, "work-c");
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpWork, { recursive: true });

  const session = createAdapterSession(
    ctx.pluginDir,
    ctx.manifest,
    buildCliEnv(cliEnvName, fakeCliPath, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AGENTHUB_TEST_CLI_DELAY_MS: "500",
      MINIMAL_CLI_DELAY_MS: "500",
    }),
  );
  try {
    await session.request("initialize", { protocolVersion: "1.0" });
    const created = await session.request("session/new", { cwd: tmpWork, mcpServers: [] });

    const prompt1Promise = session.requestRaw(
      "session/prompt",
      {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "First slow task" }],
      },
      5000,
    );

    await session.waitForNotification(
      (n) => n.method === "session/update" && n.params?.sessionId === created.sessionId,
      500,
    );

    const prompt2Promise = session.requestRaw(
      "session/prompt",
      {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Second concurrent task" }],
      },
      5000,
    );

    await new Promise((resolve) => setTimeout(resolve, 100));
    session.notify("session/cancel", { sessionId: created.sessionId });

    const [prompt1Resp, prompt2Resp] = await Promise.all([prompt1Promise, prompt2Promise]);
    assert.equal(
      prompt1Resp.error,
      undefined,
      `Scenario C: cancelled session/prompt returned unexpected error: ${JSON.stringify(prompt1Resp.error)}`,
    );
    assert.equal(
      prompt1Resp.result?.stopReason,
      "cancelled",
      `Scenario C: expected stopReason "cancelled" (got ${JSON.stringify(prompt1Resp.result)})`,
    );

    const prompt2Rejected =
      isPlainObject(prompt2Resp.error) && typeof prompt2Resp.error.code === "number";
    const prompt2Serialized =
      prompt2Resp.error === undefined &&
      (prompt2Resp.result?.stopReason === "cancelled" ||
        prompt2Resp.result?.stopReason === "end_turn");
    assert.ok(
      prompt2Rejected || prompt2Serialized,
      `Scenario C: concurrent same-session prompt must be rejected with a JSON-RPC error or serialized cleanly (got ${JSON.stringify(prompt2Resp)})`,
    );

    const updatesAtSettle = session.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === created.sessionId,
    ).length;

    // Wait longer than the fake CLI delay to verify no stale output arrives from a leaked child
    await new Promise((resolve) => setTimeout(resolve, 650));

    const updatesAfterQuiet = session.notifications.filter(
      (n) => n.method === "session/update" && n.params?.sessionId === created.sessionId,
    );
    assert.equal(
      updatesAfterQuiet.length,
      updatesAtSettle,
      `Scenario C: received ${updatesAfterQuiet.length - updatesAtSettle} stale session/update notification(s) after cancellation settled`,
    );

    const staleFromFirst = updatesAfterQuiet.find((n) =>
      String(n.params?.update?.content?.text || "").includes("Completed: First slow task"),
    );
    assert.equal(
      staleFromFirst,
      undefined,
      `Scenario C: received stale completion output from cancelled prompt: ${JSON.stringify(staleFromFirst)}`,
    );

    assert.equal(
      session.duplicateResponses.length,
      0,
      `Scenario C: duplicate JSON-RPC responses detected: ${JSON.stringify(session.duplicateResponses)}`,
    );
    assert.equal(
      session.responseCounts.get(prompt1Resp.id),
      1,
      `Scenario C: first session/prompt request must settle exactly once (got ${session.responseCounts.get(prompt1Resp.id)})`,
    );
    assert.equal(
      session.responseCounts.get(prompt2Resp.id),
      1,
      `Scenario C: second session/prompt request must settle exactly once (got ${session.responseCounts.get(prompt2Resp.id)})`,
    );
  } finally {
    session.close();
  }
}

async function runScenarioD(ctx, tmpDir) {
  const mod = await import(pathToFileURL(ctx.entryAbs).href);
  assert.equal(
    typeof mod.resolveSpawnSpec,
    "function",
    `Scenario D: ${path.basename(ctx.entryAbs)} must export resolveSpawnSpec(bin, args, platform) with an isMain guard`,
  );

  const shimDir = path.join(tmpDir, "npm-shims");
  const targetDir = path.join(shimDir, "node_modules", "@acme", "cli", "dist");
  fs.mkdirSync(targetDir, { recursive: true });
  const jsTarget = path.join(targetDir, "index.js");
  fs.writeFileSync(jsTarget, "console.log('1.0.0');\n", "utf8");

  const npmCmd = path.join(shimDir, "tool.cmd");
  fs.writeFileSync(
    npmCmd,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@acme\\cli\\dist\\index.js" %*\r\n',
    "utf8",
  );

  const resolvedNpm = mod.resolveSpawnSpec(npmCmd, ["--version"], "win32");
  assert.equal(
    resolvedNpm?.command,
    process.execPath,
    "Scenario D: npm .cmd shim must resolve to process.execPath",
  );
  assert.deepEqual(
    resolvedNpm?.args,
    [jsTarget, "--version"],
    "Scenario D: npm .cmd shim must prepend JS target path to args",
  );
  assert.equal(
    resolvedNpm?.options?.shell,
    undefined,
    "Scenario D: npm .cmd shim resolution must not enable shell: true",
  );

  const plainCmd = path.join(shimDir, "plain.cmd");
  fs.writeFileSync(plainCmd, "@echo off\r\nmybin.exe %*\r\n", "utf8");
  const fallback = mod.resolveSpawnSpec(plainCmd, ["--version"], "win32");
  assert.equal(fallback?.command, plainCmd, "Scenario D: plain .cmd fallback must keep command path");
  assert.equal(fallback?.options?.shell, true, "Scenario D: plain .cmd fallback must set shell: true");
  assert.equal(
    fallback?.options?.windowsHide,
    true,
    "Scenario D: plain .cmd fallback must set windowsHide: true",
  );

  for (const [label, badArg] of SHELL_METACHAR_CASES) {
    assert.throws(
      () => mod.resolveSpawnSpec(plainCmd, [badArg], "win32"),
      `Scenario D: plain .cmd fallback must reject shell metacharacter ${label} (${JSON.stringify(badArg)})`,
    );
  }
}

async function main() {
  const { dir: pluginDir, cliEnv, fakeCli } = parseArgs(process.argv.slice(2));
  const validated = validateManifest(pluginDir);
  const ctx = { pluginDir, ...validated };
  console.log(`PASS: manifest & security validation (${ctx.manifest.id})`);

  const defaultFakeCli = path.join(pluginDir, "fixtures", "fake-cli.mjs");
  const fakeCliPath =
    fakeCli ||
    (fs.existsSync(defaultFakeCli) ? defaultFakeCli : null) ||
    (fs.existsSync(SHARED_FAKE_CLI) ? SHARED_FAKE_CLI : null);
  assert.ok(
    fakeCliPath && fs.existsSync(fakeCliPath) && fs.statSync(fakeCliPath).isFile(),
    `Fake CLI fixture not found. Provide --fake-cli <path> or add fixtures/fake-cli.mjs under ${pluginDir}`,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-acp-contract-"));
  try {
    await runScenarioA(ctx, fakeCliPath, cliEnv, tmpDir);
    console.log(`PASS: Scenario A — happy path & capability alignment (${ctx.manifest.id})`);

    await runScenarioB(ctx, cliEnv, tmpDir);
    console.log(`PASS: Scenario B — missing CLI graceful handling (${ctx.manifest.id})`);

    await runScenarioC(ctx, fakeCliPath, cliEnv, tmpDir);
    console.log(`PASS: Scenario C — session/cancel returns stopReason "cancelled" (${ctx.manifest.id})`);

    await runScenarioD(ctx, tmpDir);
    console.log(`PASS: Scenario D — Windows .cmd shim & metacharacter safety (${ctx.manifest.id})`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
