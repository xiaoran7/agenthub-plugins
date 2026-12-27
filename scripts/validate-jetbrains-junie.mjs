import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export default async function validate({ rootDir, registry, tmpHome, callAdapter }) {
  // 10. JetBrains Junie ACP plugin fixture & Windows shim tests
  const junieEntry = registry.plugins.find((p) => p.id === "jetbrains_junie");
  assert.ok(junieEntry, "jetbrains_junie missing from registry.json");
  assert.equal(junieEntry.session_prefix, "junie_");
  assert.deepEqual(junieEntry.aliases, ["junie"]);
  assert.equal(junieEntry.category, "agent");
  assert.equal(junieEntry.min_runner_version, "2.8.0");
  assert.deepEqual(junieEntry.capabilities, {
    discover: false,
    launch: true,
    resume: false,
    models: true,
    history: false,
    approvals: true,
  });

  // 9a. Missing binary probe & empty models fallback
  const emptyJunieHome = path.join(tmpHome, "junie-empty-home");
  fs.mkdirSync(emptyJunieHome, { recursive: true });
  const [jMissingInit, jMissingProbe, jMissingModels] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: "" },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(jMissingInit.protocolVersion, "1.0");
  assert.equal(jMissingInit.agentCapabilities?.loadSession, false);
  assert.deepEqual(jMissingInit.capabilities, {
    discover: false,
    launch: true,
    resume: false,
    models: true,
    history: false,
    approvals: true,
  });
  assert.equal(jMissingProbe.available, false);
  assert.equal(jMissingProbe.binary_path, null);
  assert.equal(jMissingProbe.version, null);
  assert.ok(typeof jMissingProbe.error === "string" && jMissingProbe.error.length > 0);
  assert.deepEqual(jMissingModels.models, []);

  // 9b. Binary discovery checks (~/.local/share/junie/current and AppData/Roaming/npm/junie.cmd)
  const {
    discoverJunieBinary,
    resolveSpawnSpec: resolveJunieSpawn,
  } = await import(
    pathToFileURL(path.join(rootDir, "plugins/jetbrains-junie/adapter.mjs")).href
  );

  const managedHome = path.join(tmpHome, "junie-managed-home");
  const managedExe = path.join(
    managedHome,
    ".local",
    "share",
    "junie",
    "versions",
    "4327.12",
    "junie",
    "junie.exe",
  );
  fs.mkdirSync(path.dirname(managedExe), { recursive: true });
  fs.writeFileSync(managedExe, "fake-exe");
  fs.writeFileSync(path.join(managedHome, ".local", "share", "junie", "current"), "4327.12\n");
  assert.equal(
    discoverJunieBinary({ HOME: managedHome, USERPROFILE: managedHome, PATH: "" }, "win32"),
    managedExe,
  );

  const npmHome = path.join(tmpHome, "junie-npm-home");
  const npmJunieCmd = path.join(npmHome, "AppData", "Roaming", "npm", "junie.cmd");
  fs.mkdirSync(path.dirname(npmJunieCmd), { recursive: true });
  fs.writeFileSync(npmJunieCmd, "@ECHO off\r\n");
  assert.equal(
    discoverJunieBinary({ HOME: npmHome, USERPROFILE: npmHome, PATH: "" }, "win32"),
    npmJunieCmd,
  );

  // 9c. Isolated fake-CLI (IDE-off probe, ACP session lifecycle, models JSON & fallback)
  const junieHome = path.join(tmpHome, "junie-fake-home");
  const junieLocalBin = path.join(junieHome, ".local", "bin");
  fs.mkdirSync(junieLocalBin, { recursive: true });
  const fakeJunieScript = path.join(junieHome, "fake-junie.mjs");
  fs.writeFileSync(
    fakeJunieScript,
    `#!${process.execPath}
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("4327.12\\n");
  process.exit(0);
}
if (args[0] === "list-models") {
  if (process.env.FAKE_JUNIE_MODELS_MODE === "invalid") {
    process.stdout.write("not-valid-json");
    process.exit(0);
  }
  if (process.env.FAKE_JUNIE_MODELS_MODE === "fail") {
    process.stderr.write("error");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      models: [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic", context_window: 200000 },
        { id: "gpt-5", displayName: "GPT-5", provider: "openai" },
      ],
    }) + "\\n",
  );
  process.exit(0);
}
if (args[0] === "--acp" && args[1] === "true") {
  if (args.includes("--trust-project") || args.includes("--brave") || process.env.JUNIE_TRUST_PROJECT === "true") {
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  let turnCount = 0;
  let pendingPerm = null;
  let inflightCancelPromptId = null;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    const msg = JSON.parse(trimmed);

    if (msg.id !== undefined && msg.method === undefined) {
      if (pendingPerm && msg.id === pendingPerm.permReqId) {
        const { promptId, sessionId } = pendingPerm;
        pendingPerm = null;
        const chosen = msg.result?.outcome?.optionId || "none";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "approved:" + chosen } },
          },
        });
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn", turn: turnCount, approval: chosen } });
      }
      return;
    }

    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie", version: "4327.12" } } });
      return;
    }
    if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "native_42",
          echoCwd: msg.params?.cwd,
          echoMcpCount: Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers.length : -1,
        },
      });
      return;
    }
    if (msg.method === "session/prompt") {
      const sid = msg.params?.sessionId;
      if (sid !== "native_42") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unexpected sessionId: " + sid } });
        return;
      }
      turnCount += 1;
      const text = msg.params?.prompt?.[0]?.text || "";
      if (text === "wait-for-cancel") {
        inflightCancelPromptId = msg.id;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } },
          },
        });
        return;
      }
      if (turnCount === 1) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn1-chunk" } },
          },
        });
        pendingPerm = { permReqId: 99, promptId: msg.id, sessionId: sid };
        send({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_1", title: "Run shell command" },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn2-chunk:" + text } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", turn: turnCount } });
      return;
    }
    if (msg.method === "session/cancel") {
      if (msg.params?.sessionId === "native_42" && inflightCancelPromptId !== null) {
        const pid = inflightCancelPromptId;
        inflightCancelPromptId = null;
        send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled", cancelledNativeId: msg.params.sessionId } });
      }
      return;
    }
  });
} else {
  process.exit(1);
}
`,
    "utf8",
  );
  fs.chmodSync(fakeJunieScript, 0o755);

  let fakeJunieBin = path.join(junieLocalBin, "junie");
  if (process.platform === "win32") {
    fakeJunieBin = path.join(junieLocalBin, "junie.cmd");
    fs.writeFileSync(
      fakeJunieBin,
      `@ECHO off\r\n"${process.execPath}" "${fakeJunieScript}" %*\r\n`,
    );
  } else {
    fs.copyFileSync(fakeJunieScript, fakeJunieBin);
    fs.chmodSync(fakeJunieBin, 0o755);
  }

  // Probe (IDE-off) & models JSON parsing
  const [jProbe, jModels] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: "" },
    [
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(jProbe.available, true);
  assert.equal(jProbe.binary_path, fakeJunieBin);
  assert.equal(jProbe.version, "4327.12");
  assert.equal(jProbe.error, null);
  assert.equal(jModels.models.length, 2);
  assert.equal(jModels.models[0].id, "claude-sonnet-4-5");
  assert.equal(jModels.models[0].context_window_tokens, 200000);
  assert.equal(jModels.models[1].id, "gpt-5");
  assert.equal(jModels.models[1].display_name, "GPT-5");

  // Models defensive fallback on invalid JSON and non-zero exit
  const [jModelsInvalid] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: "", FAKE_JUNIE_MODELS_MODE: "invalid" },
    [["agenthub/models", {}]],
  );
  assert.deepEqual(jModelsInvalid.models, []);
  const [jModelsFail] = await callAdapter(
    path.join(rootDir, "plugins/jetbrains-junie"),
    { HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: "", FAKE_JUNIE_MODELS_MODE: "fail" },
    [["agenthub/models", {}]],
  );
  assert.deepEqual(jModelsFail.models, []);

  // Full interactive ACP lifecycle: session/new cwd, 2-turn session/prompt, session/update, bidirectional session/request_permission, session/cancel
  const junieManifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, "plugins/jetbrains-junie/plugin.json"), "utf8"),
  );
  const junieChild = spawn(process.execPath, junieManifest.runtime.args, {
    cwd: path.join(rootDir, "plugins/jetbrains-junie"),
    env: { ...process.env, HOME: junieHome, USERPROFILE: junieHome, PATH: "", JUNIE_BINARY: fakeJunieBin },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const jRl = readline.createInterface({ input: junieChild.stdout, crlfDelay: Infinity });
    const jPending = new Map();
    const jUpdates = [];
    const jPermRequests = [];
    let jNextId = 1;

    jRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.method === "session/update") {
        jUpdates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        jPermRequests.push(msg);
        junieChild.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: "allow_once" } },
          }) + "\n",
        );
        return;
      }
      if (msg.id !== undefined && jPending.has(msg.id)) {
        const p = jPending.get(msg.id);
        jPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });

    const jRpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = jNextId++;
        jPending.set(id, { resolve, reject });
        junieChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const projRoot = path.join(tmpHome, "junie-project-root");
    fs.mkdirSync(projRoot, { recursive: true });

    const newRes = await jRpc("session/new", { cwd: projRoot, mcpServers: [] });
    assert.equal(newRes.sessionId, "junie_native_42");
    assert.equal(newRes.echoCwd, projRoot);
    assert.equal(newRes.echoMcpCount, 0);

    const turn1Res = await jRpc("session/prompt", {
      sessionId: "junie_native_42",
      prompt: [{ type: "text", text: "first turn" }],
    });
    assert.equal(turn1Res.stopReason, "end_turn");
    assert.equal(turn1Res.turn, 1);
    assert.equal(turn1Res.approval, "allow_once");
    assert.equal(jPermRequests.length, 1);
    assert.equal(jPermRequests[0].params.sessionId, "junie_native_42");
    assert.notEqual(jPermRequests[0].id, 99);
    assert.ok(String(jPermRequests[0].id).startsWith("junieperm_"));

    const turn2Res = await jRpc("session/prompt", {
      sessionId: "junie_native_42",
      prompt: [{ type: "text", text: "second turn" }],
    });
    assert.equal(turn2Res.stopReason, "end_turn");
    assert.equal(turn2Res.turn, 2);

    assert.ok(jUpdates.length >= 3);
    assert.ok(jUpdates.every((u) => u.sessionId === "junie_native_42"));
    assert.ok(jUpdates.some((u) => u.update?.content?.text === "turn1-chunk"));
    assert.ok(jUpdates.some((u) => u.update?.content?.text === "approved:allow_once"));
    assert.ok(jUpdates.some((u) => u.update?.content?.text === "turn2-chunk:second turn"));

    // In-flight prompt + session/cancel
    const cancelPromptPromise = jRpc("session/prompt", {
      sessionId: "junie_native_42",
      prompt: [{ type: "text", text: "wait-for-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    junieChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "junie_native_42" },
      }) + "\n",
    );
    const cancelRes = await cancelPromptPromise;
    assert.equal(cancelRes.stopReason, "cancelled");
    assert.equal(cancelRes.cancelledNativeId, "native_42");
  } finally {
    junieChild.kill();
  }

  // 9d. Windows junie.bat + npm junie.cmd shim resolution with metacharacter rejection
  const junieShimDir = path.join(tmpHome, "junie-win-shims");
  const junieJsDir = path.join(junieShimDir, "node_modules", "@jetbrains", "junie", "dist");
  fs.mkdirSync(junieJsDir, { recursive: true });
  const junieJsTarget = path.join(junieJsDir, "index.js");
  fs.writeFileSync(junieJsTarget, "console.log('4327.12');\n");
  const junieNpmCmd = path.join(junieShimDir, "junie.cmd");
  fs.writeFileSync(
    junieNpmCmd,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@jetbrains\\junie\\dist\\index.js" %*\r\n',
  );
  const junieResolvedNpm = resolveJunieSpawn(junieNpmCmd, ["--acp", "true"], "win32");
  assert.equal(junieResolvedNpm.command, process.execPath);
  assert.deepEqual(junieResolvedNpm.args, [junieJsTarget, "--acp", "true"]);
  assert.equal(junieResolvedNpm.options.shell, undefined);
  assert.equal(junieResolvedNpm.options.windowsHide, true);

  const junieBat = path.join(junieShimDir, "junie.bat");
  fs.writeFileSync(
    junieBat,
    '@echo off\r\n"%USERPROFILE%\\.local\\share\\junie\\versions\\4327.12\\junie\\junie.exe" %*\r\n',
  );
  const junieResolvedBat = resolveJunieSpawn(junieBat, ["--acp", "true"], "win32");
  assert.equal(junieResolvedBat.command, junieBat);
  assert.deepEqual(junieResolvedBat.args, ["--acp", "true"]);
  assert.equal(junieResolvedBat.options.shell, true);
  assert.equal(junieResolvedBat.options.windowsHide, true);
  assert.throws(() => resolveJunieSpawn(junieBat, ["--acp", "true&calc"], "win32"));
  assert.throws(() => resolveJunieSpawn(junieBat, ["--version|whoami"], "win32"));
  assert.throws(() => resolveJunieSpawn(junieBat, ["--version\ncalc"], "win32"));

  // 9e. Concurrent cold-start session/new shares a single initialize handshake and cleans up on failure/exit
  const slowInitFixtureScript = path.join(junieHome, "fake-junie-slow-init.mjs");
  fs.writeFileSync(
    slowInitFixtureScript,
    `#!${process.execPath}
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] !== "--acp" || args[1] !== "true") {
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let initAttempts = 0;
let initInFlight = false;
let initialized = false;
let sessionSeq = 0;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === "initialize") {
    if (initInFlight || initialized) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "duplicate initialize" } });
      return;
    }
    initAttempts += 1;
    initInFlight = true;
    const failOnce = process.env.FAKE_JUNIE_FAIL_INIT_ONCE === "1" && initAttempts === 1;
    const delayMs = failOnce ? 50 : 150;
    setTimeout(() => {
      initInFlight = false;
      if (failOnce) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient_init_failure" } });
        return;
      }
      initialized = true;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie-slow", version: "4327.12" } },
      });
    }, delayMs);
    return;
  }

  if (msg.method === "session/new") {
    if (!initialized) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not initialized" } });
      return;
    }
    if (msg.params?.cwd === "__trigger_exit__") {
      process.exit(1);
    }
    sessionSeq += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "concurrent_" + sessionSeq,
        initAttempts,
        pid: process.pid,
      },
    });
  }
});
`,
    "utf8",
  );
  fs.chmodSync(slowInitFixtureScript, 0o755);

  let slowInitFixtureBin = slowInitFixtureScript;
  if (process.platform === "win32") {
    slowInitFixtureBin = path.join(junieHome, "fake-junie-slow-init.cmd");
    fs.writeFileSync(
      slowInitFixtureBin,
      `@ECHO off\r\n"${process.execPath}" "${slowInitFixtureScript}" %*\r\n`,
    );
  }

  const spawnSlowJunieAdapter = (extraEnv = {}) => {
    const proc = spawn(process.execPath, junieManifest.runtime.args, {
      cwd: path.join(rootDir, "plugins/jetbrains-junie"),
      env: {
        ...process.env,
        HOME: junieHome,
        USERPROFILE: junieHome,
        PATH: "",
        JUNIE_BINARY: slowInitFixtureBin,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const pending = new Map();
    let nextId = 1;
    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return { proc, rpc };
  };

  // 9e-1: Two concurrent session/new on cold start -> single initialize, distinct sessionIds
  const concurrentAdapter = spawnSlowJunieAdapter();
  try {
    const [r1, r2] = await Promise.all([
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(r1.initAttempts, 1);
    assert.equal(r2.initAttempts, 1);
    assert.equal(r1.pid, r2.pid);
    assert.ok(r1.sessionId.startsWith("junie_"));
    assert.ok(r2.sessionId.startsWith("junie_"));
    assert.notEqual(r1.sessionId, r2.sessionId);

    // Trigger child exit, then verify fresh child spawns and re-initializes cleanly
    await assert.rejects(
      () => concurrentAdapter.rpc("session/new", { cwd: "__trigger_exit__", mcpServers: [] }),
      /junie_acp_exited/,
    );
    const [r3, r4] = await Promise.all([
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      concurrentAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(r3.initAttempts, 1);
    assert.equal(r4.initAttempts, 1);
    assert.notEqual(r3.pid, r1.pid);
    assert.equal(r3.pid, r4.pid);
    assert.notEqual(r3.sessionId, r4.sessionId);
  } finally {
    concurrentAdapter.proc.kill();
  }

  // 9e-2: Failed initialize cleans up shared promise so subsequent concurrent retries succeed
  const retryAdapter = spawnSlowJunieAdapter({ FAKE_JUNIE_FAIL_INIT_ONCE: "1" });
  try {
    const firstAttempt = await Promise.allSettled([
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(firstAttempt[0].status, "rejected");
    assert.equal(firstAttempt[1].status, "rejected");
    assert.match(firstAttempt[0].reason.message, /transient_init_failure/);
    assert.match(firstAttempt[1].reason.message, /transient_init_failure/);

    const [retry1, retry2] = await Promise.all([
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
      retryAdapter.rpc("session/new", { cwd: junieHome, mcpServers: [] }),
    ]);
    assert.equal(retry1.initAttempts, 2);
    assert.equal(retry2.initAttempts, 2);
    assert.ok(retry1.sessionId.startsWith("junie_"));
    assert.ok(retry2.sessionId.startsWith("junie_"));
    assert.notEqual(retry1.sessionId, retry2.sessionId);
  } finally {
    retryAdapter.proc.kill();
  }

  // 9f. Immediate same-batch session/prompt + session/cancel, in-flight cancel, and next-turn recovery
  const cancelRaceFixtureScript = path.join(junieHome, "fake-junie-cancel-race.mjs");
  fs.writeFileSync(
    cancelRaceFixtureScript,
    `#!${process.execPath}
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] !== "--acp" || args[1] !== "true") {
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const receivedEvents = [];
const receivedPrompts = [];
let activePrompt = null;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie-cancel", version: "4327.12" } },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "cancel_native_1" },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    receivedPrompts.push(text);
    receivedEvents.push("prompt:" + text);
    if (text === "inflight-cancel") {
      const timer = setTimeout(() => {
        if (activePrompt && activePrompt.id === msg.id) {
          activePrompt = null;
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", text } });
        }
      }, 500);
      activePrompt = { id: msg.id, sessionId: msg.params?.sessionId, timer };
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        text,
        receivedPrompts: [...receivedPrompts],
        receivedEvents: [...receivedEvents],
      },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId || "";
    receivedEvents.push("cancel:" + sid);
    if (activePrompt && activePrompt.sessionId === sid) {
      clearTimeout(activePrompt.timer);
      const pid = activePrompt.id;
      activePrompt = null;
      send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled", cancelledNativeId: sid } });
    }
    return;
  }
});
`,
    "utf8",
  );
  fs.chmodSync(cancelRaceFixtureScript, 0o755);

  let cancelRaceFixtureBin = cancelRaceFixtureScript;
  if (process.platform === "win32") {
    cancelRaceFixtureBin = path.join(junieHome, "fake-junie-cancel-race.cmd");
    fs.writeFileSync(
      cancelRaceFixtureBin,
      `@ECHO off\r\n"${process.execPath}" "${cancelRaceFixtureScript}" %*\r\n`,
    );
  }

  const cancelRaceChild = spawn(process.execPath, junieManifest.runtime.args, {
    cwd: path.join(rootDir, "plugins/jetbrains-junie"),
    env: {
      ...process.env,
      HOME: junieHome,
      USERPROFILE: junieHome,
      PATH: "",
      JUNIE_BINARY: cancelRaceFixtureBin,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const crRl = readline.createInterface({ input: cancelRaceChild.stdout, crlfDelay: Infinity });
    const crPending = new Map();
    let crNextId = 1;
    crRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && crPending.has(msg.id)) {
        const p = crPending.get(msg.id);
        crPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
    const crRpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = crNextId++;
        crPending.set(id, { resolve, reject });
        cancelRaceChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const crSession = await crRpc("session/new", { cwd: junieHome, mcpServers: [] });
    assert.equal(crSession.sessionId, "junie_cancel_native_1");

    // 5f-1: Same-batch two lines (session/prompt + notification session/cancel) in one stdin.write
    const batchPromptId = crNextId++;
    const batchPromptPromise = new Promise((resolve, reject) => {
      crPending.set(batchPromptId, { resolve, reject });
    });
    cancelRaceChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: batchPromptId,
        method: "session/prompt",
        params: {
          sessionId: crSession.sessionId,
          prompt: [{ type: "text", text: "same-batch-cancel" }],
        },
      }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: crSession.sessionId },
        }) +
        "\n",
    );
    const batchCancelRes = await batchPromptPromise;
    assert.equal(batchCancelRes.stopReason, "cancelled");

    // 5f-2: In-flight cancel (75ms after prompt) forwards session/cancel to CLI and settles cancelled
    const inflightPromise = crRpc("session/prompt", {
      sessionId: crSession.sessionId,
      prompt: [{ type: "text", text: "inflight-cancel" }],
    });
    await new Promise((r) => setTimeout(r, 75));
    cancelRaceChild.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: crSession.sessionId },
      }) + "\n",
    );
    const inflightCancelRes = await inflightPromise;
    assert.equal(inflightCancelRes.stopReason, "cancelled");
    assert.equal(inflightCancelRes.cancelledNativeId, "cancel_native_1");

    // 5f-3: Subsequent turn runs normally and confirms same-batch cancelled prompt was never dispatched
    const nextTurnRes = await crRpc("session/prompt", {
      sessionId: crSession.sessionId,
      prompt: [{ type: "text", text: "after-cancel-turn" }],
    });
    assert.equal(nextTurnRes.stopReason, "end_turn");
    assert.equal(nextTurnRes.text, "after-cancel-turn");
    assert.deepEqual(nextTurnRes.receivedPrompts, ["inflight-cancel", "after-cancel-turn"]);
    assert.deepEqual(nextTurnRes.receivedEvents, [
      "prompt:inflight-cancel",
      "cancel:cancel_native_1",
      "prompt:after-cancel-turn",
    ]);
  } finally {
    cancelRaceChild.kill();
  }

  console.log("PASS: jetbrains_junie ACP plugin fixture & Windows shim tests");
}
