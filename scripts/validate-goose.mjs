import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export default async function validate({ rootDir, registry, tmpHome, callAdapter, callAdapterRaw }) {
  // 8. Goose native ACP plugin isolated fake-CLI tests
  {
  const gooseEntry = registry.plugins.find((p) => p.id === "goose");
  assert.equal(gooseEntry?.session_prefix, "goose_");
  assert.ok(gooseEntry?.session_prefixes?.includes("goose_"));
  const prefixes = registry.plugins.map((p) => p.session_prefix).filter(Boolean);
  assert.equal(new Set(prefixes).size, prefixes.length, "Duplicate session_prefix in registry.json");

  // 5a. Missing CLI probe & graceful metadata fallbacks
  const missingBinPath = path.join(tmpHome, "nonexistent-goose-bin");
  const [gMissingInit, gMissingProbe, gMissingDisc, gMissingModels, gMissingHist] =
    await callAdapter(
      path.join(rootDir, "plugins/goose"),
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: missingBinPath },
      [
        ["initialize", { protocolVersion: 1 }],
        ["agenthub/probe", {}],
        ["agenthub/discover", {}],
        ["agenthub/models", {}],
        ["agenthub/history", { sessionId: "goose_sess_1" }],
      ],
    );
  assert.equal(gMissingInit.protocolVersion, 1);
  assert.equal(gMissingProbe.available, false);
  assert.equal(gMissingProbe.binary_path, null);
  assert.equal(gMissingProbe.version, null);
  assert.ok(gMissingProbe.error.includes("GOOSE_BINARY"));
  assert.ok(gMissingProbe.error.includes(missingBinPath));
  assert.deepEqual(gMissingDisc.sessions, []);
  assert.deepEqual(gMissingModels.models, []);
  assert.deepEqual(gMissingHist.items, []);
  console.log("PASS: goose missing CLI probe & fallback test");

  // 5b. Create isolated fake goose CLI (implements --version and `acp` stdio server)
  const fakeGooseScript = path.join(tmpHome, "fake-goose.mjs");
  fs.writeFileSync(
    fakeGooseScript,
    `import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("goose 1.64.0-fake\\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("Expected acp subcommand\\n");
  process.exit(2);
}

const initDelayMs = Number(process.env.FAKE_GOOSE_INIT_DELAY_MS || 0);
const loadDelayMs = Number(process.env.FAKE_GOOSE_LOAD_DELAY_MS || 0);
const loadTextOverride = process.env.FAKE_GOOSE_LOAD_TEXT || "";
const promptDelayMs = Number(process.env.FAKE_GOOSE_PROMPT_DELAY_MS || 0);
const loadLogFile = process.env.FAKE_GOOSE_LOAD_LOG || "";
const promptLogFile = process.env.FAKE_GOOSE_PROMPT_LOG || "";

const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let nextSession = 1;
let nextPermId = 100;
const sessions = new Map();
const pendingPerms = new Map();
const activeTurns = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined) {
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
      if (!turn.waitingPermission) {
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
    const sendInit = () => {
      out({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "goose", version: "1.64.0-fake" },
          agentCapabilities: { loadSession: true },
        },
      });
    };
    if (initDelayMs > 0) {
      setTimeout(sendInit, initDelayMs);
    } else {
      sendInit();
    }
    return;
  }

  if (method === "session/new") {
    const sid = "native_s" + nextSession++;
    const rec = {
      sessionId: sid,
      cwd: params.cwd || ".",
      title: "Fake Goose Session " + sid,
      updatedAt: "2026-12-17T12:00:00.000Z",
      enabledExtensions: params._meta?.enabledExtensions,
      mcpServers: params.mcpServers,
      mode: "auto",
      model: "claude-sonnet-4",
    };
    sessions.set(sid, rec);
    out({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "claude-sonnet-4",
            options: [
              { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
              { value: "gpt-4.1", name: "GPT-4.1" },
            ],
          },
        ],
        _meta: {
          receivedEnabledExtensions: params._meta?.enabledExtensions,
          receivedMcpServers: params.mcpServers,
        },
      },
    });
    return;
  }

  if (method === "session/list") {
    out({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: Array.from(sessions.values()).map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd,
          title: s.title,
          updatedAt: s.updatedAt,
          _meta: { model: s.model },
        })),
      },
    });
    return;
  }

  if (method === "session/load") {
    const sid = String(params.sessionId || "");
    if (!Array.isArray(params.mcpServers) || params.mcpServers.length !== 0) {
      out({ jsonrpc: "2.0", id, error: { code: -32602, message: "Expected empty mcpServers on session/load" } });
      return;
    }
    if (loadLogFile) {
      fs.appendFileSync(loadLogFile, sid + "|" + String(params.cwd || "") + "\\n");
    }
    const emitLoad = () => {
      if (loadTextOverride) {
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: loadTextOverride } },
          },
        });
      } else {
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "history user prompt" } },
          },
        });
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } },
          },
        });
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "history reply" } },
          },
        });
      }
      out({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId: sid,
          configOptions: [
            { id: "model", category: "model", currentValue: "claude-sonnet-4", options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
          ],
          _meta: { receivedMcpServers: params.mcpServers },
        },
      });
    };
    if (loadDelayMs > 0) {
      setTimeout(emitLoad, loadDelayMs);
    } else {
      emitLoad();
    }
    return;
  }

  if (method === "session/set_mode") {
    out({ jsonrpc: "2.0", id, result: { modeId: params.modeId } });
    return;
  }

  if (method === "session/set_config_option") {
    out({ jsonrpc: "2.0", id, result: { configId: params.configId, value: params.value } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = String(params.prompt?.[0]?.text || "");
    if (promptLogFile) {
      fs.appendFileSync(promptLogFile, sid + "|" + text + "\\n");
    }

    if (text === "crash") {
      process.exit(1);
    }

    if (text === "stream_cancel") {
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial stream..." } },
        },
      });
      const turn = { reqId: id, cancelled: false, waitingPermission: false, timer: null };
      turn.timer = setTimeout(() => {
        if (!turn.cancelled) {
          activeTurns.delete(sid);
          out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }
      }, 4000);
      activeTurns.set(sid, turn);
      return;
    }

    if (text === "need_perm" || text === "perm_cancel") {
      const permId = nextPermId++;
      const turn = { reqId: id, cancelled: false, waitingPermission: true, timer: null };
      activeTurns.set(sid, turn);
      new Promise((resolve) => {
        pendingPerms.set(String(permId), { resolve });
      }).then((permResult) => {
        activeTurns.delete(sid);
        const outcome = permResult?.outcome?.outcome;
        const optionId = permResult?.outcome?.optionId || "";
        if (outcome === "cancelled" || turn.cancelled) {
          out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
          return;
        }
        const status = optionId.startsWith("allow") ? "completed" : "rejected";
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_1",
              title: "shell",
              status,
              content: { type: "text", text: "decision:" + optionId },
            },
          },
        });
        out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      out({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_1", title: "shell", kind: "execute" },
          options: [
            { optionId: "allow_always", name: "Allow Always", kind: "allow_always" },
            { optionId: "allow_once", name: "Allow Once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject Once", kind: "reject_once" },
            { optionId: "reject_always", name: "Reject Always", kind: "reject_always" },
          ],
        },
      });
      return;
    }

    if (text === "delayed_live" || text === "other_live") {
      const delay = text === "other_live" ? 30 : promptDelayMs || 70;
      const chunkText = text === "other_live" ? "OTHER_LIVE" : "LIVE";
      const turn = { reqId: id, cancelled: false, waitingPermission: false, timer: null };
      turn.timer = setTimeout(() => {
        if (!turn.cancelled) {
          activeTurns.delete(sid);
          out({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunkText } },
            },
          });
          out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }
      }, delay);
      activeTurns.set(sid, turn);
      return;
    }

    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thought:" + text } },
      },
    });
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + text } },
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  out({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method " + method } });
});
`,
  );

  let fakeGooseBin;
  if (process.platform === "win32") {
    fakeGooseBin = path.join(tmpHome, "goose.cmd");
    fs.writeFileSync(
      fakeGooseBin,
      `@echo off\r\n"${process.execPath}" "${fakeGooseScript}" %*\r\n`,
    );
  } else {
    fakeGooseBin = path.join(tmpHome, "goose");
    fs.writeFileSync(
      fakeGooseBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeGooseScript}" "$@"\n`,
    );
    fs.chmodSync(fakeGooseBin, 0o755);
  }

  function startInteractiveAdapter(pluginDir, envOverrides) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    const child = spawn(process.execPath, manifest.runtime.args, {
      cwd: pluginDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const notifications = [];
    const incomingRequests = [];
    const notifWaiters = [];
    const reqWaiters = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          p.resolve(msg);
        }
        return;
      }
      if (msg.id !== undefined && msg.method) {
        incomingRequests.push(msg);
        while (reqWaiters.length > 0) {
          const w = reqWaiters.shift();
          w(msg);
        }
        return;
      }
      if (msg.method) {
        notifications.push(msg);
        for (let i = notifWaiters.length - 1; i >= 0; i -= 1) {
          if (notifWaiters[i].pred(msg)) {
            const w = notifWaiters.splice(i, 1)[0];
            w.resolve(msg);
          }
        }
      }
    });

    const rpcRaw = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timed out: ${method}`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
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

    const respond = (id, result) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    };

    const waitNotification = (pred) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for notification")), 4000);
        notifWaiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });

    const waitIncomingRequest = () =>
      new Promise((resolve, reject) => {
        if (incomingRequests.length > 0) {
          resolve(incomingRequests.shift());
          return;
        }
        const timer = setTimeout(() => reject(new Error("Timed out waiting for incoming request")), 4000);
        reqWaiters.push((m) => {
          clearTimeout(timer);
          incomingRequests.shift();
          resolve(m);
        });
      });

    const close = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };

    return { rpc, rpcRaw, notify, respond, notifications, waitNotification, waitIncomingRequest, close };
  }

  const gooseDir = path.join(rootDir, "plugins/goose");
  const gooseSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
  });

  try {
    // Initialize with "1.0"
    const initRes = await gooseSession.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(initRes.protocolVersion, "1.0");
    assert.equal(initRes.capabilities.approvals, true);

    // Valid CLI probe
    const probeRes = await gooseSession.rpc("agenthub/probe", {});
    assert.equal(probeRes.available, true);
    assert.equal(probeRes.binary_path, fakeGooseBin);
    assert.equal(probeRes.version, "goose 1.64.0-fake");

    // session/new asserts _meta.enabledExtensions === [] and mcpServers === []
    const newRes = await gooseSession.rpc("session/new", { cwd: tmpHome });
    assert.ok(newRes.sessionId.startsWith("goose_"), `Expected goose_ prefix, got ${newRes.sessionId}`);
    assert.deepEqual(newRes._meta?.receivedEnabledExtensions, []);
    assert.deepEqual(newRes._meta?.receivedMcpServers, []);
    const sid = newRes.sessionId;

    // Two-round streaming session/prompt
    gooseSession.notifications.length = 0;
    const round1 = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "round-1" }],
    });
    assert.equal(round1.stopReason, "end_turn");
    const round2 = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "round-2" }],
    });
    assert.equal(round2.stopReason, "end_turn");
    const streamedTexts = gooseSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((n) => ({ sid: n.params.sessionId, text: n.params.update.content.text }));
    assert.deepEqual(streamedTexts, [
      { sid, text: "echo:round-1" },
      { sid, text: "echo:round-2" },
    ]);

    // Bidirectional session/request_permission: allow_once
    gooseSession.notifications.length = 0;
    const allowPromptPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need_perm" }],
    });
    const permReqAllow = await gooseSession.waitIncomingRequest();
    assert.equal(permReqAllow.method, "session/request_permission");
    assert.equal(permReqAllow.params.sessionId, sid);
    assert.deepEqual(
      permReqAllow.params.options.map((o) => o.optionId),
      ["allow_always", "allow_once", "reject_once", "reject_always"],
    );
    gooseSession.respond(permReqAllow.id, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    const allowRes = await allowPromptPromise;
    assert.equal(allowRes.stopReason, "end_turn");
    assert.ok(
      gooseSession.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.status === "completed" &&
          n.params?.update?.content?.text === "decision:allow_once",
      ),
    );

    // Bidirectional session/request_permission: reject_once
    gooseSession.notifications.length = 0;
    const rejectPromptPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "need_perm" }],
    });
    const permReqReject = await gooseSession.waitIncomingRequest();
    assert.equal(permReqReject.method, "session/request_permission");
    gooseSession.respond(permReqReject.id, {
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    const rejectRes = await rejectPromptPromise;
    assert.equal(rejectRes.stopReason, "end_turn");
    assert.ok(
      gooseSession.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.update?.status === "rejected" &&
          n.params?.update?.content?.text === "decision:reject_once",
      ),
    );

    // session/cancel during streaming -> stopReason: "cancelled" + recovery turn
    const partialPromise = gooseSession.waitNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "partial stream...",
    );
    const streamCancelPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "stream_cancel" }],
    });
    await partialPromise;
    gooseSession.notify("session/cancel", { sessionId: sid });
    const streamCancelRes = await streamCancelPromise;
    assert.equal(streamCancelRes.stopReason, "cancelled");
    const afterStreamRecovery = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "recovered-after-stream" }],
    });
    assert.equal(afterStreamRecovery.stopReason, "end_turn");

    // session/cancel during pending permission -> cancels waiter, converges, recovery turn succeeds
    const permCancelPromise = gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "perm_cancel" }],
    });
    const permReqCancel = await gooseSession.waitIncomingRequest();
    assert.equal(permReqCancel.method, "session/request_permission");
    gooseSession.notify("session/cancel", { sessionId: sid });
    const permCancelRes = await permCancelPromise;
    assert.equal(permCancelRes.stopReason, "cancelled");
    const afterPermRecovery = await gooseSession.rpc("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "recovered-after-perm" }],
    });
    assert.equal(afterPermRecovery.stopReason, "end_turn");

    // session/load, session/set_mode, session/set_config_option
    const loadRes = await gooseSession.rpc("session/load", {
      sessionId: sid,
      cwd: tmpHome,
      mcpServers: [{ name: "should-be-stripped" }],
    });
    assert.equal(loadRes.sessionId, sid);
    assert.deepEqual(loadRes._meta?.receivedMcpServers, []);
    const modeRes = await gooseSession.rpc("session/set_mode", { sessionId: sid, modeId: "approve" });
    assert.equal(modeRes.modeId, "approve");
    const cfgRes = await gooseSession.rpc("session/set_config_option", {
      sessionId: sid,
      configId: "model",
      value: "gpt-4.1",
    });
    assert.equal(cfgRes.value, "gpt-4.1");

    // agenthub/discover, agenthub/models, agenthub/history
    const discRes = await gooseSession.rpc("agenthub/discover", {});
    assert.ok(discRes.sessions.some((s) => s.id === sid));
    const modelsRes = await gooseSession.rpc("agenthub/models", {});
    assert.ok(modelsRes.models.some((m) => m.id === "claude-sonnet-4"));
    assert.ok(modelsRes.models.some((m) => m.id === "gpt-4.1"));
    gooseSession.notifications.length = 0;
    const histRes = await gooseSession.rpc("agenthub/history", { sessionId: sid, cwd: tmpHome });
    assert.equal(histRes.items.length, 3);
    assert.equal(histRes.items[0].type, "userMessage");
    assert.equal(histRes.items[0].text, "history user prompt");
    assert.equal(histRes.items[1].type, "thinking");
    assert.equal(histRes.items[2].type, "agentMessage");
    assert.equal(gooseSession.notifications.length, 0, "agenthub/history must not leak session/update");

    // Unexpected child exit clears busy state and allows clean respawn
    const crashResp = await gooseSession.rpcRaw("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "crash" }],
    });
    assert.equal(crashResp.error?.code, -32000);
    const respawnNew = await gooseSession.rpc("session/new", { cwd: tmpHome });
    assert.ok(respawnNew.sessionId.startsWith("goose_"));
    const respawnPrompt = await gooseSession.rpc("session/prompt", {
      sessionId: respawnNew.sessionId,
      prompt: [{ type: "text", text: "after-crash" }],
    });
    assert.equal(respawnPrompt.stopReason, "end_turn");
  } finally {
    gooseSession.close();
  }

  // 5c. Explicit opt-in via GOOSE_ACP_ENABLED_EXTENSIONS
  const [, optInNew] = await callAdapter(
    gooseDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      GOOSE_BINARY: fakeGooseBin,
      GOOSE_ACP_ENABLED_EXTENSIONS: "developer, memory",
    },
    [
      ["initialize", { protocolVersion: 1 }],
      ["session/new", { cwd: tmpHome }],
    ],
  );
  assert.deepEqual(optInNew._meta?.receivedEnabledExtensions, ["developer", "memory"]);

  // 5d. Concurrent agenthub/history on same session (delayed session/load replay must not lose items or leak session/update)
  const loadLogFile = path.join(tmpHome, "goose-load.log");
  const histConcurrencySession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
    FAKE_GOOSE_LOAD_DELAY_MS: "60",
    FAKE_GOOSE_LOAD_LOG: loadLogFile,
  });
  try {
    await histConcurrencySession.rpc("initialize", { protocolVersion: 1 });
    histConcurrencySession.notifications.length = 0;

    const [h1, h2] = await Promise.all([
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: tmpHome }),
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: tmpHome }),
    ]);
    assert.equal(h1.items.length, 3, "First concurrent history call must receive all items");
    assert.equal(h2.items.length, 3, "Second concurrent history call must receive all items");
    assert.equal(
      histConcurrencySession.notifications.length,
      0,
      "Concurrent agenthub/history with same params must not leak session/update",
    );
    const sameParamLoads = fs.readFileSync(loadLogFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(sameParamLoads.length, 1, "Identical concurrent agenthub/history calls should coalesce");

    const altCwd = path.join(tmpHome, "alt-cwd");
    const [h3, h4] = await Promise.all([
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: tmpHome }),
      histConcurrencySession.rpc("agenthub/history", { sessionId: "goose_hist_conc", cwd: altCwd }),
    ]);
    assert.equal(h3.items.length, 3, "Serialized history call 1 must receive all items");
    assert.equal(h4.items.length, 3, "Serialized history call 2 must receive all items");
    assert.equal(
      histConcurrencySession.notifications.length,
      0,
      "Serialized agenthub/history with different cwd must not leak session/update",
    );
    const allLoads = fs.readFileSync(loadLogFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(allLoads.length, 3, "Different-cwd concurrent history calls should serialize into separate loads");
  } finally {
    histConcurrencySession.close();
  }

  // 5e. Cold-start concurrent session/prompt on same session (delayed initialize must still enforce mutex & preserve cancel target)
  const promptLogFile = path.join(tmpHome, "goose-prompt.log");
  const coldPromptSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
    FAKE_GOOSE_INIT_DELAY_MS: "100",
    FAKE_GOOSE_PROMPT_LOG: promptLogFile,
  });
  try {
    await coldPromptSession.rpc("initialize", { protocolVersion: 1 });
    const coldSid = "goose_cold_s1";
    const coldPartialPromise = coldPromptSession.waitNotification(
      (n) => n.method === "session/update" && n.params?.update?.content?.text === "partial stream...",
    );
    const firstColdPrompt = coldPromptSession.rpc("session/prompt", {
      sessionId: coldSid,
      prompt: [{ type: "text", text: "stream_cancel" }],
    });
    const secondColdPrompt = coldPromptSession.rpcRaw("session/prompt", {
      sessionId: coldSid,
      prompt: [{ type: "text", text: "concurrent-second" }],
    });

    const secondResp = await secondColdPrompt;
    assert.equal(secondResp.error?.code, -32000, "Second concurrent prompt during cold start must fail as busy");
    assert.match(secondResp.error?.message || "", /active prompt/i);

    await coldPartialPromise;
    const promptEntriesBeforeCancel = fs
      .readFileSync(promptLogFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(
      promptEntriesBeforeCancel,
      ["cold_s1|stream_cancel"],
      "Child must execute session/prompt only once during cold-start concurrency",
    );

    coldPromptSession.notify("session/cancel", { sessionId: coldSid });
    const firstColdRes = await firstColdPrompt;
    assert.equal(firstColdRes.stopReason, "cancelled", "Cancel must still target the active running prompt");

    const coldRecoveryRes = await coldPromptSession.rpc("session/prompt", {
      sessionId: coldSid,
      prompt: [{ type: "text", text: "after-cold-cancel" }],
    });
    assert.equal(coldRecoveryRes.stopReason, "end_turn");
  } finally {
    coldPromptSession.close();
  }

  // 5f. Same-session concurrency between session/prompt and agenthub/history (both orders),
  // plus cross-session concurrency and non-blocking cancel/approval
  const mutexSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    GOOSE_BINARY: fakeGooseBin,
    FAKE_GOOSE_PROMPT_DELAY_MS: "70",
    FAKE_GOOSE_LOAD_DELAY_MS: "180",
    FAKE_GOOSE_LOAD_TEXT: "PAST",
  });
  try {
    await mutexSession.rpc("initialize", { protocolVersion: 1 });
    const sA = (await mutexSession.rpc("session/new", { cwd: tmpHome })).sessionId;
    const sB = (await mutexSession.rpc("session/new", { cwd: tmpHome })).sessionId;

    // Order 1: session/prompt first, then agenthub/history on same session sA; sB runs concurrently
    mutexSession.notifications.length = 0;
    const [prompt1Res, hist1Res, other1Res] = await Promise.all([
      mutexSession.rpc("session/prompt", { sessionId: sA, prompt: [{ type: "text", text: "delayed_live" }] }),
      mutexSession.rpc("agenthub/history", { sessionId: sA, cwd: tmpHome }),
      mutexSession.rpc("session/prompt", { sessionId: sB, prompt: [{ type: "text", text: "other_live" }] }),
    ]);
    assert.equal(prompt1Res.stopReason, "end_turn");
    assert.equal(other1Res.stopReason, "end_turn");
    const liveUpdates1 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sA)
      .map((n) => n.params?.update?.content?.text);
    const otherUpdates1 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sB)
      .map((n) => n.params?.update?.content?.text);
    assert.deepEqual(liveUpdates1, ["LIVE"], "Order 1 (prompt->history): host must receive LIVE exactly once");
    assert.deepEqual(otherUpdates1, ["OTHER_LIVE"], "Order 1: other session must stream concurrently");
    assert.deepEqual(
      hist1Res.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
      "Order 1 (prompt->history): history must contain only PAST",
    );

    // Order 2: agenthub/history first, then session/prompt on same session sA; sB runs concurrently
    mutexSession.notifications.length = 0;
    const completionOrder = [];
    const hist2Promise = mutexSession
      .rpc("agenthub/history", { sessionId: sA, cwd: tmpHome })
      .then((res) => {
        completionOrder.push("sA_history");
        return res;
      });
    const prompt2Promise = mutexSession
      .rpc("session/prompt", { sessionId: sA, prompt: [{ type: "text", text: "delayed_live" }] })
      .then((res) => {
        completionOrder.push("sA_prompt");
        return res;
      });
    const other2Promise = mutexSession
      .rpc("session/prompt", { sessionId: sB, prompt: [{ type: "text", text: "other_live" }] })
      .then((res) => {
        completionOrder.push("sB_prompt");
        return res;
      });
    const [hist2Res, prompt2Res, other2Res] = await Promise.all([
      hist2Promise,
      prompt2Promise,
      other2Promise,
    ]);
    assert.equal(prompt2Res.stopReason, "end_turn");
    assert.equal(other2Res.stopReason, "end_turn");
    assert.equal(
      completionOrder[0],
      "sB_prompt",
      "Order 2: other session sB (30ms) must not be blocked by sA history (180ms)",
    );
    const liveUpdates2 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sA)
      .map((n) => n.params?.update?.content?.text);
    const otherUpdates2 = mutexSession.notifications
      .filter((n) => n.method === "session/update" && n.params?.sessionId === sB)
      .map((n) => n.params?.update?.content?.text);
    assert.deepEqual(liveUpdates2, ["LIVE"], "Order 2 (history->prompt): host must receive LIVE exactly once");
    assert.deepEqual(otherUpdates2, ["OTHER_LIVE"], "Order 2: other session must stream concurrently");
    assert.deepEqual(
      hist2Res.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
      "Order 2 (history->prompt): history must contain only PAST",
    );

    // Non-blocking cancel while prompt is queued behind history
    mutexSession.notifications.length = 0;
    const cancelOrder = [];
    const hist3Promise = mutexSession
      .rpc("agenthub/history", { sessionId: sA, cwd: tmpHome })
      .then((res) => {
        cancelOrder.push("history");
        return res;
      });
    const queuedPromptPromise = mutexSession
      .rpc("session/prompt", { sessionId: sA, prompt: [{ type: "text", text: "delayed_live" }] })
      .then((res) => {
        cancelOrder.push("prompt_cancelled");
        return res;
      });
    mutexSession.notify("session/cancel", { sessionId: sA });
    const [hist3Res, queuedPromptRes] = await Promise.all([hist3Promise, queuedPromptPromise]);
    assert.equal(queuedPromptRes.stopReason, "cancelled");
    assert.equal(
      cancelOrder[0],
      "prompt_cancelled",
      "Cancelling a queued prompt must settle immediately without waiting for history",
    );
    assert.deepEqual(
      hist3Res.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
    );
    assert.equal(
      mutexSession.notifications.length,
      0,
      "Cancelled queued prompt must not emit live updates or leak history replay",
    );

    // Non-blocking approval when agenthub/history arrives while prompt awaits permission
    mutexSession.notifications.length = 0;
    const permPromptPromise = mutexSession.rpc("session/prompt", {
      sessionId: sA,
      prompt: [{ type: "text", text: "need_perm" }],
    });
    const permReq = await mutexSession.waitIncomingRequest();
    assert.equal(permReq.method, "session/request_permission");
    const histDuringPermPromise = mutexSession.rpc("agenthub/history", { sessionId: sA, cwd: tmpHome });
    mutexSession.respond(permReq.id, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    const [permPromptRes, histDuringPermRes] = await Promise.all([
      permPromptPromise,
      histDuringPermPromise,
    ]);
    assert.equal(permPromptRes.stopReason, "end_turn");
    assert.ok(
      mutexSession.notifications.some(
        (n) =>
          n.method === "session/update" &&
          n.params?.sessionId === sA &&
          n.params?.update?.content?.text === "decision:allow_once",
      ),
      "Approval decision update must reach host even when history was requested concurrently",
    );
    assert.deepEqual(
      histDuringPermRes.items.map((it) => ({ type: it.type, text: it.text })),
      [{ type: "userMessage", text: "PAST" }],
      "History queued behind approval prompt must contain only PAST",
    );
  } finally {
    mutexSession.close();
  }

  console.log("PASS: goose native ACP fake-CLI end-to-end test");

  // 5g. Hardening: invalid overrides, probe diagnostics, sanitized child exits, and bounded timeouts
  const gooseDiagDir = path.join(tmpHome, "goose-diag-fixtures");
  fs.mkdirSync(gooseDiagDir, { recursive: true });

  const makeFakeGooseBin = (name, scriptSource) => {
    const scriptPath = path.join(gooseDiagDir, `${name}.mjs`);
    fs.writeFileSync(scriptPath, scriptSource);
    if (process.platform === "win32") {
      const cmdPath = path.join(gooseDiagDir, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
      return cmdPath;
    }
    const binPath = path.join(gooseDiagDir, name);
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    fs.chmodSync(binPath, 0o755);
    return binPath;
  };

  // Directory GOOSE_BINARY override probe
  const [gDirProbe] = await callAdapter(
    gooseDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: gooseDiagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(gDirProbe.available, false);
  assert.equal(gDirProbe.binary_path, null);
  assert.equal(gDirProbe.version, null);
  assert.ok(gDirProbe.error.includes("GOOSE_BINARY"));
  assert.ok(gDirProbe.error.includes(gooseDiagDir));

  const gooseEmailCanary = "synthetic.goose+diag@example.invalid";
  const gooseNoteCanary = "GOOSE_PRIVATE_CANARY_8a7b6c";

  // Exit-2 failing probe & child exit fixture (must not leak raw stderr canaries)
  const exit2GooseBin = makeFakeGooseBin(
    "goose-exit2",
    `process.stderr.write("Unexpected internal failure\\nAccount: ${gooseEmailCanary}\\nNote: ${gooseNoteCanary}\\n");\nprocess.exit(2);\n`,
  );
  const [gExit2Probe] = await callAdapter(
    gooseDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: exit2GooseBin },
    [["agenthub/probe", {}]],
  );
  assert.equal(gExit2Probe.available, false);
  assert.equal(gExit2Probe.binary_path, exit2GooseBin);
  assert.equal(gExit2Probe.version, null);
  assert.ok(gExit2Probe.error.includes("code 2"));
  assert.ok(gExit2Probe.error.includes("process exit error"));
  const gExit2ProbeSerialized = JSON.stringify(gExit2Probe);
  assert.ok(!gExit2ProbeSerialized.includes(gooseEmailCanary));
  assert.ok(!gExit2ProbeSerialized.includes(gooseNoteCanary));

  // Probe timeout fixture
  const hangGooseBin = makeFakeGooseBin("goose-hang", `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`);
  const [gTimeoutProbe] = await callAdapter(
    gooseDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      GOOSE_BINARY: hangGooseBin,
      GOOSE_PROBE_TIMEOUT_MS: "150",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(gTimeoutProbe.available, false);
  assert.equal(gTimeoutProbe.binary_path, hangGooseBin);
  assert.equal(gTimeoutProbe.version, null);
  assert.match(gTimeoutProbe.error || "", /timed out/i);
  assert.match(gTimeoutProbe.error || "", /probe timeout/i);

  // POSIX-only non-executable (0644 EACCES) and SIGTERM probe tests
  if (process.platform !== "win32") {
    const nonExecGoose = path.join(gooseDiagDir, "goose-non-exec");
    fs.writeFileSync(nonExecGoose, "#!/bin/sh\necho goose 1.64.0\n");
    fs.chmodSync(nonExecGoose, 0o644);

    const [gNonExecProbe] = await callAdapter(
      gooseDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: nonExecGoose },
      [["agenthub/probe", {}]],
    );
    assert.equal(gNonExecProbe.available, false);
    assert.equal(gNonExecProbe.binary_path, nonExecGoose);
    assert.equal(gNonExecProbe.version, null);
    assert.match(gNonExecProbe.error || "", /EACCES|permission/i);
    assert.ok(gNonExecProbe.error.includes("GOOSE_BINARY"));

    const [gEaccesSpawn, gAliveAfterEacces] = await callAdapterRaw(
      gooseDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: nonExecGoose },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: 1 }],
      ],
    );
    assert.equal(gEaccesSpawn.error?.code, -32000);
    assert.match(gEaccesSpawn.error?.message || "", /EACCES|permission denied/i);
    assert.ok(gEaccesSpawn.error?.message?.includes(nonExecGoose));
    assert.equal(gAliveAfterEacces.result?.protocolVersion, 1);

    const sigtermGooseBin = makeFakeGooseBin(
      "goose-sigterm",
      `process.stderr.write("Account: ${gooseEmailCanary}\\nNote: ${gooseNoteCanary}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
    );
    const [gSigtermProbe] = await callAdapter(
      gooseDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: sigtermGooseBin },
      [["agenthub/probe", {}]],
    );
    assert.equal(gSigtermProbe.available, false);
    assert.equal(gSigtermProbe.binary_path, sigtermGooseBin);
    assert.equal(gSigtermProbe.version, null);
    assert.ok(gSigtermProbe.error.includes("SIGTERM"));
    assert.ok(gSigtermProbe.error.includes("signal termination"));
    const gSigtermSerialized = JSON.stringify(gSigtermProbe);
    assert.ok(!gSigtermSerialized.includes(gooseEmailCanary));
    assert.ok(!gSigtermSerialized.includes(gooseNoteCanary));
  }

  // Sanitized child exit classification: auth error vs generic process exit error (no stderr leaks)
  const authFailGooseBin = makeFakeGooseBin(
    "goose-auth-fail",
    `process.stderr.write("Authentication required: please login\\nAccount: ${gooseEmailCanary}\\nNote: ${gooseNoteCanary}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
  );
  const [gAuthExitResp] = await callAdapterRaw(
    gooseDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: authFailGooseBin },
    [["session/new", { cwd: tmpHome }]],
  );
  assert.equal(gAuthExitResp.error?.code, -32000);
  assert.ok(gAuthExitResp.error?.message?.includes("code 1"));
  assert.ok(gAuthExitResp.error?.message?.includes("authentication error"));
  const gAuthExitSerialized = JSON.stringify(gAuthExitResp);
  assert.ok(!gAuthExitSerialized.includes(gooseEmailCanary));
  assert.ok(!gAuthExitSerialized.includes(gooseNoteCanary));

  const [gGenericExitResp] = await callAdapterRaw(
    gooseDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, PATH: "", GOOSE_BINARY: exit2GooseBin },
    [["session/new", { cwd: tmpHome }]],
  );
  assert.equal(gGenericExitResp.error?.code, -32000);
  assert.ok(gGenericExitResp.error?.message?.includes("code 2"));
  assert.ok(gGenericExitResp.error?.message?.includes("process exit error"));
  const gGenericExitSerialized = JSON.stringify(gGenericExitResp);
  assert.ok(!gGenericExitSerialized.includes(gooseEmailCanary));
  assert.ok(!gGenericExitSerialized.includes(gooseNoteCanary));
  assert.notEqual(gAuthExitResp.error?.message, gGenericExitResp.error?.message);

  // Control RPC timeout (GOOSE_ACP_REQUEST_TIMEOUT_MS) on hung initialize + clean respawn recovery
  const initHungMarker = path.join(gooseDiagDir, "goose-init-hung.marker");
  const flakyInitGooseBin = makeFakeGooseBin(
    "goose-flaky-init",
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
      fs.writeFileSync(marker, "hung\\n");
      setInterval(() => {}, 60_000);
      return;
    }
    out({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "goose", version: "1.64.0-fake" } },
    });
    return;
  }
  if (msg.method === "session/new") {
    out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered_after_init_timeout" } });
  }
});
`,
  );
  const reqTimeoutSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    GOOSE_BINARY: flakyInitGooseBin,
    GOOSE_ACP_REQUEST_TIMEOUT_MS: "750",
  });
  try {
    await reqTimeoutSession.rpc("initialize", { protocolVersion: 1 });
    const timedOutNew = await reqTimeoutSession.rpcRaw("session/new", { cwd: tmpHome });
    assert.equal(timedOutNew.error?.code, -32000);
    assert.match(timedOutNew.error?.message || "", /timed out/i);
    assert.match(timedOutNew.error?.message || "", /initialize/i);

    const recoveredNew = await reqTimeoutSession.rpc("session/new", { cwd: tmpHome });
    assert.equal(recoveredNew.sessionId, "goose_recovered_after_init_timeout");
  } finally {
    reqTimeoutSession.close();
  }

  // Prompt timeout (GOOSE_ACP_PROMPT_TIMEOUT_MS) while awaiting permission + clean same-session recovery
  const promptTimeoutSession = startInteractiveAdapter(gooseDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    PATH: "",
    GOOSE_BINARY: fakeGooseBin,
    GOOSE_ACP_PROMPT_TIMEOUT_MS: "180",
  });
  try {
    await promptTimeoutSession.rpc("initialize", { protocolVersion: 1 });
    const ptNew = await promptTimeoutSession.rpc("session/new", { cwd: tmpHome });
    const ptSid = ptNew.sessionId;
    const hangingPromptPromise = promptTimeoutSession.rpcRaw("session/prompt", {
      sessionId: ptSid,
      prompt: [{ type: "text", text: "need_perm" }],
    });
    const pendingPerm = await promptTimeoutSession.waitIncomingRequest();
    assert.equal(pendingPerm.method, "session/request_permission");
    const timedOutPrompt = await hangingPromptPromise;
    assert.equal(timedOutPrompt.error?.code, -32000);
    assert.match(timedOutPrompt.error?.message || "", /timed out/i);
    assert.match(timedOutPrompt.error?.message || "", /session\/prompt/i);

    const recoveryAfterPromptTimeout = await promptTimeoutSession.rpc("session/prompt", {
      sessionId: ptSid,
      prompt: [{ type: "text", text: "recovered-after-prompt-timeout" }],
    });
    assert.equal(recoveryAfterPromptTimeout.stopReason, "end_turn");
  } finally {
    promptTimeoutSession.close();
  }

  console.log("PASS: goose probe, exit classification, and timeout hardening tests");

  }
}
