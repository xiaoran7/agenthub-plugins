import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export default async function validate({ rootDir, registry, tmpHome, callAdapter, callAdapterRaw }) {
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
    inspectJunieBinary,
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
      (err) => {
        assert.match(err.message, /exited with code 1 \(process exit error\)/);
        assert.ok(!err.message.includes("junie_acp_exited"));
        return true;
      },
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

  // 9g. Invalid JUNIE_BINARY override diagnostics (missing path and directory path)
  const juniePluginDir = path.join(rootDir, "plugins/jetbrains-junie");
  const junieDiagDir = path.join(tmpHome, "junie-diag-fixtures");
  fs.mkdirSync(junieDiagDir, { recursive: true });
  const missingJunieOverride = path.join(junieDiagDir, "does-not-exist-junie");

  const inspectedMissing = inspectJunieBinary({
    HOME: emptyJunieHome,
    USERPROFILE: emptyJunieHome,
    PATH: "",
    JUNIE_BINARY: missingJunieOverride,
  });
  assert.equal(inspectedMissing.binary, null);
  assert.ok(inspectedMissing.error.includes("JUNIE_BINARY"));
  assert.ok(inspectedMissing.error.includes(missingJunieOverride));
  assert.equal(
    discoverJunieBinary({
      HOME: emptyJunieHome,
      USERPROFILE: emptyJunieHome,
      PATH: "",
      JUNIE_BINARY: missingJunieOverride,
    }),
    null,
  );

  const [jProbeMissingOverride] = await callAdapter(
    juniePluginDir,
    { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: missingJunieOverride },
    [["agenthub/probe", {}]],
  );
  assert.equal(jProbeMissingOverride.available, false);
  assert.equal(jProbeMissingOverride.binary_path, null);
  assert.equal(jProbeMissingOverride.version, null);
  assert.ok(jProbeMissingOverride.error.includes("JUNIE_BINARY"));
  assert.ok(jProbeMissingOverride.error.includes(missingJunieOverride));

  const [jProbeDirOverride] = await callAdapter(
    juniePluginDir,
    { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: junieDiagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(jProbeDirOverride.available, false);
  assert.equal(jProbeDirOverride.binary_path, null);
  assert.equal(jProbeDirOverride.version, null);
  assert.ok(jProbeDirOverride.error.includes("JUNIE_BINARY"));
  assert.ok(jProbeDirOverride.error.includes(junieDiagDir));

  // Helper to wrap a JS fixture script as an executable (with .cmd shim on win32)
  const makeFakeJunieExec = (name, source) => {
    const scriptPath = path.join(junieDiagDir, `${name}.mjs`);
    fs.writeFileSync(scriptPath, `#!${process.execPath}\n${source}`, "utf8");
    if (process.platform !== "win32") {
      fs.chmodSync(scriptPath, 0o755);
      return scriptPath;
    }
    const cmdPath = path.join(junieDiagDir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@ECHO off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  };

  const syntheticEmailMarker = "synthetic.user+junie@example.invalid";
  const syntheticPrivateNoteMarker = "JUNIE_PRIVATE_CANARY_9f8e7d";

  const authFailingJunieBin = makeFakeJunieExec(
    "fail-auth-stderr",
    `process.stderr.write("Authentication required: please login\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
  );
  const genericFailingJunieBin = makeFakeJunieExec(
    "fail-generic-stderr",
    `process.stderr.write("Unexpected internal failure\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.exit(2);\n`,
  );
  const hangingJunieBin = makeFakeJunieExec(
    "hang-always",
    `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`,
  );

  // 9h. POSIX 0644 EACCES probe and spawn recovery (skipped on win32)
  if (process.platform !== "win32") {
    const nonExecJunie = path.join(junieDiagDir, "non-exec-junie");
    fs.writeFileSync(nonExecJunie, "#!/bin/sh\necho 4327.12\n", "utf8");
    fs.chmodSync(nonExecJunie, 0o644);

    const [jProbeEacces] = await callAdapter(
      juniePluginDir,
      { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: nonExecJunie },
      [["agenthub/probe", {}]],
    );
    assert.equal(jProbeEacces.available, false);
    assert.equal(jProbeEacces.binary_path, nonExecJunie);
    assert.equal(jProbeEacces.version, null);
    assert.match(jProbeEacces.error || "", /permission error.*EACCES/i);
    assert.ok(jProbeEacces.error.includes("JUNIE_BINARY"));

    const [jSpawnEacces, jAliveAfterEacces] = await callAdapterRaw(
      juniePluginDir,
      { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: nonExecJunie },
      [
        ["session/new", { cwd: junieHome, mcpServers: [] }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(jSpawnEacces.error?.code, -32000);
    assert.match(jSpawnEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(jSpawnEacces.error?.message?.includes("JUNIE_BINARY"));
    assert.ok(jSpawnEacces.error?.message?.includes(nonExecJunie));
    assert.equal(jAliveAfterEacces.result?.protocolVersion, "1.0");

    // Probe SIGTERM termination without stderr canary leaks
    const probeSignalJunieBin = makeFakeJunieExec(
      "probe-signal",
      `process.stderr.write("Account: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
    );
    const [jProbeSignal] = await callAdapter(
      juniePluginDir,
      { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: probeSignalJunieBin },
      [["agenthub/probe", {}]],
    );
    const jSignalSerialized = JSON.stringify(jProbeSignal);
    assert.equal(jProbeSignal.available, false);
    assert.equal(jProbeSignal.binary_path, probeSignalJunieBin);
    assert.equal(jProbeSignal.version, null);
    assert.ok((jProbeSignal.error || "").includes("SIGTERM"));
    assert.ok((jProbeSignal.error || "").includes("signal termination"));
    assert.ok(!jSignalSerialized.includes(syntheticEmailMarker));
    assert.ok(!jSignalSerialized.includes(syntheticPrivateNoteMarker));
  }

  // 9i. Hardened probe exit-2, timeout, and non-positive timeout fallback (zero stderr canary leaks)
  const [jProbeExit2] = await callAdapter(
    juniePluginDir,
    { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: genericFailingJunieBin },
    [["agenthub/probe", {}]],
  );
  const jExit2Serialized = JSON.stringify(jProbeExit2);
  assert.equal(jProbeExit2.available, false);
  assert.equal(jProbeExit2.binary_path, genericFailingJunieBin);
  assert.equal(jProbeExit2.version, null);
  assert.ok((jProbeExit2.error || "").includes("code 2"));
  assert.ok((jProbeExit2.error || "").includes("process exit error"));
  assert.ok(!jExit2Serialized.includes(syntheticEmailMarker));
  assert.ok(!jExit2Serialized.includes(syntheticPrivateNoteMarker));

  const [jProbeTimeout] = await callAdapter(
    juniePluginDir,
    {
      HOME: emptyJunieHome,
      USERPROFILE: emptyJunieHome,
      PATH: "",
      JUNIE_BINARY: hangingJunieBin,
      JUNIE_PROBE_TIMEOUT_MS: "150",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(jProbeTimeout.available, false);
  assert.equal(jProbeTimeout.binary_path, hangingJunieBin);
  assert.equal(jProbeTimeout.version, null);
  assert.match(jProbeTimeout.error || "", /probe timeout|timed out/i);

  // Non-positive / non-numeric timeout env vars fall back to defaults without failing healthy probe
  const [jProbeInvalidTimeoutFallback] = await callAdapter(
    juniePluginDir,
    {
      HOME: junieHome,
      USERPROFILE: junieHome,
      PATH: "",
      JUNIE_BINARY: fakeJunieBin,
      JUNIE_PROBE_TIMEOUT_MS: "-5",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(jProbeInvalidTimeoutFallback.available, true);
  assert.equal(jProbeInvalidTimeoutFallback.version, "4327.12");
  assert.equal(jProbeInvalidTimeoutFallback.error, null);

  // 9j. Sanitized auth vs generic child exit diagnostics (zero stderr canary leaks, no bare junie_acp_exited)
  const assertSanitizedJunieExit = (resp, expectedCodeText, expectedCategory) => {
    assert.equal(resp.error?.code, -32000);
    const msg = resp.error?.message || "";
    const serialized = JSON.stringify(resp);
    assert.ok(msg.includes(expectedCodeText), `Expected '${expectedCodeText}' in: ${msg}`);
    assert.ok(msg.includes(expectedCategory), `Expected '${expectedCategory}' in: ${msg}`);
    assert.ok(!msg.includes("junie_acp_exited"), `Bare junie_acp_exited present in: ${msg}`);
    assert.ok(!serialized.includes(syntheticEmailMarker), `Email canary leaked: ${serialized}`);
    assert.ok(!serialized.includes(syntheticPrivateNoteMarker), `Note canary leaked: ${serialized}`);
  };

  const [jAuthExitErr] = await callAdapterRaw(
    juniePluginDir,
    { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: authFailingJunieBin },
    [["session/new", { cwd: junieHome, mcpServers: [] }]],
  );
  assertSanitizedJunieExit(jAuthExitErr, "code 1", "authentication error");

  const [jGenericExitErr] = await callAdapterRaw(
    juniePluginDir,
    { HOME: emptyJunieHome, USERPROFILE: emptyJunieHome, PATH: "", JUNIE_BINARY: genericFailingJunieBin },
    [["session/new", { cwd: junieHome, mcpServers: [] }]],
  );
  assertSanitizedJunieExit(jGenericExitErr, "code 2", "process exit error");
  assert.notEqual(jAuthExitErr.error?.message, jGenericExitErr.error?.message);

  // 9k. Bounded JUNIE_REQUEST_TIMEOUT_MS (initialize + recovery, session/new) & JUNIE_PROMPT_TIMEOUT_MS (session/cancel + recovery)
  const initHangCounterFile = path.join(junieDiagDir, "init-hang-counter.txt");
  fs.writeFileSync(initHangCounterFile, "0", "utf8");
  const initTimeoutRecoveryBin = makeFakeJunieExec(
    "init-timeout-recovery",
    `import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] !== "--acp" || args[1] !== "true") process.exit(1);

const counterFile = process.env.FAKE_JUNIE_COUNTER_FILE;
const attempt = Number(fs.readFileSync(counterFile, "utf8").trim() || "0") + 1;
fs.writeFileSync(counterFile, String(attempt), "utf8");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    if (attempt === 1) {
      // Hang on first child's initialize so adapter times out, sends SIGTERM, and resets state
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie-recover", version: "4327.12" } } });
    return;
  }
  if (msg.method === "session/new") {
    if (msg.params?.cwd === "__hang_session_new__") {
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered_" + attempt, pid: process.pid } });
  }
});
`,
  );

  const [jInitTimeoutErr, jInitRecovered, jSessionNewTimeoutErr, jAfterSessionNewTimeout] =
    await callAdapterRaw(
      juniePluginDir,
      {
        HOME: emptyJunieHome,
        USERPROFILE: emptyJunieHome,
        PATH: "",
        JUNIE_BINARY: initTimeoutRecoveryBin,
        FAKE_JUNIE_COUNTER_FILE: initHangCounterFile,
        JUNIE_REQUEST_TIMEOUT_MS: "750",
      },
      [
        ["session/new", { cwd: junieHome, mcpServers: [] }],
        ["session/new", { cwd: junieHome, mcpServers: [] }],
        ["session/new", { cwd: "__hang_session_new__", mcpServers: [] }],
        ["session/new", { cwd: junieHome, mcpServers: [] }],
      ],
    );
  assert.equal(jInitTimeoutErr.error?.code, -32000);
  assert.match(jInitTimeoutErr.error?.message || "", /request 'initialize' timed out/i);
  assert.equal(jInitRecovered.result?.sessionId, "junie_recovered_2");
  assert.equal(jSessionNewTimeoutErr.error?.code, -32000);
  assert.match(jSessionNewTimeoutErr.error?.message || "", /request 'session\/new' timed out/i);
  assert.equal(jAfterSessionNewTimeout.result?.sessionId, "junie_recovered_2");

  // Prompt timeout forwards session/cancel with native sessionId and adapter recovers for follow-up turn
  const promptTimeoutBin = makeFakeJunieExec(
    "prompt-timeout-cancel",
    `import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] !== "--acp" || args[1] !== "true") process.exit(1);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const cancelledNativeIds = [];

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-junie-prompt-to", version: "4327.12" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native_timeout_1" } });
    return;
  }
  if (msg.method === "session/cancel") {
    cancelledNativeIds.push(msg.params?.sessionId || "");
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "hang-this-prompt") {
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", text, cancelledNativeIds: [...cancelledNativeIds] },
    });
  }
});
`,
  );

  const [jPromptToNew, jPromptToErr, jPromptToFollowup] = await callAdapterRaw(
    juniePluginDir,
    {
      HOME: emptyJunieHome,
      USERPROFILE: emptyJunieHome,
      PATH: "",
      JUNIE_BINARY: promptTimeoutBin,
      JUNIE_PROMPT_TIMEOUT_MS: "150",
    },
    [
      ["session/new", { cwd: junieHome, mcpServers: [] }],
      ["session/prompt", { sessionId: "junie_native_timeout_1", prompt: [{ type: "text", text: "hang-this-prompt" }] }],
      ["session/prompt", { sessionId: "junie_native_timeout_1", prompt: [{ type: "text", text: "after-timeout" }] }],
    ],
  );
  assert.equal(jPromptToNew.result?.sessionId, "junie_native_timeout_1");
  assert.equal(jPromptToErr.error?.code, -32000);
  assert.match(jPromptToErr.error?.message || "", /request 'session\/prompt' timed out/i);
  assert.equal(jPromptToFollowup.result?.stopReason, "end_turn");
  assert.equal(jPromptToFollowup.result?.text, "after-timeout");
  assert.deepEqual(jPromptToFollowup.result?.cancelledNativeIds, ["native_timeout_1"]);

  console.log("PASS: jetbrains_junie ACP plugin fixture & Windows shim tests");
}
