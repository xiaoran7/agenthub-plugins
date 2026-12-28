import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

import { pathToFileURL } from "node:url";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 4. Hermes Agent isolated fake-CLI & read-only profile tests
  const hermesEntry = registry.plugins.find((p) => p.id === "hermes_agent");
  assert.ok(hermesEntry, "hermes_agent missing from registry.json");
  assert.equal(hermesEntry.session_prefix, "hermes_");
  assert.equal(hermesEntry.category, "agent");
  assert.deepEqual(hermesEntry.runtime?.env, {});
  assert.deepEqual(hermesEntry.runtime?.binary_hints, ["hermes", "hermes-acp"]);

  const hermesPluginDir = path.join(rootDir, "plugins/hermes-agent");
  const hermesEmptyHome = path.join(tmpHome, "hermes-empty");
  fs.mkdirSync(hermesEmptyHome, { recursive: true });
  fs.writeFileSync(path.join(hermesEmptyHome, "state.db"), "not-a-valid-sqlite-file");

  // 4a. Missing binary + graceful degradation when state.db / config.yaml is absent or invalid
  const [hMissInit, hMissProbe, hMissDisc, hMissModels, hMissHist] = await callAdapter(
    hermesPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      HERMES_HOME: hermesEmptyHome,
      HERMES_BINARY: path.join(tmpHome, "does-not-exist-hermes"),
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "hermes_missing_1" }],
    ],
  );
  assert.equal(hMissInit.protocolVersion, "1.0");
  assert.equal(hMissProbe.available, false);
  assert.equal(hMissProbe.binary_path, null);
  assert.ok(hMissProbe.error.includes("HERMES_BINARY"), `Expected HERMES_BINARY in error: ${hMissProbe.error}`);
  assert.ok(
    hMissProbe.error.includes(path.join(tmpHome, "does-not-exist-hermes")),
    `Expected missing path in error: ${hMissProbe.error}`,
  );
  assert.deepEqual(hMissDisc.sessions, []);
  assert.deepEqual(hMissModels.models, []);
  assert.deepEqual(hMissHist.items, []);
  console.log("PASS: hermes_agent missing binary & graceful degradation test");

  // Build isolated fake hermes CLI (zero network, logs every invocation)
  const fakeHermesDir = path.join(tmpHome, "fake-hermes");
  fs.mkdirSync(fakeHermesDir, { recursive: true });
  const fakeLogPath = path.join(fakeHermesDir, "invocations.jsonl");
  const fakeScriptPath = path.join(fakeHermesDir, "fake-hermes.mjs");
  const fakeBinPath = path.join(fakeHermesDir, "hermes");

  fs.writeFileSync(
    fakeScriptPath,
    `import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const logPath = process.env.FAKE_HERMES_LOG || "";
if (logPath) {
  fs.appendFileSync(
    logPath,
    JSON.stringify({ args, hermesHome: process.env.HERMES_HOME || "", profile: process.env.HERMES_PROFILE || "" }) + "\\n",
  );
}

if (args.includes("acp") && args.includes("--version")) {
  process.stdout.write("hermes-acp 1.1.1-fake\\n");
  process.exit(0);
}
if (args.includes("acp") && args.includes("--check")) {
  process.stdout.write("ACP adapter check OK\\n");
  process.exit(0);
}
if (!args.includes("acp")) {
  process.stderr.write("Unexpected non-acp invocation: " + args.join(" ") + "\\n");
  process.exit(2);
}

const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let sessSeq = 0;
let permSeq = 0;
const sessions = new Map();
const activeTurns = new Map();
const pendingPerms = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingPerms.get(String(msg.id));
    if (p) {
      pendingPerms.delete(String(msg.id));
      p(msg.result ?? null);
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const turn = activeTurns.get(sid);
    if (turn) {
      clearTimeout(turn.timer);
      activeTurns.delete(sid);
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[cancelled]" } } },
      });
      out({ jsonrpc: "2.0", id: turn.reqId, result: { stopReason: "cancelled", sessionId: sid } });
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    out({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-hermes-acp", version: "1.1.1" } } });
    return;
  }
  if (method === "session/new") {
    sessSeq += 1;
    const sid = "hs_" + sessSeq;
    sessions.set(sid, { cwd: params.cwd || "", turns: 0, hermesHome: process.env.HERMES_HOME || "" });
    out({ jsonrpc: "2.0", id, result: { sessionId: sid, cwd: params.cwd || "", hermesHome: process.env.HERMES_HOME || "" } });
    return;
  }
  if (method === "session/load" || method === "session/resume") {
    const sid = String(params.sessionId || "");
    const prev = sessions.get(sid) || { cwd: params.cwd || "", turns: 0, hermesHome: process.env.HERMES_HOME || "" };
    sessions.set(sid, prev);
    out({ jsonrpc: "2.0", id, result: { sessionId: sid, resumed: true, method, cwd: prev.cwd, hermesHome: process.env.HERMES_HOME || "" } });
    return;
  }
  if (method === "session/close") {
    const sid = String(params.sessionId || "");
    sessions.delete(sid);
    out({
      jsonrpc: "2.0",
      id,
      result: {
        closed: true,
        sessionId: sid,
        hermesHome: process.env.HERMES_HOME || "",
        profile: process.env.HERMES_PROFILE || "",
      },
    });
    return;
  }
  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const state = sessions.get(sid) || { cwd: "", turns: 0, hermesHome: process.env.HERMES_HOME || "" };
    state.turns += 1;
    sessions.set(sid, state);
    const promptText = Array.isArray(params.prompt)
      ? params.prompt.map((p) => p?.text || "").join(" ")
      : String(params.prompt || "");

    const finishPrompt = (extra = "") => {
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "reply:" + sid + ":t" + state.turns + ":" + promptText + extra },
          },
        },
      });
      out({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "end_turn",
          turn: state.turns,
          hermesHome: process.env.HERMES_HOME || "",
          profile: process.env.HERMES_PROFILE || "",
        },
      });
    };

    if (promptText.includes("REQUIRE_PERMISSION")) {
      permSeq += 1;
      const permId = "p_" + permSeq;
      pendingPerms.set(permId, (permRes) => {
        finishPrompt(":perm=" + String(permRes?.outcome?.outcome || permRes?.approved || "ok"));
      });
      out({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: { sessionId: sid, toolCall: { title: "run_shell" } },
      });
      return;
    }

    if (promptText.includes("WAIT_FOR_CANCEL")) {
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working:" + sid } },
        },
      });
      const timer = setTimeout(() => {
        activeTurns.delete(sid);
        finishPrompt(":timeout");
      }, 5000);
      activeTurns.set(sid, { reqId: id, timer });
      return;
    }

    const delayMs = promptText.includes("SLOW_CONCURRENT") ? 80 : 15;
    setTimeout(() => finishPrompt(), delayMs);
    return;
  }
  out({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
`,
  );
  fs.writeFileSync(
    fakeBinPath,
    `#!/bin/sh\nexec "${process.execPath}" "${fakeScriptPath}" "$@"\n`,
  );
  fs.chmodSync(fakeBinPath, 0o755);

  function createHermesProfileFixture(profileDir, { sessionId, title, model, cwd, userText, assistantText }) {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "config.yaml"),
      `model:\n  default: ${model}\n  provider: openrouter\n`,
    );
    const hDb = new DatabaseSync(path.join(profileDir, "state.db"));
    hDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        cwd TEXT,
        started_at REAL,
        updated_at REAL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        message_count INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        role TEXT,
        content TEXT,
        timestamp REAL
      );
    `);
    hDb
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(sessionId, title, model, cwd, 1763600000, 1763600100, 120, 45, 2);
    hDb
      .prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)")
      .run(sessionId, "user", userText, 1763600010);
    hDb
      .prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)")
      .run(sessionId, "assistant", assistantText, 1763600050);
    hDb.close();
  }

  function startHermesInteractiveAdapter(pluginDir, envOverrides) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permissions = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/update") {
        updates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        permissions.push(msg);
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected" } } }) + "\n",
        );
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    const rpc = async (method, params = {}) => {
      const msg = await rpcRaw(method, params);
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    };
    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };
    const close = () => {
      rl.close();
      child.kill();
    };
    return { rpc, rpcRaw, notify, updates, permissions, close };
  }

  // 4b. Two-profile fixtures: profile Alpha (explicit HERMES_HOME) & profile Beta (HERMES_PROFILE / -p)
  const hermesRoot = path.join(tmpHome, ".hermes-root");
  const profileAlphaHome = path.join(tmpHome, "hermes-profile-alpha");
  const profileBetaHome = path.join(hermesRoot, "profiles", "beta");

  createHermesProfileFixture(profileAlphaHome, {
    sessionId: "alpha_sess_1",
    title: "Alpha Session",
    model: "nous/hermes-3-alpha",
    cwd: "/tmp/alpha-proj",
    userText: "hello alpha",
    assistantText: "alpha ready",
  });
  createHermesProfileFixture(profileBetaHome, {
    sessionId: "beta_sess_1",
    title: "Beta Session",
    model: "nous/hermes-3-beta",
    cwd: "/tmp/beta-proj",
    userText: "hello beta",
    assistantText: "beta ready",
  });

  // Scenario 2: Two-turn streaming + permission request + read-only discover/history/models
  const alphaClient = startHermesInteractiveAdapter(hermesPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HERMES_ROOT: hermesRoot,
    HERMES_HOME: profileAlphaHome,
    HERMES_BINARY: fakeBinPath,
    FAKE_HERMES_LOG: fakeLogPath,
  });
  try {
    const probeRes = await alphaClient.rpc("agenthub/probe", {});
    assert.equal(probeRes.available, true);
    assert.equal(probeRes.binary_path, fakeBinPath);
    assert.match(probeRes.version || "", /1\.1\.1-fake/);

    const discRes = await alphaClient.rpc("agenthub/discover", {});
    assert.equal(discRes.sessions.length, 1);
    assert.equal(discRes.sessions[0].id, "hermes_alpha_sess_1");
    assert.equal(discRes.sessions[0].model, "nous/hermes-3-alpha");

    const modelsRes = await alphaClient.rpc("agenthub/models", {});
    assert.equal(modelsRes.models[0].id, "nous/hermes-3-alpha");

    const histRes = await alphaClient.rpc("agenthub/history", { sessionId: "hermes_alpha_sess_1" });
    assert.equal(histRes.items.length, 2);
    assert.equal(histRes.items[0].text, "hello alpha");
    assert.equal(histRes.items[1].text, "alpha ready");

    const newSess = await alphaClient.rpc("session/new", { cwd: "/tmp/alpha-proj" });
    assert.ok(newSess.sessionId.startsWith("hermes_"));
    assert.equal(newSess.hermesHome, profileAlphaHome);

    const turn1 = await alphaClient.rpc("session/prompt", {
      sessionId: newSess.sessionId,
      prompt: [{ type: "text", text: "first turn" }],
    });
    assert.equal(turn1.turn, 1);
    assert.equal(turn1.hermesHome, profileAlphaHome);

    const turn2 = await alphaClient.rpc("session/prompt", {
      sessionId: newSess.sessionId,
      prompt: [{ type: "text", text: "second turn REQUIRE_PERMISSION" }],
    });
    assert.equal(turn2.turn, 2);
    assert.equal(alphaClient.permissions.length, 1);
    assert.equal(alphaClient.permissions[0].params.sessionId, newSess.sessionId);
    assert.ok(
      alphaClient.updates.some((u) => u.sessionId === newSess.sessionId && u.update?.content?.text?.includes("perm=selected")),
    );
    console.log("PASS: hermes_agent two-turn streaming, approvals & read-only metadata test");

    // Scenario 4: Concurrent multi-session + load/resume/close + invalid sessionId rejection
    const sA = await alphaClient.rpc("session/new", { cwd: "/tmp/proj-a" });
    const sB = await alphaClient.rpc("session/new", { cwd: "/tmp/proj-b" });
    assert.notEqual(sA.sessionId, sB.sessionId);

    const [pA, pB] = await Promise.all([
      alphaClient.rpc("session/prompt", {
        sessionId: sA.sessionId,
        prompt: [{ type: "text", text: "SLOW_CONCURRENT alpha" }],
      }),
      alphaClient.rpc("session/prompt", {
        sessionId: sB.sessionId,
        prompt: [{ type: "text", text: "FAST_CONCURRENT beta" }],
      }),
    ]);
    assert.equal(pA.stopReason, "end_turn");
    assert.equal(pB.stopReason, "end_turn");
    assert.ok(alphaClient.updates.some((u) => u.sessionId === sA.sessionId && u.update?.content?.text?.includes("SLOW_CONCURRENT alpha")));
    assert.ok(alphaClient.updates.some((u) => u.sessionId === sB.sessionId && u.update?.content?.text?.includes("FAST_CONCURRENT beta")));

    const loaded = await alphaClient.rpc("session/load", { sessionId: sA.sessionId, cwd: "/tmp/proj-a" });
    assert.equal(loaded.sessionId, sA.sessionId);
    assert.equal(loaded.resumed, true);

    const resumed = await alphaClient.rpc("session/resume", { sessionId: sB.sessionId, cwd: "/tmp/proj-b" });
    assert.equal(resumed.sessionId, sB.sessionId);
    assert.equal(resumed.resumed, true);

    const badLoad = await alphaClient.rpcRaw("session/load", { sessionId: "hermes_../../etc/passwd" });
    assert.equal(badLoad.error?.code, -32602);

    const closed = await alphaClient.rpc("session/close", { sessionId: sB.sessionId });
    assert.equal(closed.closed, true);
    console.log("PASS: hermes_agent concurrent multi-session & resume/close test");

    // Scenario 5: Cancel active turn
    const cancelPromise = alphaClient.rpc("session/prompt", {
      sessionId: sA.sessionId,
      prompt: [{ type: "text", text: "WAIT_FOR_CANCEL" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    alphaClient.notify("session/cancel", { sessionId: sA.sessionId });
    const cancelResult = await cancelPromise;
    assert.equal(cancelResult.stopReason, "cancelled");
    console.log("PASS: hermes_agent session/cancel test");
  } finally {
    alphaClient.close();
  }

  // Scenario 3: Two-profile isolation (HERMES_PROFILE / -p beta)
  const betaClient = startHermesInteractiveAdapter(hermesPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HERMES_ROOT: hermesRoot,
    HERMES_PROFILE: "beta",
    HERMES_BINARY: fakeBinPath,
    FAKE_HERMES_LOG: fakeLogPath,
  });
  try {
    const betaDisc = await betaClient.rpc("agenthub/discover", {});
    assert.equal(betaDisc.sessions.length, 1);
    assert.equal(betaDisc.sessions[0].id, "hermes_beta_sess_1");
    assert.equal(betaDisc.sessions[0].model, "nous/hermes-3-beta");

    const betaModels = await betaClient.rpc("agenthub/models", {});
    assert.equal(betaModels.models[0].id, "nous/hermes-3-beta");

    const betaSess = await betaClient.rpc("session/new", { cwd: "/tmp/beta-proj" });
    assert.equal(betaSess.hermesHome, profileBetaHome);
    const betaTurn = await betaClient.rpc("session/prompt", {
      sessionId: betaSess.sessionId,
      prompt: [{ type: "text", text: "isolated beta turn" }],
    });
    assert.equal(betaTurn.hermesHome, profileBetaHome);
    assert.equal(betaTurn.profile, "beta");
    console.log("PASS: hermes_agent two-profile isolation test");
  } finally {
    betaClient.close();
  }

  // Scenario 3b: Single adapter with two profiles returning the SAME native session ID (hs_1)
  const profileFirstHome = path.join(hermesRoot, "profiles", "first");
  const profileSecondHome = path.join(hermesRoot, "profiles", "second");
  fs.mkdirSync(profileFirstHome, { recursive: true });
  fs.mkdirSync(profileSecondHome, { recursive: true });

  const multiProfileClient = startHermesInteractiveAdapter(hermesPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HERMES_ROOT: hermesRoot,
    HERMES_BINARY: fakeBinPath,
    FAKE_HERMES_LOG: fakeLogPath,
  });
  try {
    const firstSess = await multiProfileClient.rpc("session/new", {
      cwd: "/tmp/first-proj",
      _meta: { profile: "first" },
    });
    const secondSess = await multiProfileClient.rpc("session/new", {
      cwd: "/tmp/second-proj",
      _meta: { profile: "second" },
    });
    assert.equal(firstSess.hermesHome, profileFirstHome);
    assert.equal(secondSess.hermesHome, profileSecondHome);
    assert.ok(firstSess.sessionId.startsWith("hermes_"));
    assert.ok(secondSess.sessionId.startsWith("hermes_"));
    assert.notEqual(firstSess.sessionId, secondSess.sessionId);

    // Explicit _meta.profile with unscoped native ID must route to the requested profile, never the other
    const firstUnscopedTurn = await multiProfileClient.rpc("session/prompt", {
      sessionId: "hermes_hs_1",
      prompt: [{ type: "text", text: "ping-first-unscoped" }],
      _meta: { profile: "first" },
    });
    assert.equal(firstUnscopedTurn.profile, "first");
    assert.equal(firstUnscopedTurn.hermesHome, profileFirstHome);
    assert.ok(
      multiProfileClient.updates.some(
        (u) => u.sessionId === firstSess.sessionId && u.update?.content?.text?.includes("ping-first-unscoped"),
      ),
      "Expected update for first profile to carry firstSess.sessionId",
    );

    const secondUnscopedTurn = await multiProfileClient.rpc("session/prompt", {
      sessionId: "hermes_hs_1",
      prompt: [{ type: "text", text: "ping-second-unscoped" }],
      _meta: { profile: "second" },
    });
    assert.equal(secondUnscopedTurn.profile, "second");
    assert.equal(secondUnscopedTurn.hermesHome, profileSecondHome);
    assert.ok(
      multiProfileClient.updates.some(
        (u) => u.sessionId === secondSess.sessionId && u.update?.content?.text?.includes("ping-second-unscoped"),
      ),
      "Expected update for second profile to carry secondSess.sessionId",
    );

    // Concurrent bidirectional prompts using scoped IDs without _meta
    const [firstScopedTurn, secondScopedTurn] = await Promise.all([
      multiProfileClient.rpc("session/prompt", {
        sessionId: firstSess.sessionId,
        prompt: [{ type: "text", text: "SLOW_CONCURRENT first-scoped" }],
      }),
      multiProfileClient.rpc("session/prompt", {
        sessionId: secondSess.sessionId,
        prompt: [{ type: "text", text: "FAST_CONCURRENT second-scoped" }],
      }),
    ]);
    assert.equal(firstScopedTurn.profile, "first");
    assert.equal(secondScopedTurn.profile, "second");
    assert.ok(
      multiProfileClient.updates.some(
        (u) => u.sessionId === firstSess.sessionId && u.update?.content?.text?.includes("first-scoped"),
      ),
    );
    assert.ok(
      multiProfileClient.updates.some(
        (u) => u.sessionId === secondSess.sessionId && u.update?.content?.text?.includes("second-scoped"),
      ),
    );

    // Unscoped colliding sessionId without _meta must be rejected (-32602) across prompt/cancel/close
    const ambigPrompt = await multiProfileClient.rpcRaw("session/prompt", {
      sessionId: "hermes_hs_1",
      prompt: [{ type: "text", text: "should-reject" }],
    });
    assert.equal(ambigPrompt.error?.code, -32602);
    const ambigCancel = await multiProfileClient.rpcRaw("session/cancel", { sessionId: "hermes_hs_1" });
    assert.equal(ambigCancel.error?.code, -32602);
    const ambigClose = await multiProfileClient.rpcRaw("session/close", { sessionId: "hermes_hs_1" });
    assert.equal(ambigClose.error?.code, -32602);

    // Conflicting scoped sessionId + explicit _meta.profile must be rejected (-32602)
    const mismatchPrompt = await multiProfileClient.rpcRaw("session/prompt", {
      sessionId: firstSess.sessionId,
      prompt: [{ type: "text", text: "wrong-profile" }],
      _meta: { profile: "second" },
    });
    assert.equal(mismatchPrompt.error?.code, -32602);

    // Same-ID cancel isolation: cancel first via explicit _meta, verify second stays active until cancelled
    const firstCancelTurn = multiProfileClient.rpc("session/prompt", {
      sessionId: firstSess.sessionId,
      prompt: [{ type: "text", text: "WAIT_FOR_CANCEL first" }],
    });
    const secondCancelTurn = multiProfileClient.rpc("session/prompt", {
      sessionId: secondSess.sessionId,
      prompt: [{ type: "text", text: "WAIT_FOR_CANCEL second" }],
    });
    await new Promise((r) => setTimeout(r, 40));

    let secondDoneEarly = false;
    secondCancelTurn.then(() => {
      secondDoneEarly = true;
    });

    const cancelFirstRes = await multiProfileClient.rpc("session/cancel", {
      sessionId: "hermes_hs_1",
      _meta: { profile: "first" },
    });
    assert.equal(cancelFirstRes.cancelled, true);
    assert.equal(cancelFirstRes.sessionId, firstSess.sessionId);
    const firstCancelled = await firstCancelTurn;
    assert.equal(firstCancelled.stopReason, "cancelled");
    assert.ok(
      multiProfileClient.updates.some(
        (u) => u.sessionId === firstSess.sessionId && u.update?.content?.text?.includes("[cancelled]"),
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(secondDoneEarly, false, "Cancelling first profile must not cancel second profile");

    multiProfileClient.notify("session/cancel", { sessionId: secondSess.sessionId });
    const secondCancelled = await secondCancelTurn;
    assert.equal(secondCancelled.stopReason, "cancelled");
    assert.ok(
      multiProfileClient.updates.some(
        (u) => u.sessionId === secondSess.sessionId && u.update?.content?.text?.includes("[cancelled]"),
      ),
    );

    // Same-ID close isolation: close first via explicit _meta, ensure third does not fall back to second
    const closeFirst = await multiProfileClient.rpc("session/close", {
      sessionId: "hermes_hs_1",
      _meta: { profile: "first" },
    });
    assert.equal(closeFirst.closed, true);
    assert.equal(closeFirst.profile, "first");
    assert.equal(closeFirst.sessionId, firstSess.sessionId);

    // Explicit non-running profile must not fall back to second's running child
    const closeThird = await multiProfileClient.rpc("session/close", {
      sessionId: "hermes_hs_1",
      _meta: { profile: "third" },
    });
    assert.equal(closeThird.closed, true);
    assert.equal(closeThird.profile, undefined);

    // Second profile's session must still be intact and usable
    const secondAfterFirstClose = await multiProfileClient.rpc("session/prompt", {
      sessionId: secondSess.sessionId,
      prompt: [{ type: "text", text: "second-still-alive" }],
    });
    assert.equal(secondAfterFirstClose.profile, "second");
    assert.equal(secondAfterFirstClose.hermesHome, profileSecondHome);
    assert.ok(
      multiProfileClient.updates.some(
        (u) => u.sessionId === secondSess.sessionId && u.update?.content?.text?.includes("second-still-alive"),
      ),
    );

    const closeSecond = await multiProfileClient.rpc("session/close", {
      sessionId: secondSess.sessionId,
    });
    assert.equal(closeSecond.closed, true);
    assert.equal(closeSecond.profile, "second");
    assert.equal(closeSecond.sessionId, secondSess.sessionId);
    console.log("PASS: hermes_agent multi-profile same-ID routing, cancel, close & attribution test");
  } finally {
    multiProfileClient.close();
  }

  // Assert no gateway start/restart/mutate command was ever invoked across all Hermes tests
  const invocations = fs
    .readFileSync(fakeLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.ok(invocations.length >= 4, "Expected recorded fake hermes CLI invocations");
  assert.ok(
    invocations.some((inv) => inv.args.includes("-p") && inv.args.includes("beta") && inv.args.includes("acp")),
    "Expected -p beta acp invocation for HERMES_PROFILE=beta",
  );
  for (const inv of invocations) {
    assert.ok(
      !inv.args.some((a) => /^(?:gateway|daemon|start|restart|stop)$/i.test(a)),
      `Unexpected gateway command in invocation: ${JSON.stringify(inv.args)}`,
    );
  }
  console.log("PASS: hermes_agent no-gateway-start invariant check");

  // 4c. Hardening: inspectHermesBinary, invalid overrides, EACCES, sanitized exits, timeouts, and hostPermissions cleanup
  const hermesAdapterMod = await import(pathToFileURL(path.join(hermesPluginDir, "adapter.mjs")).href);
  assert.equal(typeof hermesAdapterMod.inspectHermesBinary, "function", "adapter.mjs must re-export inspectHermesBinary");

  const hermesDiagDir = path.join(tmpHome, "hermes-diag-fixtures");
  fs.mkdirSync(hermesDiagDir, { recursive: true });

  const makeFakeHermesBin = (name, scriptSource) => {
    const scriptPath = path.join(hermesDiagDir, `${name}.mjs`);
    fs.writeFileSync(scriptPath, scriptSource);
    if (process.platform === "win32") {
      const cmdPath = path.join(hermesDiagDir, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
      return cmdPath;
    }
    const binPath = path.join(hermesDiagDir, name);
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    fs.chmodSync(binPath, 0o755);
    return binPath;
  };

  // Unit assertions for inspectHermesBinary (HERMES_BINARY and HERMES_ACP_BINARY)
  const missingOverridePath = path.join(hermesDiagDir, "no-such-hermes");
  const inspectMissBin = hermesAdapterMod.inspectHermesBinary({ HERMES_BINARY: missingOverridePath, PATH: "" });
  assert.equal(inspectMissBin.binary, null);
  assert.ok(inspectMissBin.error.includes("HERMES_BINARY"));
  assert.ok(inspectMissBin.error.includes(missingOverridePath));

  const inspectDirAcp = hermesAdapterMod.inspectHermesBinary({ HERMES_ACP_BINARY: hermesDiagDir, PATH: "" });
  assert.equal(inspectDirAcp.binary, null);
  assert.ok(inspectDirAcp.error.includes("HERMES_ACP_BINARY"));
  assert.ok(inspectDirAcp.error.includes(hermesDiagDir));

  // Directory HERMES_BINARY override probe
  const [hDirProbe] = await callAdapter(
    hermesPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: hermesDiagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(hDirProbe.available, false);
  assert.equal(hDirProbe.binary_path, null);
  assert.equal(hDirProbe.version, null);
  assert.ok(hDirProbe.error.includes("HERMES_BINARY"));
  assert.ok(hDirProbe.error.includes(hermesDiagDir));

  // Missing HERMES_ACP_BINARY override probe
  const [hAcpMissProbe] = await callAdapter(
    hermesPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      HERMES_HOME: hermesEmptyHome,
      HERMES_BINARY: "",
      HERMES_ACP_BINARY: missingOverridePath,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(hAcpMissProbe.available, false);
  assert.equal(hAcpMissProbe.binary_path, null);
  assert.ok(hAcpMissProbe.error.includes("HERMES_ACP_BINARY"));
  assert.ok(hAcpMissProbe.error.includes(missingOverridePath));

  const hermesEmailCanary = "synthetic.hermes+diag@example.invalid";
  const hermesSecretCanary = "HERMES_PRIVATE_CANARY_9f3c1e";

  // Exit-2 failing probe & child exit fixture (must not leak raw stderr/stdout canaries)
  const exit2HermesBin = makeFakeHermesBin(
    "hermes-exit2",
    `process.stdout.write("STDOUT_LEAK_${hermesSecretCanary}\\n");\nprocess.stderr.write("Unexpected internal failure\\nAccount: ${hermesEmailCanary}\\nSecret: ${hermesSecretCanary}\\n");\nprocess.exit(2);\n`,
  );
  const [hExit2Probe] = await callAdapter(
    hermesPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: exit2HermesBin },
    [["agenthub/probe", {}]],
  );
  assert.equal(hExit2Probe.available, false);
  assert.equal(hExit2Probe.binary_path, exit2HermesBin);
  assert.equal(hExit2Probe.version, null);
  assert.ok(hExit2Probe.error.includes("code 2"), `Expected exit code 2 in: ${hExit2Probe.error}`);
  assert.ok(hExit2Probe.error.includes("process exit error"), `Expected category in: ${hExit2Probe.error}`);
  const hExit2ProbeSerialized = JSON.stringify(hExit2Probe);
  assert.ok(!hExit2ProbeSerialized.includes(hermesEmailCanary));
  assert.ok(!hExit2ProbeSerialized.includes(hermesSecretCanary));

  const noisyHermes = makeFakeHermesBin(
    "hermes-noisy",
    `process.stderr.write("Secret: ${hermesSecretCanary}\\n");\n`,
  );
  const [noisyProbe] = await callAdapter(
    hermesPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: noisyHermes },
    [["agenthub/probe", {}]],
  );
  assert.equal(noisyProbe.available, true);
  assert.equal(noisyProbe.version, "unknown");
  assert.ok(!JSON.stringify(noisyProbe).includes(hermesSecretCanary));

  // Probe timeout fixture (SIGTERM-ignoring binary killed by SIGKILL)
  const hangHermesBin = makeFakeHermesBin(
    "hermes-hang",
    `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`,
  );
  const [hTimeoutProbe] = await callAdapter(
    hermesPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      HERMES_HOME: hermesEmptyHome,
      HERMES_BINARY: hangHermesBin,
      HERMES_PROBE_TIMEOUT_MS: "150",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(hTimeoutProbe.available, false);
  assert.equal(hTimeoutProbe.binary_path, hangHermesBin);
  assert.equal(hTimeoutProbe.version, null);
  assert.match(hTimeoutProbe.error || "", /timed out/i);
  assert.match(hTimeoutProbe.error || "", /probe timeout/i);

  // Invalid / non-positive timeout env vars fall back to defaults
  const [hFallbackTimeoutProbe] = await callAdapter(
    hermesPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      HERMES_HOME: hermesEmptyHome,
      HERMES_BINARY: fakeBinPath,
      HERMES_PROBE_TIMEOUT_MS: "-10",
      HERMES_ACP_REQUEST_TIMEOUT_MS: "not-a-number",
      HERMES_ACP_PROMPT_TIMEOUT_MS: "0",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(hFallbackTimeoutProbe.available, true);

  // POSIX-only non-executable (0644 EACCES) and SIGTERM tests
  if (process.platform !== "win32") {
    const nonExecHermes = path.join(hermesDiagDir, "hermes-non-exec");
    fs.writeFileSync(nonExecHermes, "#!/bin/sh\necho hermes-acp 1.1.1\n");
    fs.chmodSync(nonExecHermes, 0o644);

    const [hNonExecProbe] = await callAdapter(
      hermesPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: nonExecHermes },
      [["agenthub/probe", {}]],
    );
    assert.equal(hNonExecProbe.available, false);
    assert.equal(hNonExecProbe.binary_path, nonExecHermes);
    assert.equal(hNonExecProbe.version, null);
    assert.match(hNonExecProbe.error || "", /EACCES|permission/i);
    assert.ok(hNonExecProbe.error.includes("HERMES_BINARY"));

    const [hEaccesSpawn, hAliveAfterEacces] = await callAdapterRaw(
      hermesPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: nonExecHermes },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(hEaccesSpawn.error?.code, -32000);
    assert.match(hEaccesSpawn.error?.message || "", /EACCES|permission denied/i);
    assert.ok(hEaccesSpawn.error?.message?.includes(nonExecHermes));
    assert.equal(hAliveAfterEacces.result?.protocolVersion, "1.0");

    const sigtermHermesBin = makeFakeHermesBin(
      "hermes-sigterm",
      `process.stderr.write("Account: ${hermesEmailCanary}\\nSecret: ${hermesSecretCanary}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
    );
    const [hSigtermProbe] = await callAdapter(
      hermesPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: sigtermHermesBin },
      [["agenthub/probe", {}]],
    );
    assert.equal(hSigtermProbe.available, false);
    assert.equal(hSigtermProbe.binary_path, sigtermHermesBin);
    assert.equal(hSigtermProbe.version, null);
    assert.ok(hSigtermProbe.error.includes("SIGTERM"));
    assert.ok(hSigtermProbe.error.includes("signal termination"));
    const hSigtermProbeSerialized = JSON.stringify(hSigtermProbe);
    assert.ok(!hSigtermProbeSerialized.includes(hermesEmailCanary));
    assert.ok(!hSigtermProbeSerialized.includes(hermesSecretCanary));

    const [hSigtermExitResp] = await callAdapterRaw(
      hermesPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: sigtermHermesBin },
      [["session/new", { cwd: tmpHome }]],
    );
    assert.equal(hSigtermExitResp.error?.code, -32000);
    assert.ok(hSigtermExitResp.error?.message?.includes("SIGTERM"));
    assert.ok(hSigtermExitResp.error?.message?.includes("signal termination"));
    assert.ok(!JSON.stringify(hSigtermExitResp).includes(hermesEmailCanary));
    assert.ok(!JSON.stringify(hSigtermExitResp).includes(hermesSecretCanary));
  }

  // Sanitized child exit classification: auth error (>4 KiB stderr) vs generic exit-2 (no raw stderr leaks)
  const authFailHermesBin = makeFakeHermesBin(
    "hermes-auth-fail",
    `process.stderr.write("Authentication required: please login\\nAccount: ${hermesEmailCanary}\\nSecret: ${hermesSecretCanary}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
  );
  const [hAuthExitResp] = await callAdapterRaw(
    hermesPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: authFailHermesBin },
    [["session/new", { cwd: tmpHome }]],
  );
  assert.equal(hAuthExitResp.error?.code, -32000);
  assert.ok(hAuthExitResp.error?.message?.includes("code 1"));
  assert.ok(hAuthExitResp.error?.message?.includes("authentication error"));
  assert.ok(!hAuthExitResp.error?.message?.includes("hermes_acp_exited"));
  const hAuthExitSerialized = JSON.stringify(hAuthExitResp);
  assert.ok(!hAuthExitSerialized.includes(hermesEmailCanary));
  assert.ok(!hAuthExitSerialized.includes(hermesSecretCanary));

  const [hGenericExitResp] = await callAdapterRaw(
    hermesPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", HERMES_HOME: hermesEmptyHome, HERMES_BINARY: exit2HermesBin },
    [["session/new", { cwd: tmpHome }]],
  );
  assert.equal(hGenericExitResp.error?.code, -32000);
  assert.ok(hGenericExitResp.error?.message?.includes("code 2"));
  assert.ok(hGenericExitResp.error?.message?.includes("process exit error"));
  assert.ok(!hGenericExitResp.error?.message?.includes("hermes_acp_exited"));
  const hGenericExitSerialized = JSON.stringify(hGenericExitResp);
  assert.ok(!hGenericExitSerialized.includes(hermesEmailCanary));
  assert.ok(!hGenericExitSerialized.includes(hermesSecretCanary));
  assert.notEqual(hAuthExitResp.error?.message, hGenericExitResp.error?.message);

  // Control RPC timeout (HERMES_ACP_REQUEST_TIMEOUT_MS) on hung initialize + clean respawn recovery
  const initHungMarker = path.join(hermesDiagDir, "hermes-init-hung.marker");
  const flakyInitHermesBin = makeFakeHermesBin(
    "hermes-flaky-init",
    `import fs from "node:fs";
import readline from "node:readline";
const marker = ${JSON.stringify(initHungMarker)};
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, String(process.pid));
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 60_000);
      return;
    }
    out({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "1.0", agentInfo: { name: "fake-hermes-acp", version: "1.1.1" } },
    });
    return;
  }
  if (msg.method === "session/new") {
    out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered_after_init_timeout" } });
  }
});
`,
  );
  const reqTimeoutClient = startHermesInteractiveAdapter(hermesPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    HERMES_HOME: hermesEmptyHome,
    HERMES_BINARY: flakyInitHermesBin,
    HERMES_ACP_REQUEST_TIMEOUT_MS: "400",
  });
  try {
    await reqTimeoutClient.rpc("initialize", { protocolVersion: "1.0" });
    const timedOutNew = await reqTimeoutClient.rpcRaw("session/new", { cwd: tmpHome });
    assert.equal(timedOutNew.error?.code, -32000);
    assert.match(timedOutNew.error?.message || "", /timed out/i);
    assert.match(timedOutNew.error?.message || "", /initialize/i);

    const recoveredNew = await reqTimeoutClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(recoveredNew.sessionId, "hermes_recovered_after_init_timeout");
    const hungPid = Number(fs.readFileSync(initHungMarker, "utf8"));
    assert.ok(Number.isInteger(hungPid) && hungPid > 0);
    assert.throws(() => process.kill(hungPid, 0), { code: "ESRCH" });
  } finally {
    reqTimeoutClient.close();
  }

  // Prompt timeout (HERMES_ACP_PROMPT_TIMEOUT_MS) + sibling survival + hostPermissions cleanup on cancel/timeout/exit
  const permEventsLog = path.join(hermesDiagDir, "hermes-perm-events.jsonl");
  const permHardeningBin = makeFakeHermesBin(
    "hermes-perm-hardening",
    `import fs from "node:fs";
import readline from "node:readline";
const eventLog = ${JSON.stringify(permEventsLog)};
const logEvent = (ev) => fs.appendFileSync(eventLog, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let sessSeq = 0;
let permSeq = 0;
const pendingPerms = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.id !== undefined && msg.method === undefined) {
    logEvent({ kind: "perm_reply", id: msg.id, result: msg.result ?? null });
    const p = pendingPerms.get(String(msg.id));
    if (p) {
      pendingPerms.delete(String(msg.id));
      p(msg.result ?? null);
    }
    return;
  }
  if (msg.method === "session/cancel") {
    logEvent({ kind: "cancel", sessionId: msg.params?.sessionId || "" });
    return;
  }
  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    out({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", agentInfo: { name: "fake-hermes-acp", version: "1.1.1" } } });
    return;
  }
  if (method === "session/new") {
    sessSeq += 1;
    out({ jsonrpc: "2.0", id, result: { sessionId: "ph_" + sessSeq, pid: process.pid } });
    return;
  }
  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = Array.isArray(params.prompt) ? params.prompt.map((p) => p?.text || "").join(" ") : String(params.prompt || "");
    if (text.includes("HOLD_PERM_TIMEOUT") || text.includes("HOLD_PERM_CANCEL")) {
      permSeq += 1;
      const permId = "hp_" + permSeq;
      pendingPerms.set(permId, (res) => {
        if (text.includes("HOLD_PERM_CANCEL")) {
          out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", permOutcome: res?.outcome?.outcome || "" } });
        }
      });
      out({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: { sessionId: sid, toolCall: { title: "hold_perm" } },
      });
      return;
    }
    if (text.includes("HOLD_PERM_CRASH")) {
      permSeq += 1;
      const permId = "hp_" + permSeq;
      out({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: { sessionId: sid, toolCall: { title: "crash_perm" } },
      });
      setTimeout(() => {
        process.stderr.write("fatal crash\\nSecret: ${hermesSecretCanary}\\n");
        process.exit(1);
      }, 60);
      return;
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", pid: process.pid, echo: text } });
  }
});
`,
  );

  function startManualPermAdapter(pluginDir, envOverrides) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const permQueue = [];
    const permWaiters = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/request_permission") {
        if (permWaiters.length > 0) {
          permWaiters.shift()(msg);
        } else {
          permQueue.push(msg);
        }
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    const rpc = async (method, params = {}) => {
      const msg = await rpcRaw(method, params);
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    };
    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };
    const respondPerm = (id, result) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    };
    const waitPerm = () =>
      new Promise((resolve, reject) => {
        if (permQueue.length > 0) {
          resolve(permQueue.shift());
          return;
        }
        const timer = setTimeout(() => reject(new Error("Timed out waiting for permission request")), 4000);
        permWaiters.push((m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
    const close = () => {
      rl.close();
      child.kill();
    };
    return { rpc, rpcRaw, notify, respondPerm, waitPerm, close };
  }

  const permClient = startManualPermAdapter(hermesPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    HERMES_HOME: hermesEmptyHome,
    HERMES_BINARY: permHardeningBin,
    HERMES_ACP_PROMPT_TIMEOUT_MS: "220",
  });
  try {
    await permClient.rpc("initialize", { protocolVersion: "1.0" });
    const s1 = await permClient.rpc("session/new", { cwd: tmpHome });
    const s2 = await permClient.rpc("session/new", { cwd: tmpHome });
    assert.equal(s1.pid, s2.pid, "Sibling sessions on same profile should share child process");

    // 1) Prompt timeout sends session/cancel, cleans up hostPermissions, and keeps sibling s2 alive on same PID
    const timeoutPromptPromise = permClient.rpcRaw("session/prompt", {
      sessionId: s1.sessionId,
      prompt: [{ type: "text", text: "HOLD_PERM_TIMEOUT" }],
    });
    const permTimeoutReq = await permClient.waitPerm();
    assert.equal(permTimeoutReq.params.sessionId, s1.sessionId);

    const timeoutResp = await timeoutPromptPromise;
    assert.equal(timeoutResp.error?.code, -32000);
    assert.match(timeoutResp.error?.message || "", /timed out/i);
    assert.match(timeoutResp.error?.message || "", /session\/prompt/i);

    // Stale reply to timed-out permission must be ignored (already cleaned up)
    permClient.respondPerm(permTimeoutReq.id, { outcome: { outcome: "selected" } });

    const siblingRes = await permClient.rpc("session/prompt", {
      sessionId: s2.sessionId,
      prompt: [{ type: "text", text: "sibling-still-healthy" }],
    });
    assert.equal(siblingRes.stopReason, "end_turn");
    assert.equal(siblingRes.pid, s2.pid, "Prompt timeout must not kill healthy sibling session child");

    // 2) session/cancel cleans up hostPermissions for cancelled session
    const cancelPromptPromise = permClient.rpc("session/prompt", {
      sessionId: s1.sessionId,
      prompt: [{ type: "text", text: "HOLD_PERM_CANCEL" }],
    });
    const permCancelReq = await permClient.waitPerm();
    assert.equal(permCancelReq.params.sessionId, s1.sessionId);
    const cancelRes = await permClient.rpc("session/cancel", { sessionId: s1.sessionId });
    assert.equal(cancelRes.cancelled, true);
    const cancelledTurn = await cancelPromptPromise;
    assert.equal(cancelledTurn.stopReason, "cancelled");
    assert.equal(cancelledTurn.permOutcome, "cancelled");

    // Stale reply to cancelled permission must be ignored
    permClient.respondPerm(permCancelReq.id, { outcome: { outcome: "selected" } });

    // Verify logged events show cancel for s1 and no "selected" replies leaked to child
    await new Promise((r) => setTimeout(r, 30));
    const eventsBeforeCrash = fs
      .readFileSync(permEventsLog, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      eventsBeforeCrash.some((e) => e.kind === "cancel" && e.sessionId === "ph_1"),
      "Expected session/cancel forwarded for timed-out/cancelled native session ph_1",
    );
    assert.ok(
      !eventsBeforeCrash.some((e) => e.kind === "perm_reply" && e.result?.outcome?.outcome === "selected"),
      "Stale host permission replies after timeout/cancel must not be forwarded to child",
    );

    // 3) Child exit cleans up hostPermissions and allows clean respawn
    const crashPromptPromise = permClient.rpcRaw("session/prompt", {
      sessionId: s2.sessionId,
      prompt: [{ type: "text", text: "HOLD_PERM_CRASH" }],
    });
    const permCrashReq = await permClient.waitPerm();
    const crashResp = await crashPromptPromise;
    assert.equal(crashResp.error?.code, -32000);
    assert.ok(crashResp.error?.message?.includes("code 1"));
    assert.ok(!JSON.stringify(crashResp).includes(hermesSecretCanary));

    // Stale reply after child exit must not crash adapter
    permClient.respondPerm(permCrashReq.id, { outcome: { outcome: "selected" } });
    const afterCrashSess = await permClient.rpc("session/new", { cwd: tmpHome });
    assert.ok(afterCrashSess.sessionId.startsWith("hermes_"));
    assert.notEqual(afterCrashSess.pid, s2.pid, "Fresh child process should be spawned after crash");
  } finally {
    permClient.close();
  }

  console.log("PASS: hermes_agent probe, exit diagnostics, timeouts, and hostPermissions hardening tests");
}
