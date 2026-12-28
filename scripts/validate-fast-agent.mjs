import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startAdapterSession } from "./adapter-rpc-client.mjs";

function createInteractiveAdapter(pluginDir, env) {
  const session = startAdapterSession(pluginDir, env, {
    args: [path.join(pluginDir, "adapter.mjs")],
    defaultTimeoutMs: 5000,
  });

  return {
    rpc: session.rpcRaw,
    notify: session.notify,
    reply: session.respond,
    onServerRequest: session.onRequest,
    notifications: session.notifications,
    serverRequests: session.incomingRequests,
    close: session.close,
  };
}

function makeFakeExecutable(dir, name, scriptPath) {
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf8",
    );
    return cmdPath;
  }
  const binPath = path.join(dir, name);
  fs.writeFileSync(
    binPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    "utf8",
  );
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

export default async function validate({ rootDir, registry, tmpHome, callAdapter }) {
  const pluginDir = path.join(rootDir, "plugins/fast-agent");

  // 1. Registry & manifest contract checks
  const entry = registry.plugins.find((p) => p.id === "fast_agent");
  assert.ok(entry, "Missing fast_agent entry in registry.json");
  assert.equal(entry.category, "agent");
  assert.equal(entry.session_prefix, "fastagent_");
  assert.deepEqual(entry.aliases, ["fast-agent", "fast_agent_acp", "fast-agent-acp"]);
  assert.deepEqual(entry.capabilities, {
    discover: true,
    launch: true,
    resume: true,
    models: false,
    history: true,
    approvals: true,
  });

  // 2. Unit tests for binary discovery priority & spawn args
  const { discoverFastAgentLaunch, getAcpSpawnArgs, resolveSpawnSpec } = await import(
    pathToFileURL(path.join(pluginDir, "adapter.mjs")).href
  );
  const discDir = path.join(tmpHome, "fast-agent-discovery");
  const binDirA = path.join(discDir, "bin-a");
  const binDirB = path.join(discDir, "bin-b");
  fs.mkdirSync(binDirA, { recursive: true });
  fs.mkdirSync(binDirB, { recursive: true });
  const dummyAcp = path.join(binDirA, "fast-agent-acp");
  const dummyCli = path.join(binDirA, "fast-agent");
  const dummyCliOnly = path.join(binDirB, "fast-agent");
  fs.writeFileSync(dummyAcp, "#!/bin/sh\n", "utf8");
  fs.writeFileSync(dummyCli, "#!/bin/sh\n", "utf8");
  fs.writeFileSync(dummyCliOnly, "#!/bin/sh\n", "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(dummyAcp, 0o755);
    fs.chmodSync(dummyCli, 0o755);
    fs.chmodSync(dummyCliOnly, 0o755);
  }

  // Prefers fast-agent-acp on PATH
  const autoAcp = discoverFastAgentLaunch(
    { HOME: discDir, USERPROFILE: discDir, PATH: binDirA },
    "linux",
  );
  assert.equal(autoAcp.binary, dummyAcp);
  assert.equal(autoAcp.mode, "acp");
  assert.deepEqual(getAcpSpawnArgs(autoAcp.binary, autoAcp.mode), []);

  // Falls back to fast-agent serve --transport acp
  const autoServe = discoverFastAgentLaunch(
    { HOME: discDir, USERPROFILE: discDir, PATH: binDirB },
    "linux",
  );
  assert.equal(autoServe.binary, dummyCliOnly);
  assert.equal(autoServe.mode, "serve");
  const serveArgs = getAcpSpawnArgs(autoServe.binary, autoServe.mode);
  assert.deepEqual(serveArgs, ["serve", "--transport", "acp"]);
  assert.ok(!serveArgs.includes("--no-permissions"));

  // Explicit FAST_AGENT_ACP_BINARY fails closed when invalid
  const badOverride = discoverFastAgentLaunch(
    {
      HOME: discDir,
      USERPROFILE: discDir,
      PATH: binDirA,
      FAST_AGENT_ACP_BINARY: path.join(discDir, "does-not-exist"),
    },
    "linux",
  );
  assert.equal(badOverride.binary, null);
  assert.ok(badOverride.error.includes("FAST_AGENT_ACP_BINARY"));

  // 3. Missing CLI probe & graceful fallbacks
  const [missingInit, missingProbe, missingDisc, missingHist] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      FAST_AGENT_ACP_BINARY: "",
      FAST_AGENT_BINARY: "",
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "fastagent_sess_1" }],
    ],
  );
  assert.equal(missingInit.protocolVersion, "1.0");
  assert.equal(missingInit.capabilities.models, false);
  assert.equal(missingInit.capabilities.approvals, true);
  assert.equal(missingProbe.available, false);
  assert.equal(missingProbe.binary_path, null);
  assert.ok(String(missingProbe.error || "").includes("fast-agent"));
  assert.deepEqual(missingDisc.sessions, []);
  assert.deepEqual(missingHist.items, []);
  console.log("PASS: fast_agent missing CLI probe & discovery priority tests");

  // 4. Isolated fake fast-agent ACP CLI script
  const fakeDir = path.join(tmpHome, "fake-fast-agent");
  fs.mkdirSync(fakeDir, { recursive: true });
  const spawnLogFile = path.join(fakeDir, "spawn-log.jsonl");
  const fakeScript = path.join(fakeDir, "fake-fast-agent.mjs");
  fs.writeFileSync(
    fakeScript,
    `import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const logFile = process.env.FAKE_FAST_AGENT_LOG || "";
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ argv: args }) + "\\n", "utf8");
}

if (args.includes("--version")) {
  process.stdout.write("fast-agent-acp 0.11.0-fake\\n");
  process.exit(0);
}

if (args.includes("--no-permissions")) {
  process.stderr.write("Unexpected --no-permissions flag\\n");
  process.exit(9);
}

const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let nextSession = 1;
let nextPermId = 0; // Starts at 0 to exercise numeric-zero JSON-RPC ID handling
const pendingPerms = new Map();
const activeTurns = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
    const p = pendingPerms.get(String(msg.id));
    if (p) {
      pendingPerms.delete(String(msg.id));
      p.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const turn = activeTurns.get(sid);
    if (turn) {
      turn.cancelled = true;
      if (turn.timer) clearTimeout(turn.timer);
      if (!turn.waitingPerm) {
        activeTurns.delete(sid);
        out({ jsonrpc: "2.0", id: turn.reqId, result: { stopReason: "cancelled" } });
      }
    }
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    if (params.protocolVersion !== 1) {
      out({ jsonrpc: "2.0", id, error: { code: -32602, message: "Expected integer protocolVersion 1" } });
      return;
    }
    out({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fast-agent-acp", version: "0.11.0-fake" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === "session/list") {
    if (!params.cursor) {
      out({
        jsonrpc: "2.0",
        id,
        result: {
          sessions: [
            {
              sessionId: "fa_sess_1",
              cwd: "/tmp/fa-proj-1",
              title: "First Fast Agent Session",
              updatedAt: "2026-12-20T10:00:00Z",
            },
          ],
          nextCursor: "page2",
        },
      });
    } else if (params.cursor === "page2") {
      out({
        jsonrpc: "2.0",
        id,
        result: {
          sessions: [
            {
              sessionId: "fa_sess_2",
              cwd: "/tmp/fa-proj-2",
              title: "Second Fast Agent Session",
              updatedAt: "2026-12-21T12:00:00Z",
            },
          ],
          nextCursor: null,
        },
      });
    } else {
      out({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });
    }
    return;
  }

  if (method === "session/new") {
    if (params._meta?.invalidId) {
      out({ jsonrpc: "2.0", id, result: { sessionId: "../invalid" } });
      return;
    }
    if (params._meta?.prefixedId) {
      out({ jsonrpc: "2.0", id, result: { sessionId: "fastagent_original" } });
      return;
    }
    if (!params.cwd || !path.isAbsolute(String(params.cwd))) {
      out({ jsonrpc: "2.0", id, error: { code: -32602, message: "cwd must be absolute" } });
      return;
    }
    const sid = \`fa_new_\${nextSession++}\`;
    out({ jsonrpc: "2.0", id, result: { sessionId: sid, cwd: params.cwd } });
    return;
  }

  if (method === "session/load") {
    const sid = String(params.sessionId || "");
    if (sid === "missing_sess") {
      out({ jsonrpc: "2.0", id, error: { code: -32002, message: "Session not found" } });
      return;
    }
    if (sid === "busy_sess") {
      out({ jsonrpc: "2.0", id, error: { code: -32003, message: "Session is busy" } });
      return;
    }
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "session_info_update",
          title: "Replayed Fast Agent Title",
          updatedAt: "2026-12-22T08:30:00Z",
        },
      },
    });
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Hello from replay" },
        },
      },
    });
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply part 1. " },
        },
      },
    });
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply part 2." },
        },
      },
    });
    out({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/resume") {
    const sid = String(params.sessionId || "");
    if (sid === "missing_sess") {
      out({ jsonrpc: "2.0", id, error: { code: -32002, message: "Session not found" } });
      return;
    }
    if (sid === "busy_sess") {
      out({ jsonrpc: "2.0", id, error: { code: -32003, message: "Session is busy" } });
      return;
    }
    out({ jsonrpc: "2.0", id, result: { sessionId: sid, resumed: true } });
    return;
  }

  if (method === "session/set_mode") {
    out({ jsonrpc: "2.0", id, result: { modeId: params.modeId || "default" } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = Array.isArray(params.prompt)
      ? params.prompt.map((p) => p?.text || "").join(" ")
      : String(params.prompt || "");

    if (text.includes("SLOW_STREAM")) {
      const turn = { reqId: id, cancelled: false, waitingPerm: false, timer: null };
      activeTurns.set(sid, turn);
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." } },
        },
      });
      turn.timer = setTimeout(() => {
        activeTurns.delete(sid);
        if (!turn.cancelled) {
          out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }
      }, 4000);
      return;
    }

    if (text.includes("NEED_PERMISSION")) {
      const turn = { reqId: id, cancelled: false, waitingPerm: true, timer: null };
      activeTurns.set(sid, turn);
      const permId = nextPermId++;
      const permPromise = new Promise((resolve) => {
        pendingPerms.set(String(permId), { resolve });
      });
      out({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: {
            toolCallId: \`tc_\${permId}\`,
            title: "Run shell tool",
            kind: "execute",
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
            { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
          ],
        },
      });
      permPromise.then((outcomeRes) => {
        activeTurns.delete(sid);
        const outcome = outcomeRes?.outcome?.outcome || "";
        const selected = outcomeRes?.outcome?.optionId || "";
        if (outcome === "cancelled" || turn.cancelled) {
          out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
          return;
        }
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: \`perm:\${selected || outcome}\` },
            },
          },
        });
        out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      return;
    }

    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: \`echo:\${text}\` } },
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  out({ jsonrpc: "2.0", id, error: { code: -32601, message: \`Method not found: \${method}\` } });
});
`,
    "utf8",
  );

  const fakeAcpBin = makeFakeExecutable(fakeDir, "fast-agent-acp", fakeScript);
  const fakeServeBin = makeFakeExecutable(fakeDir, "fast-agent", fakeScript);

  // 5. Full E2E via fast-agent-acp
  const client = createInteractiveAdapter(pluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    FAST_AGENT_ACP_BINARY: fakeAcpBin,
    FAST_AGENT_BINARY: "",
    FAKE_FAST_AGENT_LOG: spawnLogFile,
  });

  try {
    const initResp = await client.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(initResp.result?.protocolVersion, "1.0");
    assert.deepEqual(initResp.result?.capabilities, entry.capabilities);

    const probeResp = await client.rpc("agenthub/probe", {});
    assert.equal(probeResp.result?.available, true);
    assert.equal(probeResp.result?.version, "fast-agent-acp 0.11.0-fake");

    // Paginated discover
    const discResp = await client.rpc("agenthub/discover", {});
    assert.deepEqual(
      discResp.result?.sessions?.map((s) => s.id),
      ["fastagent_fa_sess_2", "fastagent_fa_sess_1"],
    );
    assert.equal(discResp.result.sessions[0].title, "Second Fast Agent Session");
    assert.equal(discResp.result.sessions[1].title, "First Fast Agent Session");

    // History replay capture with zero stdout leakage
    const notifCountBeforeHist = client.notifications.length;
    const histResp = await client.rpc("agenthub/history", { sessionId: "fastagent_fa_sess_1" });
    assert.equal(client.notifications.length, notifCountBeforeHist, "agenthub/history must suppress replay leakage");
    assert.equal(histResp.result?.title, "Replayed Fast Agent Title");
    assert.equal(histResp.result?.items?.length, 2);
    assert.equal(histResp.result.items[0].type, "userMessage");
    assert.equal(histResp.result.items[0].text, "Hello from replay");
    assert.equal(histResp.result.items[1].type, "agentMessage");
    assert.equal(histResp.result.items[1].text, "Reply part 1. Reply part 2.");

    // -32002 (not found) and -32003 (busy) handling without crashing
    const histNotFound = await client.rpc("agenthub/history", { sessionId: "fastagent_missing_sess" });
    assert.equal(histNotFound.error?.code, -32002);
    const histBusy = await client.rpc("agenthub/history", { sessionId: "fastagent_busy_sess" });
    assert.equal(histBusy.error?.code, -32003);

    const resumeNotFound = await client.rpc("session/resume", { sessionId: "fastagent_missing_sess", cwd: "." });
    assert.equal(resumeNotFound.error?.code, -32002);
    const resumeBusy = await client.rpc("session/resume", { sessionId: "fastagent_busy_sess", cwd: "." });
    assert.equal(resumeBusy.error?.code, -32003);

    // session/resume happy path
    const resumeOk = await client.rpc("session/resume", { sessionId: "fastagent_fa_sess_1", cwd: "." });
    assert.equal(resumeOk.result?.sessionId, "fastagent_fa_sess_1");

    // session/new enforces absolute cwd even when relative "." is passed
    const newResp = await client.rpc("session/new", { cwd: "." });
    assert.equal(newResp.result?.sessionId, "fastagent_fa_new_1");
    assert.ok(path.isAbsolute(newResp.result?.cwd));
    const invalidNew = await client.rpc("session/new", { cwd: ".", _meta: { invalidId: true } });
    assert.equal(invalidNew.error?.code, -32000);
    const prefixed = await client.rpc("session/new", { cwd: ".", _meta: { prefixedId: true } });
    assert.equal(prefixed.result?.sessionId, "fastagent_fastagent_original");
    const resumed = await client.rpc("session/resume", { sessionId: prefixed.result.sessionId, cwd: "." });
    assert.equal(resumed.result?.sessionId, prefixed.result.sessionId);
    const invalidLoad = await client.rpc("session/load", { sessionId: "fastagent_bad\n" });
    assert.equal(invalidLoad.error?.code, -32602);

    // session/set_mode
    const modeResp = await client.rpc("session/set_mode", {
      sessionId: "fastagent_fa_new_1",
      modeId: "code",
    });
    assert.equal(modeResp.result?.modeId, "code");

    // Multi-turn streaming
    const turn1 = await client.rpc("session/prompt", {
      sessionId: "fastagent_fa_new_1",
      prompt: [{ type: "text", text: "turn-one" }],
    });
    assert.equal(turn1.result?.stopReason, "end_turn");

    const turn2 = await client.rpc("session/prompt", {
      sessionId: "fastagent_fa_new_1",
      prompt: [{ type: "text", text: "turn-two" }],
    });
    assert.equal(turn2.result?.stopReason, "end_turn");
    assert.ok(
      client.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.sessionId === "fastagent_fa_new_1" &&
          n.params?.update?.content?.text === "echo:turn-two",
      ),
    );

    // Bidirectional session/request_permission (allow_once, numeric child id 0)
    let seenPermReq = null;
    client.onServerRequest((req) => {
      if (req.method === "session/request_permission") {
        seenPermReq = req;
      }
    });

    const permTurn1Promise = client.rpc("session/prompt", {
      sessionId: "fastagent_fa_new_1",
      prompt: [{ type: "text", text: "NEED_PERMISSION allow" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(seenPermReq, "Expected session/request_permission from adapter");
    assert.equal(seenPermReq.params?.sessionId, "fastagent_fa_new_1");
    const invalidCancel = await client.rpc("session/cancel", {});
    assert.equal(invalidCancel.error?.code, -32602);
    assert.deepEqual(
      seenPermReq.params?.options?.map((o) => o.kind),
      ["allow_once", "allow_always", "reject_once", "reject_always"],
    );
    client.reply(seenPermReq.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
    const permTurn1 = await permTurn1Promise;
    assert.equal(permTurn1.result?.stopReason, "end_turn");
    assert.ok(
      client.notifications.some(
        (n) => n.params?.update?.content?.text === "perm:allow_once",
      ),
    );

    // Bidirectional session/request_permission (reject_once)
    seenPermReq = null;
    const permTurn2Promise = client.rpc("session/prompt", {
      sessionId: "fastagent_fa_new_1",
      prompt: [{ type: "text", text: "NEED_PERMISSION reject" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(seenPermReq, "Expected second session/request_permission");
    client.reply(seenPermReq.id, { outcome: { outcome: "selected", optionId: "reject_once" } });
    const permTurn2 = await permTurn2Promise;
    assert.equal(permTurn2.result?.stopReason, "end_turn");
    assert.ok(
      client.notifications.some(
        (n) => n.params?.update?.content?.text === "perm:reject_once",
      ),
    );

    // session/cancel while permission request is pending
    seenPermReq = null;
    const permCancelPromise = client.rpc("session/prompt", {
      sessionId: "fastagent_fa_new_1",
      prompt: [{ type: "text", text: "NEED_PERMISSION cancel" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(seenPermReq, "Expected third session/request_permission before cancel");
    client.notify("session/cancel", { sessionId: "fastagent_fa_new_1" });
    const permCancelRes = await permCancelPromise;
    assert.equal(permCancelRes.result?.stopReason, "cancelled");

    // session/cancel during streaming turn + recovery turn
    const slowPromise = client.rpc("session/prompt", {
      sessionId: "fastagent_fa_new_1",
      prompt: [{ type: "text", text: "SLOW_STREAM" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    client.notify("session/cancel", { sessionId: "fastagent_fa_new_1" });
    const slowRes = await slowPromise;
    assert.equal(slowRes.result?.stopReason, "cancelled");

    const recoveryTurn = await client.rpc("session/prompt", {
      sessionId: "fastagent_fa_new_1",
      prompt: [{ type: "text", text: "post-cancel-ok" }],
    });
    assert.equal(recoveryTurn.result?.stopReason, "end_turn");
  } finally {
    client.close();
  }

  // 6. Verify fallback `fast-agent serve --transport acp` spawn args & no `--no-permissions`
  const serveLogFile = path.join(fakeDir, "serve-log.jsonl");
  const serveClient = createInteractiveAdapter(pluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    FAST_AGENT_ACP_BINARY: "",
    FAST_AGENT_BINARY: fakeServeBin,
    FAKE_FAST_AGENT_LOG: serveLogFile,
  });
  try {
    const disc = await serveClient.rpc("agenthub/discover", {});
    assert.equal(disc.result?.sessions?.length, 2);
  } finally {
    serveClient.close();
  }
  const serveSpawns = fs
    .readFileSync(serveLogFile, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.ok(
    serveSpawns.some(
      (s) =>
        JSON.stringify(s.argv) === JSON.stringify(["serve", "--transport", "acp"]) &&
        !s.argv.includes("--no-permissions"),
    ),
    `Expected ['serve', '--transport', 'acp'] without --no-permissions, got: ${JSON.stringify(serveSpawns)}`,
  );

  // 7. Hardening regression tests covering all six defects

  // 7a. 0644 PATH shadowing and explicit override EACCES / directory errors (POSIX)
  if (process.platform !== "win32") {
    const shadowDir = path.join(tmpHome, "fast-agent-shadow");
    const nonExecDir = path.join(shadowDir, "non-exec");
    const execDir = path.join(shadowDir, "exec");
    fs.mkdirSync(nonExecDir, { recursive: true });
    fs.mkdirSync(execDir, { recursive: true });
    const nonExecAcp = path.join(nonExecDir, "fast-agent-acp");
    const execAcp = path.join(execDir, "fast-agent-acp");
    fs.writeFileSync(nonExecAcp, "#!/bin/sh\n", "utf8");
    fs.chmodSync(nonExecAcp, 0o644);
    fs.writeFileSync(execAcp, "#!/bin/sh\n", "utf8");
    fs.chmodSync(execAcp, 0o755);

    const shadowed = discoverFastAgentLaunch(
      {
        HOME: shadowDir,
        USERPROFILE: shadowDir,
        PATH: `${nonExecDir}${path.delimiter}${execDir}`,
      },
      "linux",
    );
    assert.equal(shadowed.binary, execAcp, "Non-executable 0644 file must not shadow executable PATH binary");
    assert.equal(shadowed.error, null);

    const eaccesAcp = discoverFastAgentLaunch(
      { HOME: shadowDir, USERPROFILE: shadowDir, PATH: "", FAST_AGENT_ACP_BINARY: nonExecAcp },
      "linux",
    );
    assert.equal(eaccesAcp.binary, null);
    assert.ok(eaccesAcp.error.includes("EACCES"), `Expected EACCES error, got: ${eaccesAcp.error}`);

    const dirOverride = discoverFastAgentLaunch(
      { HOME: shadowDir, USERPROFILE: shadowDir, PATH: "", FAST_AGENT_BINARY: execDir },
      "linux",
    );
    assert.equal(dirOverride.binary, null);
    assert.ok(
      /directory/i.test(dirOverride.error),
      `Expected directory error, got: ${dirOverride.error}`,
    );
  }

  // 7b. Probe timeout (ETIMEDOUT), version sanitization, and binary_path: null on failure
  const hardDir = path.join(tmpHome, "fast-agent-hardening");
  fs.mkdirSync(hardDir, { recursive: true });

  const slowProbeScript = path.join(hardDir, "slow-probe.mjs");
  fs.writeFileSync(
    slowProbeScript,
    `setTimeout(() => { process.stdout.write("fast-agent-acp 0.11.0\\n"); process.exit(0); }, 2000);\n`,
    "utf8",
  );
  const slowProbeBin = makeFakeExecutable(hardDir, "fast-agent-acp-slow", slowProbeScript);
  const [slowProbeRes] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      FAST_AGENT_ACP_BINARY: slowProbeBin,
      FAST_AGENT_PROBE_TIMEOUT_MS: "120",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(slowProbeRes.available, false);
  assert.equal(slowProbeRes.binary_path, null);
  assert.equal(slowProbeRes.version, null);
  assert.ok(
    String(slowProbeRes.error || "").includes("ETIMEDOUT"),
    `Expected ETIMEDOUT probe error, got: ${slowProbeRes.error}`,
  );

  const leakyProbeScript = path.join(hardDir, "leaky-probe.mjs");
  const probeCanary = "PRIVATE_PROBE_CANARY_84729";
  fs.writeFileSync(
    leakyProbeScript,
    `process.stdout.write("DIAGNOSTIC: ${probeCanary}\\n");
process.stderr.write("STDERR_SECRET: ${probeCanary}\\n");
process.exit(0);\n`,
    "utf8",
  );
  const leakyProbeBin = makeFakeExecutable(hardDir, "fast-agent-acp-leaky", leakyProbeScript);
  const [leakyProbeRes] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      FAST_AGENT_ACP_BINARY: leakyProbeBin,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(leakyProbeRes.available, true);
  assert.equal(leakyProbeRes.version, null, "Raw non-version stdout must not leak into version");
  assert.ok(!JSON.stringify(leakyProbeRes).includes(probeCanary));

  const failProbeScript = path.join(hardDir, "fail-probe.mjs");
  fs.writeFileSync(
    failProbeScript,
    `process.stderr.write("Authorization failed: ${probeCanary}\\n"); process.exit(1);\n`,
    "utf8",
  );
  const failProbeBin = makeFakeExecutable(hardDir, "fast-agent-acp-fail-probe", failProbeScript);
  const [failProbeRes] = await callAdapter(
    pluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      FAST_AGENT_ACP_BINARY: failProbeBin,
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(failProbeRes.available, false);
  assert.equal(failProbeRes.binary_path, null, "Failed probe must set binary_path to null");
  assert.equal(failProbeRes.version, null);
  assert.ok(
    /authentication error/i.test(String(failProbeRes.error || "")),
    `Expected authentication error classification, got: ${failProbeRes.error}`,
  );
  assert.ok(!String(failProbeRes.error || "").includes(probeCanary));

  // 7c. protocolVersion !== 1 rejection in ensureChildInit
  const badProtoScript = path.join(hardDir, "bad-proto.mjs");
  fs.writeFileSync(
    badProtoScript,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }) + "\\n");
  }
});\n`,
    "utf8",
  );
  const badProtoBin = makeFakeExecutable(hardDir, "fast-agent-acp-badproto", badProtoScript);
  const badProtoClient = createInteractiveAdapter(pluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    FAST_AGENT_ACP_BINARY: badProtoBin,
  });
  try {
    const badProtoResp = await badProtoClient.rpc("session/new", { cwd: "." });
    assert.ok(badProtoResp.error, "Expected error when child returns protocolVersion !== 1");
    assert.ok(
      /protocolVersion/i.test(String(badProtoResp.error.message || "")),
      `Expected protocolVersion error, got: ${badProtoResp.error.message}`,
    );
  } finally {
    badProtoClient.close();
  }

  // 7d. stderr auth error classification without raw stderr leakage
  const authExitScript = path.join(hardDir, "auth-exit.mjs");
  const stderrCanary = "SECRET_API_KEY_CANARY_99123";
  fs.writeFileSync(
    authExitScript,
    `process.stderr.write("401 Unauthorized: invalid api key ${stderrCanary}\\n");
process.exit(1);\n`,
    "utf8",
  );
  const authExitBin = makeFakeExecutable(hardDir, "fast-agent-acp-authexit", authExitScript);
  const authExitClient = createInteractiveAdapter(pluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    FAST_AGENT_ACP_BINARY: authExitBin,
  });
  try {
    const authResp = await authExitClient.rpc("session/new", { cwd: "." });
    assert.ok(authResp.error, "Expected error on auth exit");
    assert.ok(
      /authentication error/i.test(String(authResp.error.message || "")),
      `Expected authentication error category, got: ${authResp.error.message}`,
    );
    assert.ok(
      !String(authResp.error.message || "").includes(stderrCanary),
      "Raw stderr canary must not leak into JSON-RPC error message",
    );
  } finally {
    authExitClient.close();
  }

  // 7e. SIGTERM-ignoring child reaping on host stdin EOF (POSIX)
  if (process.platform !== "win32") {
    const pidFile = path.join(hardDir, "stubborn-child.pid");
    const stubbornScript = path.join(hardDir, "stubborn-child.mjs");
    fs.writeFileSync(
      stubbornScript,
      `import fs from "node:fs";
import readline from "node:readline";
process.on("SIGTERM", () => { /* intentionally ignore SIGTERM */ });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "stubborn_1", cwd: msg.params.cwd } }) + "\\n");
  }
});
setInterval(() => {}, 10_000);\n`,
      "utf8",
    );
    const stubbornBin = makeFakeExecutable(hardDir, "fast-agent-acp-stubborn", stubbornScript);
    const stubbornClient = createInteractiveAdapter(pluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      FAST_AGENT_ACP_BINARY: stubbornBin,
    });
    const stubbornNew = await stubbornClient.rpc("session/new", { cwd: "." });
    assert.equal(stubbornNew.result?.sessionId, "fastagent_stubborn_1");
    const stubbornPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(stubbornPid) && stubbornPid > 0);
    // Close host stdin to trigger adapter EOF shutdown & SIGTERM -> SIGKILL escalation
    stubbornClient.close();

    let reaped = false;
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      try {
        process.kill(stubbornPid, 0);
      } catch (err) {
        if (err?.code === "ESRCH") {
          reaped = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!reaped) {
      try {
        process.kill(stubbornPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    assert.ok(reaped, `Expected SIGTERM-ignoring child (pid ${stubbornPid}) to be reaped on host stdin EOF`);
  }

  // 7f. Windows %~dp0 .cmd shim resolution without trailing % and without shell: true
  const winShimDir = path.join(hardDir, "win-shims");
  const winPkgDir = path.join(winShimDir, "node_modules", "fast-agent-acp", "bin");
  fs.mkdirSync(winPkgDir, { recursive: true });
  const winJsTarget = path.join(winPkgDir, "cli.mjs");
  fs.writeFileSync(winJsTarget, "console.log('0.11.0');\n", "utf8");
  const winDp0Cmd = path.join(winShimDir, "fast-agent-acp.cmd");
  fs.writeFileSync(
    winDp0Cmd,
    '@echo off\r\n"%_prog%" "%~dp0\\node_modules\\fast-agent-acp\\bin\\cli.mjs" %*\r\n',
    "utf8",
  );
  const resolvedDp0 = resolveSpawnSpec(winDp0Cmd, ["--version"], "win32");
  assert.equal(resolvedDp0.command, process.execPath);
  assert.deepEqual(resolvedDp0.args, [winJsTarget, "--version"]);
  assert.equal(resolvedDp0.options.shell, undefined);
  assert.equal(resolvedDp0.options.windowsHide, true);

  const winNonJsCmd = path.join(winShimDir, "fast-agent-native.cmd");
  fs.writeFileSync(winNonJsCmd, "@echo off\r\n%~dp0\\fast-agent.exe %*\r\n", "utf8");
  const resolvedNonJs = resolveSpawnSpec(winNonJsCmd, ["serve", "--transport", "acp"], "win32");
  assert.equal(resolvedNonJs.command, "cmd.exe");
  assert.deepEqual(resolvedNonJs.args, ["/d", "/s", "/c", winNonJsCmd, "serve", "--transport", "acp"]);
  assert.equal(resolvedNonJs.options.shell, undefined);
  assert.equal(resolvedNonJs.options.windowsHide, true);
  assert.throws(() => resolveSpawnSpec(winNonJsCmd, ["--version&calc"], "win32"));
  assert.throws(() => resolveSpawnSpec(path.join(winShimDir, "bad&name.cmd"), ["--version"], "win32"));

  console.log("PASS: fast_agent ACP plugin isolated fake-CLI tests");
}
