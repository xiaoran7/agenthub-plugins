import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, cmdShim, jsTarget, shimDir }) {
  // 7. Cursor CLI plugin manifest, fake-CLI ACP proxy, auth error, discovery & Windows shim tests
  {
    const cursorEntry = registry.plugins.find((p) => p.id === "cursor_cli");
    assert.ok(cursorEntry, "cursor_cli missing from registry.json");
    assert.equal(cursorEntry.session_prefix, "cursor_");
    assert.deepEqual(cursorEntry.capabilities, {
      discover: false,
      launch: true,
      resume: true,
      models: false,
      history: false,
      approvals: true,
    });
    const allPrefixes = new Set();
    for (const plugin of registry.plugins) {
      const prefixes = Array.isArray(plugin.session_prefixes)
        ? plugin.session_prefixes
        : [plugin.session_prefix];
      for (const prefix of prefixes) {
        if (!prefix) continue;
        assert.ok(!allPrefixes.has(prefix), `Duplicate session prefix in registry.json: ${prefix}`);
        allPrefixes.add(prefix);
      }
    }

    const fakeCursorDir = path.join(tmpHome, "fake-cursor");
    fs.mkdirSync(fakeCursorDir, { recursive: true });
    const fakeCursorJs = path.join(fakeCursorDir, "cursor-agent.mjs");
    const authCallLog = path.join(fakeCursorDir, "auth-calls.log");
    fs.writeFileSync(
      fakeCursorJs,
      `#!/usr/bin/env node
  import fs from "node:fs";
  import readline from "node:readline";

  const args = process.argv.slice(2);
  const authMode = process.env.FAKE_CURSOR_AUTH_MODE || "authenticated";
  const authLog = process.env.FAKE_CURSOR_AUTH_LOG || "";
  const exitMode = process.env.FAKE_CURSOR_EXIT_MODE || "";
  const eventLog = process.env.FAKE_CURSOR_EVENT_LOG || "";
  const logEvent = (entry) => {
    if (eventLog) fs.appendFileSync(eventLog, JSON.stringify(entry) + "\\n");
  };

  if (args.includes("--version")) {
    process.stdout.write("2026.12.23-045d656\\n");
    process.exit(0);
  }
  if (args.includes("--help")) {
    process.stdout.write("Cursor CLI (cursor-agent) 2026.12.23-045d656\\nUsage: agent [options] [command]\\n  acp  Start ACP stdio server\\n");
    process.exit(0);
  }
  if (args[0] === "status") {
    if (authMode === "unauthenticated") {
      process.stdout.write("Not logged in. Run cursor-agent login.\\n");
      process.exit(1);
    }
    process.stdout.write("Logged in as test@example.com\\n");
    process.exit(0);
  }
  if (args[0] !== "acp") {
    process.stderr.write("Unsupported command: " + args.join(" ") + "\\n");
    process.exit(2);
  }

  const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
  const sessions = new Map();
  const pendingPerms = new Map();
  const pendingCancels = new Map();

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    const msg = JSON.parse(t);

    if (msg.id !== undefined && msg.method === undefined) {
      const resolver = pendingPerms.get(String(msg.id));
      if (resolver) {
        pendingPerms.delete(String(msg.id));
        resolver(msg.result);
      }
      return;
    }

    if (msg.method === "session/cancel") {
      const sid = String(msg.params?.sessionId || "");
      logEvent({ method: "session/cancel", sessionId: sid });
      const cancelFn = pendingCancels.get(sid);
      if (cancelFn) {
        pendingCancels.delete(sid);
        cancelFn();
      }
      return;
    }

    const { id, method, params = {} } = msg;
    if (method === "initialize") {
      if (params.protocolVersion !== 1) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Expected protocolVersion 1" } });
        return;
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: ["cursor_login"],
        },
      });
      return;
    }

    if (method === "authenticate") {
      if (authLog) fs.appendFileSync(authLog, "authenticate\\n");
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Browser auth should not be invoked" } });
      return;
    }

    if (method === "session/new") {
      if (exitMode === "crash_with_pii") {
        process.stderr.write("Diagnostics for synthetic-user@example.invalid: PRIVATE_NOTE_CANARY_98765\\n");
        process.exit(1);
      }
      if (exitMode === "auth_crash_with_pii") {
        process.stderr.write("Not logged in for synthetic-user@example.invalid (PRIVATE_NOTE_CANARY_98765)\\n");
        process.exit(1);
      }
      if (exitMode === "clean_exit_with_pii") {
        process.stderr.write("Closing session for synthetic-user@example.invalid PRIVATE_NOTE_CANARY_98765\\n");
        process.exit(0);
      }
      if (exitMode === "signal_with_pii") {
        process.stderr.write("Terminating synthetic-user@example.invalid PRIVATE_NOTE_CANARY_98765\\n");
        process.kill(process.pid, "SIGTERM");
        return;
      }
      if (authMode === "unauthenticated") {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: "Authentication required",
            data: { authMethods: ["cursor_login"] },
          },
        });
        return;
      }
      const sid = "native_cur_1";
      sessions.set(sid, { cwd: params.cwd || "", turns: 0 });
      send({ jsonrpc: "2.0", id, result: { sessionId: sid, cwd: params.cwd || "" } });
      return;
    }

    if (method === "session/load") {
      const sid = String(params.sessionId || "");
      if (sid.startsWith("cursor_")) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Prefix was not stripped on session/load" } });
        return;
      }
      const existing = sessions.get(sid) || { cwd: "", turns: 0 };
      existing.cwd = params.cwd || existing.cwd;
      sessions.set(sid, existing);
      send({ jsonrpc: "2.0", id, result: { sessionId: sid, cwd: existing.cwd } });
      return;
    }

    if (method === "session/prompt") {
      const sid = String(params.sessionId || "");
      if (sid.startsWith("cursor_")) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Prefix was not stripped on session/prompt" } });
        return;
      }
      const sess = sessions.get(sid);
      if (!sess) {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Unknown session: " + sid } });
        return;
      }
      sess.turns += 1;
      const promptText = Array.isArray(params.prompt)
        ? params.prompt.map((p) => p?.text || "").join(" ")
        : "";
      logEvent({ method: "session/prompt", sessionId: sid, promptText });

      if (promptText.includes("CANCEL_TURN")) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } },
          },
        });
        pendingCancels.set(sid, () => {
          send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", turn: sess.turns } });
        });
        return;
      }

      if (sess.turns === 1) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking workspace" } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "Read file", status: "in_progress" },
          },
        });
        const permId = "child_perm_1";
        pendingPerms.set(permId, (permResult) => {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed" },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn1:" + sess.cwd } },
            },
          });
          send({
            jsonrpc: "2.0",
            id,
            result: { stopReason: "end_turn", turn: sess.turns, permissionOutcome: permResult?.outcome || null },
          });
        });
        send({
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_1", title: "Read file" },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          },
        });
        return;
      }

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn" + sess.turns + ":" + promptText } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", turn: sess.turns } });
      return;
    }

    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  });
  `,
      "utf8",
    );
    let fakeCursorBin = fakeCursorJs;
    if (process.platform === "win32") {
      fakeCursorBin = path.join(fakeCursorDir, "cursor-agent.cmd");
      fs.writeFileSync(
        fakeCursorBin,
        `@echo off\r\n"${process.execPath}" "${fakeCursorJs}" %*\r\n`,
        "utf8",
      );
    } else {
      fs.chmodSync(fakeCursorJs, 0o755);
    }

    // 5a. Missing CLI probe & session/new error path
    const missingBinPath = path.join(fakeCursorDir, "does-not-exist-cursor-agent");
    const [curMissingInit, curMissingProbe, curMissingNew] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CURSOR_AGENT_BINARY: missingBinPath },
      [
        ["initialize", { protocolVersion: 1 }],
        ["agenthub/probe", {}],
        ["session/new", { cwd: tmpHome, mcpServers: [] }],
      ],
    );
    assert.equal(curMissingInit.result?.protocolVersion, 1);
    assert.equal(curMissingInit.result?.agentCapabilities?.loadSession, true);
    assert.deepEqual(curMissingInit.result?.capabilities, cursorEntry.capabilities);
    assert.equal(curMissingProbe.result?.available, false);
    assert.match(curMissingProbe.result?.error || "", /cursor\.com\/install|CURSOR_AGENT_BINARY/i);
    assert.equal(curMissingNew.error?.code, -32000);
    assert.match(curMissingNew.error?.message || "", /not found/i);

    // 5b. Unauthenticated mode: probe succeeds non-blockingly, session/new propagates -32000 with actionable hint, never calls authenticate
    const [curUnauthProbe, curUnauthNew] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_AUTH_MODE: "unauthenticated",
        FAKE_CURSOR_AUTH_LOG: authCallLog,
      },
      [
        ["agenthub/probe", {}],
        ["session/new", { cwd: tmpHome, mcpServers: [] }],
      ],
    );
    assert.equal(curUnauthProbe.result?.available, true);
    assert.equal(curUnauthProbe.result?.version, "2026.12.23-045d656");
    assert.equal(curUnauthProbe.result?.authenticated, false);
    assert.equal(curUnauthNew.error?.code, -32000);
    assert.match(curUnauthNew.error?.message || "", /cursor-agent login/i);
    assert.match(curUnauthNew.error?.message || "", /CURSOR_API_KEY/);
    assert.equal(fs.existsSync(authCallLog), false, "Adapter must never auto-invoke authenticate");

    // 5c. Interactive fake-CLI session: initialize, probe, cwd scoping, streaming updates, permission round-trip, session/load, 2-turn prompt, immediate & in-flight session/cancel
    const workspaceDir = path.join(tmpHome, "cursor-workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const cursorEventLog = path.join(fakeCursorDir, "cursor-events.jsonl");
    const readCursorEvents = () => {
      if (!fs.existsSync(cursorEventLog)) return [];
      return fs
        .readFileSync(cursorEventLog, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };
    const cursorPluginDir = path.join(rootDir, "plugins/cursor-cli");
    const cursorManifest = JSON.parse(fs.readFileSync(path.join(cursorPluginDir, "plugin.json"), "utf8"));
    const cursorChild = spawn(process.execPath, cursorManifest.runtime.args, {
      cwd: cursorPluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_AUTH_MODE: "authenticated",
        FAKE_CURSOR_EVENT_LOG: cursorEventLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const cursorRl = readline.createInterface({ input: cursorChild.stdout, crlfDelay: Infinity });
    const cursorPending = new Map();
    const cursorUpdates = [];
    const cursorPerms = [];
    let cursorNextId = 1;

    cursorRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && cursorPending.has(msg.id)) {
        const p = cursorPending.get(msg.id);
        cursorPending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/update") {
        cursorUpdates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        cursorPerms.push(msg);
        cursorChild.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: "allow_once" } },
          }) + "\n",
        );
      }
    });

    const cursorRpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = cursorNextId++;
        cursorPending.set(id, { resolve });
        cursorChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const initResp = await cursorRpc("initialize", { protocolVersion: 1 });
      assert.equal(initResp.result?.protocolVersion, 1);

      const probeResp = await cursorRpc("agenthub/probe", {});
      assert.equal(probeResp.result?.available, true);
      assert.equal(probeResp.result?.version, "2026.12.23-045d656");
      assert.equal(probeResp.result?.authenticated, true);

      const newResp = await cursorRpc("session/new", { cwd: workspaceDir, mcpServers: [] });
      assert.equal(newResp.result?.sessionId, "cursor_native_cur_1");
      assert.equal(newResp.result?.cwd, workspaceDir);

      const loadResp = await cursorRpc("session/load", {
        sessionId: "cursor_native_cur_1",
        cwd: workspaceDir,
        mcpServers: [],
      });
      assert.equal(loadResp.result?.sessionId, "cursor_native_cur_1");
      assert.equal(loadResp.result?.cwd, workspaceDir);

      const turn1Resp = await cursorRpc("session/prompt", {
        sessionId: "cursor_native_cur_1",
        prompt: [{ type: "text", text: "inspect repo" }],
      });
      assert.equal(turn1Resp.result?.stopReason, "end_turn");
      assert.equal(turn1Resp.result?.turn, 1);
      assert.equal(turn1Resp.result?.permissionOutcome?.optionId, "allow_once");

      assert.equal(cursorPerms.length, 1);
      assert.equal(cursorPerms[0].params?.sessionId, "cursor_native_cur_1");
      assert.match(String(cursorPerms[0].id), /^cursorperm_/);

      const updateTypes = cursorUpdates.map((u) => u?.update?.sessionUpdate);
      assert.ok(updateTypes.includes("agent_thought_chunk"));
      assert.ok(updateTypes.includes("tool_call"));
      assert.ok(updateTypes.includes("tool_call_update"));
      assert.ok(updateTypes.includes("agent_message_chunk"));
      assert.ok(cursorUpdates.every((u) => u.sessionId === "cursor_native_cur_1"));

      const turn2Resp = await cursorRpc("session/prompt", {
        sessionId: "cursor_native_cur_1",
        prompt: [{ type: "text", text: "second turn" }],
      });
      assert.equal(turn2Resp.result?.stopReason, "end_turn");
      assert.equal(turn2Resp.result?.turn, 2);

      // Same-batch immediate cancel: single stdin.write with session/prompt + session/cancel notification.
      // Must settle with stopReason="cancelled" without dispatching session/prompt to the child CLI.
      const immediateCancelId = cursorNextId++;
      const immediateCancelPromise = new Promise((resolve) => {
        cursorPending.set(immediateCancelId, { resolve });
      });
      const batchLines =
        JSON.stringify({
          jsonrpc: "2.0",
          id: immediateCancelId,
          method: "session/prompt",
          params: {
            sessionId: "cursor_native_cur_1",
            prompt: [{ type: "text", text: "IMMEDIATE_CANCEL_TURN" }],
          },
        }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "cursor_native_cur_1" },
        }) +
        "\n";
      cursorChild.stdin.write(batchLines);
      const immediateCancelResp = await immediateCancelPromise;
      assert.equal(immediateCancelResp.result?.stopReason, "cancelled");

      // Next turn after same-batch cancel must dispatch and complete normally (turn 3 proves immediate cancel never reached CLI).
      const afterImmediateResp = await cursorRpc("session/prompt", {
        sessionId: "cursor_native_cur_1",
        prompt: [{ type: "text", text: "after immediate cancel" }],
      });
      assert.equal(afterImmediateResp.result?.stopReason, "end_turn");
      assert.equal(afterImmediateResp.result?.turn, 3);

      const eventsBeforeInflight = readCursorEvents();
      assert.ok(
        !eventsBeforeInflight.some((e) => e.promptText === "IMMEDIATE_CANCEL_TURN"),
        "Same-batch cancelled prompt must not be dispatched to child CLI",
      );
      assert.ok(
        !eventsBeforeInflight.some((e) => e.method === "session/cancel"),
        "Same-batch pre-dispatch cancel should not forward a spurious session/cancel to child CLI",
      );

      // In-flight cancel: once session/prompt is dispatched, session/cancel notification must still be forwarded.
      const cancelUpdateSeen = new Promise((resolve) => {
        const prevLen = cursorUpdates.length;
        const onLine = () => {
          if (
            cursorUpdates
              .slice(prevLen)
              .some((u) => u?.update?.content?.text === "working...")
          ) {
            cursorRl.off("line", onLine);
            resolve();
          }
        };
        cursorRl.on("line", onLine);
      });
      const cancelPromptPromise = cursorRpc("session/prompt", {
        sessionId: "cursor_native_cur_1",
        prompt: [{ type: "text", text: "CANCEL_TURN" }],
      });
      await cancelUpdateSeen;
      cursorChild.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "cursor_native_cur_1" },
        }) + "\n",
      );
      const cancelResp = await cancelPromptPromise;
      assert.equal(cancelResp.result?.stopReason, "cancelled");
      assert.equal(cancelResp.result?.turn, 4);

      // Next turn after in-flight cancel must also work normally.
      const afterInflightResp = await cursorRpc("session/prompt", {
        sessionId: "cursor_native_cur_1",
        prompt: [{ type: "text", text: "after inflight cancel" }],
      });
      assert.equal(afterInflightResp.result?.stopReason, "end_turn");
      assert.equal(afterInflightResp.result?.turn, 5);

      const eventsAfterInflight = readCursorEvents();
      const cancelTurnIdx = eventsAfterInflight.findIndex(
        (e) => e.method === "session/prompt" && e.promptText === "CANCEL_TURN",
      );
      const cancelForwardIdx = eventsAfterInflight.findIndex(
        (e) => e.method === "session/cancel",
      );
      assert.ok(cancelTurnIdx >= 0, "In-flight CANCEL_TURN prompt should reach child CLI");
      assert.ok(
        cancelForwardIdx > cancelTurnIdx,
        "In-flight session/cancel should be forwarded to child CLI after session/prompt",
      );
    } finally {
      cursorChild.kill();
    }

    // 5d. Safe `agent` fallback collision avoidance & Windows .cmd shim resolution
    const {
      resolveSpawnSpec: resolveCursorSpawn,
      discoverCursorBinary,
    } = await import(pathToFileURL(path.join(rootDir, "plugins/cursor-cli/adapter.mjs")).href);

    const collisionDir = path.join(tmpHome, "collision-bin");
    fs.mkdirSync(collisionDir, { recursive: true });
    const unrelatedAgent = path.join(collisionDir, "agent");
    fs.writeFileSync(unrelatedAgent, "#!/bin/sh\necho 'Unrelated monitoring agent'\n");
    fs.chmodSync(unrelatedAgent, 0o755);
    const isolatedHome = path.join(tmpHome, "empty-home");
    fs.mkdirSync(isolatedHome, { recursive: true });
    const rejected = discoverCursorBinary(
      { HOME: isolatedHome, USERPROFILE: isolatedHome, PATH: collisionDir },
      "linux",
    );
    assert.equal(rejected, null, "Unrelated `agent` binary on PATH must be rejected");

    const validFallbackDir = path.join(tmpHome, "valid-agent-bin");
    fs.mkdirSync(validFallbackDir, { recursive: true });
    const validAgent = path.join(validFallbackDir, "agent");
    fs.writeFileSync(validAgent, "#!/bin/sh\necho 'Cursor CLI agent acp'\n");
    fs.chmodSync(validAgent, 0o755);
    const accepted = discoverCursorBinary(
      { HOME: isolatedHome, USERPROFILE: isolatedHome, PATH: validFallbackDir },
      "linux",
    );
    assert.equal(accepted, validAgent, "Verified Cursor `agent` binary should be accepted");

    const cursorNpmResolved = resolveCursorSpawn(cmdShim, ["--version"], "win32");
    assert.equal(cursorNpmResolved.command, process.execPath);
    assert.deepEqual(cursorNpmResolved.args, [jsTarget, "--version"]);
    assert.equal(cursorNpmResolved.options.shell, undefined);
    assert.equal(cursorNpmResolved.options.windowsHide, true);

    const cursorPlainCmd = path.join(shimDir, "cursor-agent.cmd");
    fs.writeFileSync(cursorPlainCmd, "@echo off\r\ncursor-agent.exe %*\r\n");
    const cursorFallback = resolveCursorSpawn(cursorPlainCmd, ["acp"], "win32");
    assert.equal(cursorFallback.command, "cmd.exe");
    assert.deepEqual(cursorFallback.args, ["/d", "/s", "/c", cursorPlainCmd, "acp"]);
    assert.equal(cursorFallback.options.windowsHide, true);
    assert.equal(cursorFallback.options.shell, undefined);
    assert.throws(() => resolveCursorSpawn(cursorPlainCmd, ["acp&calc"], "win32"));

    // 5e. Child exit stderr sanitization regression: distinguish exit causes without leaking raw stderr
    const piiEmailMarker = "synthetic-user@example.invalid";
    const piiNoteMarker = "PRIVATE_NOTE_CANARY_98765";

    const [curCrashResp] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_EXIT_MODE: "crash_with_pii",
      },
      [["session/new", { cwd: tmpHome, mcpServers: [] }]],
    );
    assert.equal(curCrashResp.error?.code, -32000);
    assert.equal(curCrashResp.error?.data?.category, "process_error");
    assert.equal(curCrashResp.error?.data?.exitCode, 1);
    assert.equal(curCrashResp.error?.data?.signal, null);
    assert.match(curCrashResp.error?.message || "", /category=process_error/);
    assert.match(curCrashResp.error?.message || "", /code=1/);
    assert.match(curCrashResp.error?.message || "", /cursor-agent status/i);
    const curCrashSerialized = JSON.stringify(curCrashResp);
    assert.ok(!curCrashSerialized.includes(piiEmailMarker), "stderr email marker leaked in JSON-RPC response");
    assert.ok(!curCrashSerialized.includes(piiNoteMarker), "stderr private note marker leaked in JSON-RPC response");

    const [curAuthCrashResp] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_EXIT_MODE: "auth_crash_with_pii",
      },
      [["session/new", { cwd: tmpHome, mcpServers: [] }]],
    );
    assert.equal(curAuthCrashResp.error?.code, -32000);
    assert.equal(curAuthCrashResp.error?.data?.category, "auth_required");
    assert.equal(curAuthCrashResp.error?.data?.exitCode, 1);
    assert.match(curAuthCrashResp.error?.message || "", /cursor-agent login/i);
    assert.match(curAuthCrashResp.error?.message || "", /CURSOR_API_KEY/);
    const curAuthCrashSerialized = JSON.stringify(curAuthCrashResp);
    assert.ok(!curAuthCrashSerialized.includes(piiEmailMarker), "stderr email marker leaked in auth exit response");
    assert.ok(!curAuthCrashSerialized.includes(piiNoteMarker), "stderr private note marker leaked in auth exit response");

    const [curCleanExitResp] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_EXIT_MODE: "clean_exit_with_pii",
      },
      [["session/new", { cwd: tmpHome, mcpServers: [] }]],
    );
    assert.equal(curCleanExitResp.error?.code, -32000);
    assert.equal(curCleanExitResp.error?.data?.category, "unexpected_exit");
    assert.equal(curCleanExitResp.error?.data?.exitCode, 0);
    const curCleanExitSerialized = JSON.stringify(curCleanExitResp);
    assert.ok(!curCleanExitSerialized.includes(piiEmailMarker), "stderr email marker leaked in clean exit response");
    assert.ok(!curCleanExitSerialized.includes(piiNoteMarker), "stderr private note marker leaked in clean exit response");

    if (process.platform !== "win32") {
      const [curSignalResp] = await callAdapterRaw(
        path.join(rootDir, "plugins/cursor-cli"),
        {
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          CURSOR_AGENT_BINARY: fakeCursorBin,
          FAKE_CURSOR_EXIT_MODE: "signal_with_pii",
        },
        [["session/new", { cwd: tmpHome, mcpServers: [] }]],
      );
      assert.equal(curSignalResp.error?.code, -32000);
      assert.equal(curSignalResp.error?.data?.category, "terminated_by_signal");
      assert.equal(curSignalResp.error?.data?.signal, "SIGTERM");
      const curSignalSerialized = JSON.stringify(curSignalResp);
      assert.ok(!curSignalSerialized.includes(piiEmailMarker), "stderr email marker leaked in signal exit response");
      assert.ok(!curSignalSerialized.includes(piiNoteMarker), "stderr private note marker leaked in signal exit response");
    }

    console.log("PASS: cursor_cli ACP plugin fixture, auth, discovery, exit sanitization & Windows shim tests");

  }
}
