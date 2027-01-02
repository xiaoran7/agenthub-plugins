import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startAdapterSession } from "./adapter-rpc-client.mjs";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 3b. OpenCode native ACP fake-CLI fixture tests
  {
  const ocEntry = registry.plugins.find((p) => p.id === "opencode");
  assert.ok(ocEntry, "opencode plugin must be present in registry.json");
  assert.equal(ocEntry.session_prefix, "opencode_");
  assert.deepEqual(ocEntry.aliases, ["opencode_cli"]);
  assert.deepEqual(ocEntry.capabilities, {
    discover: true,
    launch: true,
    resume: true,
    models: true,
    history: true,
    approvals: true,
  });
  const ocIconSvg = fs.readFileSync(path.join(rootDir, "plugins/opencode/icon.svg"), "utf8");
  assert.doesNotMatch(ocIconSvg, /<script|javascript:|xlink:href|href\s*=\s*["']https?:|on\w+\s*=/i);

  // 4-axis opencode vs zcode non-conflict assertions
  const zcodeEntry = registry.plugins.find((p) => p.id === "zcode");
  assert.ok(zcodeEntry, "zcode plugin must be present in registry.json");
  const ocManifestObj = JSON.parse(fs.readFileSync(path.join(rootDir, "plugins/opencode/plugin.json"), "utf8"));
  const zcodeManifestObj = JSON.parse(fs.readFileSync(path.join(rootDir, "plugins/zcode/plugin.json"), "utf8"));

  // Axis 1: id & aliases disjoint
  const ocNames = new Set([ocManifestObj.id, ...(ocManifestObj.aliases || [])].map((v) => v.toLowerCase()));
  const zcodeNames = new Set([zcodeManifestObj.id, ...(zcodeManifestObj.aliases || [])].map((v) => v.toLowerCase()));
  for (const name of ocNames) {
    assert.ok(!zcodeNames.has(name), `opencode and zcode must not share id/alias '${name}'`);
  }
  assert.ok(!zcodeNames.has("opencode"), "zcode must not alias 'opencode'");

  // Axis 2: session_prefix / session_prefixes disjoint and neither claims raw 'ses_'
  const ocPrefixes = new Set(
    [ocManifestObj.session_prefix, ...(ocManifestObj.session_prefixes || [])].filter(Boolean),
  );
  const zcodePrefixes = new Set(
    [zcodeManifestObj.session_prefix, ...(zcodeManifestObj.session_prefixes || [])].filter(Boolean),
  );
  for (const prefix of ocPrefixes) {
    assert.ok(!zcodePrefixes.has(prefix), `opencode and zcode must not share session prefix '${prefix}'`);
    assert.notEqual(prefix, "ses_", "opencode must not claim raw 'ses_' prefix");
  }
  for (const prefix of zcodePrefixes) {
    assert.notEqual(prefix, "ses_", "zcode must not claim raw 'ses_' prefix");
  }

  // Axis 3: binary_hints disjoint
  const ocHints = new Set((ocManifestObj.runtime?.binary_hints || []).map((v) => v.toLowerCase()));
  const zcodeHints = new Set((zcodeManifestObj.runtime?.binary_hints || []).map((v) => v.toLowerCase()));
  assert.ok(ocHints.size > 0 && zcodeHints.size > 0);
  for (const hint of ocHints) {
    assert.ok(!zcodeHints.has(hint), `opencode and zcode must not share binary_hint '${hint}'`);
  }

  // Axis 4: discovery paths disjoint
  const ocAdapterSrc = fs.readFileSync(path.join(rootDir, "plugins/opencode/adapter.mjs"), "utf8");
  const zcodeAdapterSrc = fs.readFileSync(path.join(rootDir, "plugins/zcode/adapter.mjs"), "utf8");
  assert.doesNotMatch(ocAdapterSrc, /\.zcode|ZCODE_|zcode\.cjs/i, "opencode adapter must not probe zcode paths");
  assert.doesNotMatch(zcodeAdapterSrc, /\.opencode|OPENCODE_/i, "zcode adapter must not probe opencode paths");

  const fakeOcDir = path.join(tmpHome, "fake-opencode");
  fs.mkdirSync(fakeOcDir, { recursive: true });
  const fakeOcScript = path.join(fakeOcDir, "fake-opencode.mjs");
  const fakeCancelLog = path.join(fakeOcDir, "cancel.log");
  fs.writeFileSync(
    fakeOcScript,
    `import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("opencode 2.6.7\\n");
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("unexpected args: " + args.join(" ") + "\\n");
  process.exit(2);
}

const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const pendingPerms = new Map();
let nextPermId = 100;
let nextSessionNum = 1;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingPerms.get(String(msg.id));
    if (waiter) {
      pendingPerms.delete(String(msg.id));
      waiter(msg);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method && process.env.FAKE_OPENCODE_METHOD_LOG) {
    fs.appendFileSync(process.env.FAKE_OPENCODE_METHOD_LOG, String(method) + "\\n");
  }
  if (method === "initialize") {
    if (typeof params.protocolVersion !== "number" || !Number.isInteger(params.protocolVersion) || params.protocolVersion !== 1) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "protocolVersion must be integer 1" } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "opencode", version: "2.6.7" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === "session/new") {
    if (!params.cwd || !path.isAbsolute(String(params.cwd))) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "cwd must be absolute" } });
      return;
    }
    if (!Array.isArray(params.mcpServers)) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "mcpServers must be an array" } });
      return;
    }
    const configOptions =
      process.env.FAKE_OPENCODE_NO_MODELS === "1"
        ? []
        : [
            {
              configId: "model",
              name: "Model",
              currentValue: "anthropic/claude-sonnet-4-5",
              options: [
                { value: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
                { value: "openai/gpt-5", name: "GPT-5" },
              ],
            },
            {
              configId: "mode",
              name: "Mode",
              currentValue: "code",
              options: [{ value: "code", name: "Code" }],
            },
          ];
    const newSid = "ses_new_" + nextSessionNum++;
    write({ jsonrpc: "2.0", id, result: { sessionId: newSid, configOptions } });
    return;
  }

  if (method === "session/list") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: [
          {
            sessionId: "ses_existing_1",
            cwd: "/tmp/ocproj",
            title: "Refactor ACP",
            model: "anthropic/claude-sonnet-4-5",
            updatedAt: "2026-12-22T12:00:00Z",
          },
        ],
      },
    });
    return;
  }

  if (method === "session/load") {
    if (!params.cwd || !path.isAbsolute(String(params.cwd)) || !Array.isArray(params.mcpServers)) {
      write({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid load params" } });
      return;
    }
    const sid = String(params.sessionId || "");
    if (sid.startsWith("ses_new_")) {
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "PAST" } },
          },
        });
        write({ jsonrpc: "2.0", id, result: { sessionId: sid } });
      }, 180);
      return;
    }
    setTimeout(() => {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "inspect opencode acp" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking files" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "git status", status: "running" },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed", content: { type: "text", text: "clean" } },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All good." } },
        },
      });
      write({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    }, 15);
    return;
  }

  if (method === "session/resume") {
    const sid = String(params.sessionId || "");
    write({ jsonrpc: "2.0", id, result: { sessionId: sid, resumed: true } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = Array.isArray(params.prompt) ? params.prompt.map((p) => p?.text || "").join("") : "";
    if (text.startsWith("approve:")) {
      const reqId = nextPermId++;
      pendingPerms.set(String(reqId), (resp) => {
        const optionId = resp?.result?.outcome?.optionId || "cancelled";
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + optionId } },
          },
        });
        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOption: optionId } });
      });
      write({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_perm", title: "run shell" },
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    if (text === "hang") {
      return;
    }
    if (text.startsWith("echo:")) {
      const payload = text.slice("echo:".length);
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } },
        },
      });
      write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.startsWith("delayed:")) {
      const payload = text.slice("delayed:".length);
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } },
          },
        });
        write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 70);
      return;
    }
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello from opencode" } },
      },
    });
    write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (method === "session/cancel") {
    if (process.env.FAKE_OPENCODE_CANCEL_LOG) {
      fs.appendFileSync(process.env.FAKE_OPENCODE_CANCEL_LOG, String(params.sessionId || "") + "\\n");
    }
    return;
  }

  if (id !== undefined) {
    write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  }
});
`,
  );

  let fakeOcBin;
  if (process.platform === "win32") {
    fakeOcBin = path.join(fakeOcDir, "opencode.cmd");
    fs.writeFileSync(fakeOcBin, `@echo off\r\n"${process.execPath}" "%dp0%\\fake-opencode.mjs" %*\r\n`);
  } else {
    fakeOcBin = path.join(fakeOcDir, "opencode");
    fs.writeFileSync(fakeOcBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeOcScript}" "$@"\n`);
    fs.chmodSync(fakeOcBin, 0o755);
  }

  // 3b-i. Missing binary probe & graceful empty metadata fallbacks
  const [ocMissInit, ocMissProbe, ocMissDisc, ocMissModels, ocMissHist] = await callAdapter(
    path.join(rootDir, "plugins/opencode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: path.join(tmpHome, "does-not-exist-opencode") },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/models", {}],
      ["agenthub/history", { sessionId: "opencode_ses_existing_1" }],
    ],
  );
  assert.equal(ocMissInit.protocolVersion, "1.0");
  assert.equal(ocMissInit.capabilities.approvals, true);
  assert.equal(ocMissProbe.available, false);
  assert.equal(ocMissProbe.binary_path, null);
  assert.ok(typeof ocMissProbe.error === "string" && ocMissProbe.error.length > 0);
  assert.deepEqual(ocMissDisc.sessions, []);
  assert.deepEqual(ocMissModels.models, []);
  assert.deepEqual(ocMissHist.items, []);

  // 3b-ii. Interactive fake-CLI ACP lifecycle (probe, launch/stream, permissions, cancel, load/resume, discover/history/models)
  const ocUpdates = [];
  const ocPermRequests = [];
  let nextPermDecision = "once";
  const ocSession = startAdapterSession(
    path.join(rootDir, "plugins/opencode"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCODE_BINARY: fakeOcBin,
      FAKE_OPENCODE_CANCEL_LOG: fakeCancelLog,
    },
    {
      onNotification: (msg) => {
        if (msg.method === "session/update") {
          ocUpdates.push(msg.params);
        }
      },
      onRequest: (msg) => {
        if (msg.method === "session/request_permission") {
          ocPermRequests.push(msg.params);
          ocSession.respond(msg.id, { outcome: { outcome: "selected", optionId: nextPermDecision } });
        }
      },
    },
  );
  try {
    const ocRpc = (method, params = {}) => ocSession.rpc(method, params);

    const ocInit = await ocRpc("initialize", { protocolVersion: "1.0" });
    assert.equal(ocInit.protocolVersion, "1.0");
    assert.deepEqual(ocInit.capabilities, ocEntry.capabilities);

    const ocProbe = await ocRpc("agenthub/probe", {});
    assert.equal(ocProbe.available, true);
    assert.equal(ocProbe.binary_path, fakeOcBin);
    assert.equal(ocProbe.version, "opencode 2.6.7");
    assert.equal(ocProbe.error, null);

    // Launch with relative cwd and omitted mcpServers -> adapter normalizes to absolute cwd and []
    const ocNew = await ocRpc("session/new", { cwd: "." });
    assert.equal(ocNew.sessionId, "opencode_ses_new_1");

    // Streaming prompt with opencode_ prefix rewriting
    const ocPrompt = await ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_1",
      prompt: [{ type: "text", text: "say hello" }],
    });
    assert.equal(ocPrompt.stopReason, "end_turn");
    assert.ok(
      ocUpdates.some(
        (u) => u.sessionId === "opencode_ses_new_1" && u.update?.content?.text === "hello from opencode",
      ),
      "expected prefixed streaming session/update",
    );

    // Explicit two-turn session/prompt on the same session
    const updatesBeforeTwoTurn = ocUpdates.length;
    const ocTurn1 = await ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_1",
      prompt: [{ type: "text", text: "echo:turn-1-reply" }],
    });
    assert.equal(ocTurn1.stopReason, "end_turn");
    const ocTurn2 = await ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_1",
      prompt: [{ type: "text", text: "echo:turn-2-reply" }],
    });
    assert.equal(ocTurn2.stopReason, "end_turn");
    const twoTurnTexts = ocUpdates
      .slice(updatesBeforeTwoTurn)
      .filter((u) => u.sessionId === "opencode_ses_new_1")
      .map((u) => u.update?.content?.text);
    assert.deepEqual(
      twoTurnTexts,
      ["turn-1-reply", "turn-2-reply"],
      "explicit two-turn session/prompt on same session must stream both turns in order",
    );

    // Bidirectional permission round-trip for once, always, reject
    for (const decision of ["once", "always", "reject"]) {
      nextPermDecision = decision;
      const permRes = await ocRpc("session/prompt", {
        sessionId: "opencode_ses_new_1",
        prompt: [{ type: "text", text: `approve:${decision}` }],
      });
      assert.equal(permRes.permissionOption, decision);
    }
    assert.equal(ocPermRequests.length, 3);
    assert.ok(ocPermRequests.every((p) => p.sessionId === "opencode_ses_new_1"));

    // Cancel notification forwards native session ID
    ocSession.notify("session/cancel", { sessionId: "opencode_ses_new_1" });

    // Resume & load
    const ocResumed = await ocRpc("session/resume", { sessionId: "opencode_ses_existing_1", cwd: "." });
    assert.equal(ocResumed.sessionId, "opencode_ses_existing_1");
    assert.equal(ocResumed.resumed, true);
    const ocLoaded = await ocRpc("session/load", { sessionId: "opencode_ses_existing_1", cwd: "." });
    assert.equal(ocLoaded.sessionId, "opencode_ses_existing_1");

    // Verify cancel log received native ID
    const cancelLines = fs.readFileSync(fakeCancelLog, "utf8").trim().split(/\r?\n/);
    assert.ok(cancelLines.includes("ses_new_1"), "expected session/cancel with native sessionId");

    // Metadata RPCs: discover, history (buffered without leaking live updates), models
    const ocDisc = await ocRpc("agenthub/discover", {});
    assert.equal(ocDisc.sessions.length, 1);
    assert.equal(ocDisc.sessions[0].id, "opencode_ses_existing_1");
    assert.equal(ocDisc.sessions[0].cwd, "/tmp/ocproj");
    assert.equal(ocDisc.sessions[0].title, "Refactor ACP");

    const updatesBeforeHist = ocUpdates.length;
    const ocHist = await ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" });
    assert.equal(ocUpdates.length, updatesBeforeHist, "agenthub/history replay must not leak live session/update");
    assert.deepEqual(
      ocHist.items.map((i) => i.type),
      ["userMessage", "thinking", "commandExecution", "agentMessage"],
    );
    assert.equal(ocHist.items[0].text, "inspect opencode acp");
    assert.equal(ocHist.items[2].command, "git status");
    assert.equal(ocHist.items[2].output, "clean");
    assert.equal(ocHist.items[3].text, "All good.");

    // Concurrent same-session history reads must share in-flight load, return identical items, and leak no live updates
    const updatesBeforeConcurrentHist = ocUpdates.length;
    const [ocHistA, ocHistB] = await Promise.all([
      ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" }),
      ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" }),
    ]);
    assert.deepEqual(ocHistA.items, ocHist.items);
    assert.deepEqual(ocHistB.items, ocHist.items);
    assert.equal(
      ocUpdates.length,
      updatesBeforeConcurrentHist,
      "concurrent agenthub/history must not leak live session/update",
    );

    // Subsequent serial read after concurrent load completes must still work cleanly
    const ocHistAfter = await ocRpc("agenthub/history", { sessionId: "opencode_ses_existing_1" });
    assert.deepEqual(ocHistAfter.items, ocHist.items);
    assert.equal(
      ocUpdates.length,
      updatesBeforeConcurrentHist,
      "post-concurrent agenthub/history must not leak live session/update",
    );

    // Concurrent same-session session/prompt (70ms -> LIVE) and agenthub/history (180ms -> PAST):
    // Order 1: prompt sent first, then history
    const updatesBeforeOrder1 = ocUpdates.length;
    const [order1Prompt, order1Hist] = await Promise.all([
      ocRpc("session/prompt", {
        sessionId: "opencode_ses_new_1",
        prompt: [{ type: "text", text: "delayed:LIVE" }],
      }),
      ocRpc("agenthub/history", { sessionId: "opencode_ses_new_1" }),
    ]);
    assert.equal(order1Prompt.stopReason, "end_turn");
    const order1LiveUpdates = ocUpdates.slice(updatesBeforeOrder1);
    assert.deepEqual(
      order1LiveUpdates.map((u) => ({ sid: u.sessionId, text: u.update?.content?.text })),
      [{ sid: "opencode_ses_new_1", text: "LIVE" }],
      "order 1 (prompt then history): host must receive LIVE exactly once and no PAST",
    );
    assert.deepEqual(
      order1Hist.items.map((i) => ({ type: i.type, text: i.text })),
      [{ type: "userMessage", text: "PAST" }],
      "order 1 (prompt then history): history must contain only PAST and no LIVE",
    );

    // Order 2: history sent first, then prompt
    const updatesBeforeOrder2 = ocUpdates.length;
    const [order2Hist, order2Prompt] = await Promise.all([
      ocRpc("agenthub/history", { sessionId: "opencode_ses_new_1" }),
      ocRpc("session/prompt", {
        sessionId: "opencode_ses_new_1",
        prompt: [{ type: "text", text: "delayed:LIVE" }],
      }),
    ]);
    assert.equal(order2Prompt.stopReason, "end_turn");
    const order2LiveUpdates = ocUpdates.slice(updatesBeforeOrder2);
    assert.deepEqual(
      order2LiveUpdates.map((u) => ({ sid: u.sessionId, text: u.update?.content?.text })),
      [{ sid: "opencode_ses_new_1", text: "LIVE" }],
      "order 2 (history then prompt): host must receive LIVE exactly once and no PAST",
    );
    assert.deepEqual(
      order2Hist.items.map((i) => ({ type: i.type, text: i.text })),
      [{ type: "userMessage", text: "PAST" }],
      "order 2 (history then prompt): history must contain only PAST and no LIVE",
    );

    // Cross-session concurrency + non-blocking approval & cancel while history is in flight
    const ocNew2 = await ocRpc("session/new", { cwd: "." });
    assert.equal(ocNew2.sessionId, "opencode_ses_new_2");
    nextPermDecision = "once";
    const updatesBeforeCross = ocUpdates.length;
    const crossHistPromise = ocRpc("agenthub/history", { sessionId: "opencode_ses_new_1" });
    const crossOtherPromptPromise = ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_2",
      prompt: [{ type: "text", text: "delayed:OTHER_LIVE" }],
    });
    const crossPermPromise = ocRpc("session/prompt", {
      sessionId: "opencode_ses_new_1",
      prompt: [{ type: "text", text: "approve:once" }],
    });
    const crossPerm = await crossPermPromise;
    ocSession.notify("session/cancel", { sessionId: "opencode_ses_new_2" });
    const [crossHist, crossOtherPrompt] = await Promise.all([
      crossHistPromise,
      crossOtherPromptPromise,
    ]);
    assert.deepEqual(
      crossHist.items.map((i) => ({ type: i.type, text: i.text })),
      [{ type: "userMessage", text: "PAST" }],
      "cross-session: history must contain only PAST",
    );
    assert.equal(crossPerm.permissionOption, "once", "approval must not be blocked by in-flight history");
    assert.equal(crossOtherPrompt.stopReason, "end_turn");
    const crossLiveUpdates = ocUpdates.slice(updatesBeforeCross);
    assert.ok(
      crossLiveUpdates.some(
        (u) => u.sessionId === "opencode_ses_new_2" && u.update?.content?.text === "OTHER_LIVE",
      ),
      "cross-session: second session must stream concurrently",
    );
    assert.ok(
      !crossLiveUpdates.some((u) => u.update?.content?.text === "PAST"),
      "cross-session: history replay must not leak to host",
    );
    const cancelLinesAfterCross = fs.readFileSync(fakeCancelLog, "utf8").trim().split(/\r?\n/);
    assert.ok(
      cancelLinesAfterCross.includes("ses_new_2"),
      "session/cancel must forward without being blocked by history",
    );

    const ocModels = await ocRpc("agenthub/models", {});
    assert.deepEqual(
      ocModels.models.map((m) => m.id),
      ["anthropic/claude-sonnet-4-5", "openai/gpt-5"],
    );
  } finally {
    ocSession.close();
  }

  // 3b-iii. Immediate cancel written in the same chunk as session/prompt must not dispatch prompt to child
  const fakeMethodLog = path.join(tmpHome, "opencode-methods.log");
  const cancelUpdates = [];
  const ocCancelSession = startAdapterSession(
    path.join(rootDir, "plugins/opencode"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCODE_BINARY: fakeOcBin,
      FAKE_OPENCODE_METHOD_LOG: fakeMethodLog,
    },
    {
      onNotification: (msg) => {
        if (msg.method === "session/update") {
          cancelUpdates.push(msg.params);
        }
      },
    },
  );
  try {
    const cancelRpc = (method, params = {}) => ocCancelSession.rpc(method, params);

    await cancelRpc("initialize", { protocolVersion: "1.0" });
    const cancelNew = await cancelRpc("session/new", { cwd: "." });
    assert.equal(cancelNew.sessionId, "opencode_ses_new_1");

    const [cancelledPromptPromise] = ocCancelSession.writeBatch([
      {
        request: true,
        method: "session/prompt",
        params: {
          sessionId: cancelNew.sessionId,
          prompt: [{ type: "text", text: "should not execute" }],
        },
      },
      {
        method: "session/cancel",
        params: { sessionId: cancelNew.sessionId },
      },
    ]);

    const cancelledPromptRaw = await cancelledPromptPromise;
    if (cancelledPromptRaw.error) throw new Error(cancelledPromptRaw.error.message);
    const cancelledPromptRes = cancelledPromptRaw.result;
    assert.equal(
      cancelledPromptRes?.stopReason,
      "cancelled",
      "immediate session/cancel before prompt dispatch must resolve prompt with stopReason=cancelled",
    );
    const methodsBeforeNext = fs
      .readFileSync(fakeMethodLog, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.equal(
      methodsBeforeNext.filter((m) => m === "session/prompt").length,
      0,
      `child must receive 0 session/prompt calls when cancelled immediately, got: ${JSON.stringify(methodsBeforeNext)}`,
    );
    assert.equal(cancelUpdates.length, 0, "cancelled prompt must not emit live session/update");

    // Next turn on the same session must execute normally
    const nextTurnRes = await cancelRpc("session/prompt", {
      sessionId: cancelNew.sessionId,
      prompt: [{ type: "text", text: "say hello" }],
    });
    assert.equal(nextTurnRes.stopReason, "end_turn");
    assert.ok(
      cancelUpdates.some(
        (u) => u.sessionId === cancelNew.sessionId && u.update?.content?.text === "hello from opencode",
      ),
      "next turn after immediate cancel must stream normally",
    );
    const methodsAfterNext = fs
      .readFileSync(fakeMethodLog, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.equal(
      methodsAfterNext.filter((m) => m === "session/prompt").length,
      1,
      `child must receive exactly 1 session/prompt call after next turn, got: ${JSON.stringify(methodsAfterNext)}`,
    );
  } finally {
    ocCancelSession.close();
  }

  // 3b-iv. Graceful empty models fallback when configOptions omits model
  const [ocEmptyModels] = await callAdapter(
    path.join(rootDir, "plugins/opencode"),
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: fakeOcBin, FAKE_OPENCODE_NO_MODELS: "1" },
    [["agenthub/models", {}]],
  );
  assert.deepEqual(ocEmptyModels.models, []);

  // 3b-v. Hardened binary inspection, probe diagnostics, sanitized child exits, and bounded timeouts
  const ocDiagDir = path.join(tmpHome, "opencode-diag-fixtures");
  fs.mkdirSync(ocDiagDir, { recursive: true });
  const ocPluginDir = path.join(rootDir, "plugins/opencode");

  const makeRunnableFixture = (name, jsBody) => {
    const scriptPath = path.join(ocDiagDir, `${name}.mjs`);
    fs.writeFileSync(scriptPath, jsBody);
    if (process.platform === "win32") {
      const cmdPath = path.join(ocDiagDir, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "%dp0%\\${name}.mjs" %*\r\n`);
      return cmdPath;
    }
    const binPath = path.join(ocDiagDir, name);
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    fs.chmodSync(binPath, 0o755);
    return binPath;
  };

  // Invalid OPENCODE_BINARY overrides: missing path and directory path
  const missingOcPath = path.join(ocDiagDir, "missing-opencode-bin");
  const [ocProbeMissing] = await callAdapter(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: missingOcPath },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocProbeMissing.available, false);
  assert.equal(ocProbeMissing.binary_path, null);
  assert.equal(ocProbeMissing.version, null);
  assert.ok(ocProbeMissing.error.includes("OPENCODE_BINARY"));
  assert.ok(ocProbeMissing.error.includes(missingOcPath));

  const [ocProbeDir] = await callAdapter(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: ocDiagDir },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocProbeDir.available, false);
  assert.equal(ocProbeDir.binary_path, null);
  assert.equal(ocProbeDir.version, null);
  assert.ok(ocProbeDir.error.includes("OPENCODE_BINARY"));
  assert.ok(ocProbeDir.error.includes(ocDiagDir));

  // Synthetic stderr canary markers that must never leak into probe or JSON-RPC errors
  const syntheticEmailMarker = "synthetic.opencode+diag@example.invalid";
  const syntheticPrivateNoteMarker = "OPENCODE_PRIVATE_CANARY_4b2c1a";

  const authFailBin = makeRunnableFixture(
    "fail-auth",
    `process.stderr.write("Authentication required: please login\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n" + "x".repeat(6000));\nprocess.exit(1);\n`,
  );
  const genericFailBin = makeRunnableFixture(
    "fail-generic",
    `process.stderr.write("Unexpected internal failure\\nAccount: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.exit(2);\n`,
  );
  const hangBin = makeRunnableFixture("hang", `if (process.argv.includes("--version")) process.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`);

  // Probe exit-2 without stderr canary leaks
  const [ocProbeExit2] = await callAdapter(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: genericFailBin },
    [["agenthub/probe", {}]],
  );
  const exit2Serialized = JSON.stringify(ocProbeExit2);
  assert.equal(ocProbeExit2.available, false, "opencode exit-2 probe must be unavailable");
  assert.equal(ocProbeExit2.binary_path, genericFailBin);
  assert.equal(ocProbeExit2.version, null);
  assert.ok((ocProbeExit2.error || "").includes("code 2"));
  assert.ok((ocProbeExit2.error || "").includes("process exit error"));
  assert.ok(!exit2Serialized.includes(syntheticEmailMarker));
  assert.ok(!exit2Serialized.includes(syntheticPrivateNoteMarker));

  // Probe timeout via OPENCODE_PROBE_TIMEOUT_MS
  const [ocProbeTimeout] = await callAdapter(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: hangBin, OPENCODE_PROBE_TIMEOUT_MS: "150" },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocProbeTimeout.available, false, "opencode timeout probe must be unavailable");
  assert.equal(ocProbeTimeout.binary_path, hangBin);
  assert.equal(ocProbeTimeout.version, null);
  assert.match(ocProbeTimeout.error || "", /probe timeout|timed out/i);

  // POSIX-only probe and spawn fixtures: 0644 (EACCES) and SIGTERM
  if (process.platform !== "win32") {
    const nonExecOcFile = path.join(ocDiagDir, "non-exec-opencode");
    fs.writeFileSync(nonExecOcFile, "#!/bin/sh\necho opencode 2.6.7\n");
    fs.chmodSync(nonExecOcFile, 0o644);

    const [ocProbeEacces] = await callAdapter(
      ocPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: nonExecOcFile },
      [["agenthub/probe", {}]],
    );
    assert.equal(ocProbeEacces.available, false, "opencode 0644 probe must be unavailable");
    assert.equal(ocProbeEacces.binary_path, nonExecOcFile);
    assert.equal(ocProbeEacces.version, null);
    assert.match(ocProbeEacces.error || "", /permission error.*EACCES/i);

    // Spawn EACCES handling (adapter must stay responsive for subsequent requests)
    const [ocEacces, ocAlive] = await callAdapterRaw(
      ocPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: nonExecOcFile },
      [
        ["session/new", { cwd: tmpHome }],
        ["initialize", { protocolVersion: "1.0" }],
      ],
    );
    assert.equal(ocEacces.error?.code, -32000);
    assert.match(ocEacces.error?.message || "", /EACCES|permission denied/i);
    assert.ok(ocEacces.error?.message?.includes(nonExecOcFile));
    assert.equal(ocAlive.result?.protocolVersion, "1.0");

    // SIGTERM probe without stderr canary leaks
    const sigtermBin = path.join(ocDiagDir, "probe-sigterm.mjs");
    fs.writeFileSync(
      sigtermBin,
      `#!${process.execPath}\nprocess.stderr.write("Account: ${syntheticEmailMarker}\\nNote: ${syntheticPrivateNoteMarker}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
    );
    fs.chmodSync(sigtermBin, 0o755);

    const [ocProbeSignal] = await callAdapter(
      ocPluginDir,
      { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: sigtermBin },
      [["agenthub/probe", {}]],
    );
    const signalSerialized = JSON.stringify(ocProbeSignal);
    assert.equal(ocProbeSignal.available, false, "opencode SIGTERM probe must be unavailable");
    assert.equal(ocProbeSignal.binary_path, sigtermBin);
    assert.equal(ocProbeSignal.version, null);
    assert.ok((ocProbeSignal.error || "").includes("SIGTERM"));
    assert.ok((ocProbeSignal.error || "").includes("signal termination"));
    assert.ok(!signalSerialized.includes(syntheticEmailMarker));
    assert.ok(!signalSerialized.includes(syntheticPrivateNoteMarker));
  }

  // Sanitized child exit diagnostics: auth exit-1 vs generic exit-2
  const assertSanitizedOcExit = (resp, expectedCodeText, expectedCategory) => {
    assert.equal(resp.error?.code, -32000);
    const msg = resp.error?.message || "";
    const serialized = JSON.stringify(resp);
    assert.ok(msg.includes(expectedCodeText), `Expected '${expectedCodeText}' in: ${msg}`);
    assert.ok(msg.includes(expectedCategory), `Expected '${expectedCategory}' in: ${msg}`);
    assert.ok(!serialized.includes(syntheticEmailMarker), `Synthetic email marker leaked: ${serialized}`);
    assert.ok(!serialized.includes(syntheticPrivateNoteMarker), `Synthetic note marker leaked: ${serialized}`);
    assert.ok(!msg.includes("opencode_acp_exited"), `Raw legacy code present in: ${msg}`);
  };

  const [ocAuthExitErr] = await callAdapterRaw(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: authFailBin },
    [["session/new", { cwd: tmpHome }]],
  );
  assertSanitizedOcExit(ocAuthExitErr, "code 1", "authentication error");

  const [ocGenericExitErr] = await callAdapterRaw(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: genericFailBin },
    [["session/new", { cwd: tmpHome }]],
  );
  assertSanitizedOcExit(ocGenericExitErr, "code 2", "process exit error");
  assert.notEqual(ocAuthExitErr.error?.message, ocGenericExitErr.error?.message);

  // Bounded OPENCODE_REQUEST_TIMEOUT_MS on hanging handshake / session/new
  const [ocReqTimeoutErr, ocAfterReqTimeout] = await callAdapterRaw(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: hangBin, OPENCODE_REQUEST_TIMEOUT_MS: "150" },
    [
      ["session/new", { cwd: tmpHome }],
      ["initialize", { protocolVersion: "1.0" }],
    ],
  );
  assert.equal(ocReqTimeoutErr.error?.code, -32000);
  assert.match(ocReqTimeoutErr.error?.message || "", /timed out/i);
  assert.match(ocReqTimeoutErr.error?.message || "", /opencode/i);
  assert.equal(ocAfterReqTimeout.result?.protocolVersion, "1.0");

  // Bounded OPENCODE_PROMPT_TIMEOUT_MS on hanging session/prompt + session/cancel notification to child
  const promptTimeoutCancelLog = path.join(ocDiagDir, "prompt-timeout-cancel.log");
  const [ocPtInit, ocPtNew, ocPtTimeoutErr, ocPtFollowup] = await callAdapterRaw(
    ocPluginDir,
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCODE_BINARY: fakeOcBin,
      OPENCODE_PROMPT_TIMEOUT_MS: "150",
      FAKE_OPENCODE_CANCEL_LOG: promptTimeoutCancelLog,
    },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["session/new", { cwd: tmpHome }],
      ["session/prompt", { sessionId: "opencode_ses_new_1", prompt: [{ type: "text", text: "hang" }] }],
      ["session/resume", { sessionId: "opencode_ses_new_1", cwd: tmpHome }],
    ],
  );
  assert.equal(ocPtInit.result?.protocolVersion, "1.0");
  assert.equal(ocPtNew.result?.sessionId, "opencode_ses_new_1");
  assert.equal(ocPtTimeoutErr.error?.code, -32000);
  assert.match(ocPtTimeoutErr.error?.message || "", /timed out/i);
  assert.match(ocPtTimeoutErr.error?.message || "", /session\/prompt/i);
  assert.equal(ocPtFollowup.result?.sessionId, "opencode_ses_new_1");
  assert.ok(
    fs.existsSync(promptTimeoutCancelLog) &&
      fs.readFileSync(promptTimeoutCancelLog, "utf8").trim().split(/\r?\n/).includes("ses_new_1"),
    "session/prompt timeout must send session/cancel with native sessionId to child",
  );

  // 3b-vi. Hardening regressions: PATH 0644 shadowing, noisy stdout version filtering,
  // Windows %~dp0 shim parsing, SIGTERM-ignoring child reaping, post-init control timeout
  // recovery, and session/cancel pending permission decline.
  const ocHardeningDir = path.join(tmpHome, "opencode-hardening-fixtures");
  fs.mkdirSync(ocHardeningDir, { recursive: true });

  const waitForPidGone = async (pid, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err && err.code === "ESRCH") return;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Expected child PID ${pid} to be reaped within ${timeoutMs}ms`);
  };

  // (1) POSIX PATH discovery skips 0644 non-executable files and finds later executable
  if (process.platform !== "win32") {
    const emptyHome = path.join(ocHardeningDir, "empty-home");
    const pathDir1 = path.join(ocHardeningDir, "path-nonexec");
    const pathDir2 = path.join(ocHardeningDir, "path-exec");
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(pathDir1, { recursive: true });
    fs.mkdirSync(pathDir2, { recursive: true });

    const shadowedBin = path.join(pathDir1, "opencode");
    fs.writeFileSync(shadowedBin, "#!/bin/sh\necho opencode 0.0.0\n");
    fs.chmodSync(shadowedBin, 0o644);

    const validPathBin = path.join(pathDir2, "opencode");
    fs.writeFileSync(validPathBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeOcScript}" "$@"\n`);
    fs.chmodSync(validPathBin, 0o755);

    const [ocPathProbe] = await callAdapter(
      ocPluginDir,
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        OPENCODE_BINARY: "",
        PATH: `${pathDir1}${path.delimiter}${pathDir2}`,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(ocPathProbe.available, true, "PATH discovery must skip 0644 file and find later executable");
    assert.equal(ocPathProbe.binary_path, validPathBin);
    assert.equal(ocPathProbe.version, "opencode 2.6.7");
    assert.equal(ocPathProbe.error, null);
  }

  // (2) Semver extraction in probeOpencodeBinary filters noisy banners and secrets
  const noisyCanary1 = "OPENCODE_NOISY_BANNER_CANARY_1";
  const noisyCanary2 = "OPENCODE_NOISY_BANNER_CANARY_2";
  const noisyWithVersionBin = makeRunnableFixture(
    "noisy-with-version",
    `process.stdout.write("WARNING: token=${noisyCanary1}\\nChecking updates...\\nopencode 2.6.7\\n");\nprocess.exit(0);\n`,
  );
  const bareSemverBin = makeRunnableFixture(
    "bare-semver",
    `process.stdout.write("2.6.7\\n");\nprocess.exit(0);\n`,
  );
  const noiseOnlyBin = makeRunnableFixture(
    "noise-only",
    `process.stdout.write("Welcome to OpenCode! secret=${noisyCanary2}\\n");\nprocess.exit(0);\n`,
  );

  const [ocNoisyVerProbe] = await callAdapter(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: noisyWithVersionBin },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocNoisyVerProbe.available, true);
  assert.equal(ocNoisyVerProbe.version, "opencode 2.6.7");
  assert.ok(!JSON.stringify(ocNoisyVerProbe).includes(noisyCanary1));

  const [ocBareVerProbe] = await callAdapter(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: bareSemverBin },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocBareVerProbe.available, true);
  assert.equal(ocBareVerProbe.version, "2.6.7");

  const [ocNoiseOnlyProbe] = await callAdapter(
    ocPluginDir,
    { HOME: tmpHome, USERPROFILE: tmpHome, OPENCODE_BINARY: noiseOnlyBin },
    [["agenthub/probe", {}]],
  );
  assert.equal(ocNoiseOnlyProbe.available, true);
  assert.equal(ocNoiseOnlyProbe.version, null, "noise-only stdout must produce version=null");
  assert.ok(!JSON.stringify(ocNoiseOnlyProbe).includes(noisyCanary2));

  // (3) Windows %~dp0 and %dp0% .cmd shim parsing resolves directly to node without shell: true
  const { resolveSpawnSpec } = await import(pathToFileURL(path.join(ocPluginDir, "adapter.mjs")).href);
  const shimDir = path.join(ocHardeningDir, "win-shim");
  const shimTargetDir = path.join(shimDir, "node_modules", "opencode", "bin");
  fs.mkdirSync(shimTargetDir, { recursive: true });
  const shimTargetJs = path.join(shimTargetDir, "opencode.mjs");
  fs.writeFileSync(shimTargetJs, "console.log('opencode 2.6.7');\n");

  const tildeShimPath = path.join(shimDir, "opencode-tilde.cmd");
  fs.writeFileSync(
    tildeShimPath,
    `@ECHO off\r\n"%~dp0\\node_modules\\opencode\\bin\\opencode.mjs" %*\r\n`,
  );
  const tildeSpec = resolveSpawnSpec(tildeShimPath, ["acp"], "win32");
  assert.equal(tildeSpec.command, process.execPath);
  assert.deepEqual(tildeSpec.args, [shimTargetJs, "acp"]);
  assert.equal(Boolean(tildeSpec.options?.shell), false, "%~dp0 .cmd shim must not fall back to shell: true");

  const dp0ShimPath = path.join(shimDir, "opencode-dp0.cmd");
  fs.writeFileSync(
    dp0ShimPath,
    `@ECHO off\r\n"%dp0%\\node_modules\\opencode\\bin\\opencode.mjs" %*\r\n`,
  );
  const dp0Spec = resolveSpawnSpec(dp0ShimPath, ["acp"], "win32");
  assert.equal(dp0Spec.command, process.execPath);
  assert.deepEqual(dp0Spec.args, [shimTargetJs, "acp"]);
  assert.equal(Boolean(dp0Spec.options?.shell), false, "%dp0% .cmd shim must not fall back to shell: true");

  // (4) stdin EOF reaping of SIGTERM-ignoring child processes via SIGKILL escalation
  if (process.platform !== "win32") {
    const reapPidFile = path.join(ocHardeningDir, "reap-child.pid");
    const sigtermIgnoreBin = makeRunnableFixture(
      "sigterm-ignore",
      `import fs from "node:fs";
import readline from "node:readline";
process.on("SIGTERM", () => {});
fs.writeFileSync(process.env.FAKE_OPENCODE_PID_FILE, String(process.pid));
setInterval(() => {}, 60_000);
const write = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "opencode", version: "2.6.7" } } });
  } else if (msg.method === "session/new") {
    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_reap_1" } });
  }
});
`,
    );
    const reapSession = startAdapterSession(ocPluginDir, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      OPENCODE_BINARY: sigtermIgnoreBin,
      OPENCODE_SHUTDOWN_GRACE_MS: "120",
      FAKE_OPENCODE_PID_FILE: reapPidFile,
    });
    try {
      await reapSession.rpc("initialize", { protocolVersion: "1.0" });
      const reapNew = await reapSession.rpc("session/new", { cwd: tmpHome });
      assert.equal(reapNew.sessionId, "opencode_ses_reap_1");
      const childPid = Number(fs.readFileSync(reapPidFile, "utf8").trim());
      assert.ok(Number.isInteger(childPid) && childPid > 0, "expected valid child PID");
      process.kill(childPid, 0);
      const exitCode = await reapSession.closeGracefully(4000);
      assert.equal(exitCode, 0, "adapter must exit cleanly after reaping SIGTERM-ignoring child");
      await waitForPidGone(childPid, 3000);
    } finally {
      reapSession.close();
    }
  }

  // (5) Post-init control RPC timeout recovery kills wedged child and respawns cleanly
  const wedgeCountFile = path.join(ocHardeningDir, "wedge-count.txt");
  const wedgePidFile = path.join(ocHardeningDir, "wedge-first.pid");
  const postInitHangOnceBin = makeRunnableFixture(
    "post-init-hang-once",
    `import fs from "node:fs";
import readline from "node:readline";
const countFile = process.env.FAKE_OPENCODE_COUNT_FILE;
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim() || "0") : 0;
const spawnNum = prev + 1;
fs.writeFileSync(countFile, String(spawnNum));
if (spawnNum === 1) {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(process.env.FAKE_OPENCODE_WEDGE_PID_FILE, String(process.pid));
  setInterval(() => {}, 60_000);
}
const write = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "opencode", version: "2.6.7" } } });
  } else if (msg.method === "session/new") {
    if (spawnNum === 1) return;
    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_recovered_1" } });
  }
});
`,
  );
  const recoverySession = startAdapterSession(ocPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    OPENCODE_BINARY: postInitHangOnceBin,
    OPENCODE_REQUEST_TIMEOUT_MS: "150",
    OPENCODE_SHUTDOWN_GRACE_MS: "120",
    FAKE_OPENCODE_COUNT_FILE: wedgeCountFile,
    FAKE_OPENCODE_WEDGE_PID_FILE: wedgePidFile,
  });
  try {
    await recoverySession.rpc("initialize", { protocolVersion: "1.0" });
    const firstNewRaw = await recoverySession.rpcRaw("session/new", { cwd: tmpHome });
    assert.equal(firstNewRaw.error?.code, -32000);
    assert.match(firstNewRaw.error?.message || "", /timed out/i);
    assert.match(firstNewRaw.error?.message || "", /session\/new/i);

    const recoveredNew = await recoverySession.rpc("session/new", { cwd: tmpHome });
    assert.equal(
      recoveredNew.sessionId,
      "opencode_ses_recovered_1",
      "subsequent session/new after post-init control timeout must respawn fresh child",
    );
    if (process.platform !== "win32") {
      const wedgedPid = Number(fs.readFileSync(wedgePidFile, "utf8").trim());
      await waitForPidGone(wedgedPid, 3000);
    }
  } finally {
    await recoverySession.closeGracefully(4000);
  }

  // (6) session/cancel declines and removes matching pending permissions without affecting other sessions
  const permCancelSession = startAdapterSession(ocPluginDir, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    OPENCODE_BINARY: fakeOcBin,
  });
  try {
    await permCancelSession.rpc("initialize", { protocolVersion: "1.0" });
    const sessA = await permCancelSession.rpc("session/new", { cwd: tmpHome });
    const sessB = await permCancelSession.rpc("session/new", { cwd: tmpHome });
    assert.equal(sessA.sessionId, "opencode_ses_new_1");
    assert.equal(sessB.sessionId, "opencode_ses_new_2");

    let promptASettled = false;
    const promptAPromise = permCancelSession
      .rpc("session/prompt", {
        sessionId: sessA.sessionId,
        prompt: [{ type: "text", text: "approve:once" }],
      })
      .then((res) => {
        promptASettled = true;
        return res;
      });

    const permReqA = await permCancelSession.waitForRequest(
      (m) => m.method === "session/request_permission" && m.params?.sessionId === sessA.sessionId,
      3000,
    );

    // Cancelling unrelated session B must not decline session A's pending permission
    await permCancelSession.rpc("session/cancel", { sessionId: sessB.sessionId });
    await permCancelSession.rpc("initialize", { protocolVersion: "1.0" });
    assert.equal(promptASettled, false, "cancelling session B must not decline session A's pending permission");

    // Cancelling session A must decline session A's pending permission so prompt resolves cleanly
    await permCancelSession.rpc("session/cancel", { sessionId: sessA.sessionId });
    const promptARes = await promptAPromise;
    assert.equal(
      promptARes.permissionOption,
      "cancelled",
      "session/cancel must decline pending permission for cancelled session",
    );

    // Late host reply to the already-declined permission ID must be ignored safely
    permCancelSession.respond(permReqA.id, { outcome: { outcome: "selected", optionId: "once" } });
    const followupRes = await permCancelSession.rpc("session/prompt", {
      sessionId: sessA.sessionId,
      prompt: [{ type: "text", text: "echo:after-cancel-decline" }],
    });
    assert.equal(followupRes.stopReason, "end_turn");
  } finally {
    await permCancelSession.closeGracefully(4000);
  }

  console.log("PASS: opencode ACP plugin fake-CLI fixture test");
  }
}
