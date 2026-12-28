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
  const stallInitMarker = process.env.FAKE_CURSOR_STALL_INIT_MARKER || "";
  const stallInitPidFile = process.env.FAKE_CURSOR_STALL_INIT_PID || "";
  const logEvent = (entry) => {
    if (eventLog) fs.appendFileSync(eventLog, JSON.stringify(entry) + "\\n");
  };

  if (args.includes("--version")) {
    const versionMode = process.env.FAKE_CURSOR_VERSION_MODE || "";
    if (versionMode === "noisy_zero") {
      process.stdout.write("workspace=private-probe-canary\\n");
      process.exit(0);
    }
    if (versionMode === "stderr_only_zero") {
      process.stderr.write("9.9.9-stderr-only\\n");
      process.exit(0);
    }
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
      if (stallInitMarker && !fs.existsSync(stallInitMarker)) {
        fs.writeFileSync(stallInitMarker, "stalled\\n", "utf8");
        if (stallInitPidFile) {
          fs.writeFileSync(stallInitPidFile, String(process.pid), "utf8");
        }
        process.on("SIGTERM", () => {
          // Intentionally ignore SIGTERM to verify SIGKILL reaping.
        });
        setInterval(() => {}, 10000);
        return;
      }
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

      if (promptText.includes("WAIT_PERM_ONLY")) {
        const permId = "child_perm_" + sid + "_" + sess.turns;
        pendingPerms.set(permId, (permResult) => {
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
            toolCall: { toolCallId: "tc_wait_" + sid, title: "Wait permission" },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          },
        });
        return;
      }

      if (promptText.includes("HANG_WITH_PERM")) {
        const permId = "child_perm_hang_" + sid + "_" + sess.turns;
        pendingPerms.set(permId, () => {
          logEvent({ method: "stale_perm_replied", sessionId: sid, permId });
        });
        send({
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_hang_" + sid, title: "Hanging permission" },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          },
        });
        return;
      }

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

    // 5f. Explicit override diagnostics, fail-closed --version probes, SIGKILL reaping & RPC timeouts
    const {
      inspectCursorBinary,
    } = await import(pathToFileURL(path.join(rootDir, "plugins/cursor-cli/adapter.mjs")).href);

    // 5f-1. Missing and directory overrides for CURSOR_AGENT_BINARY & CURSOR_CLI_BINARY
    const missingCliVarPath = path.join(fakeCursorDir, "missing-cli-var-binary");
    const overrideDirPath = path.join(fakeCursorDir, "override-is-dir");
    fs.mkdirSync(overrideDirPath, { recursive: true });

    const missingInspect = inspectCursorBinary(
      { HOME: isolatedHome, USERPROFILE: isolatedHome, CURSOR_AGENT_BINARY: missingBinPath },
      "linux",
    );
    assert.equal(missingInspect.binary, null);
    assert.match(missingInspect.error || "", /CURSOR_AGENT_BINARY/);
    assert.ok((missingInspect.error || "").includes(missingBinPath));

    const missingCliInspect = inspectCursorBinary(
      { HOME: isolatedHome, USERPROFILE: isolatedHome, CURSOR_CLI_BINARY: missingCliVarPath },
      "linux",
    );
    assert.equal(missingCliInspect.binary, null);
    assert.match(missingCliInspect.error || "", /CURSOR_CLI_BINARY/);
    assert.ok((missingCliInspect.error || "").includes(missingCliVarPath));

    const dirInspect = inspectCursorBinary(
      { HOME: isolatedHome, USERPROFILE: isolatedHome, CURSOR_AGENT_BINARY: overrideDirPath },
      "linux",
    );
    assert.equal(dirInspect.binary, null);
    assert.match(dirInspect.error || "", /CURSOR_AGENT_BINARY/);
    assert.match(dirInspect.error || "", /directory/i);
    assert.ok((dirInspect.error || "").includes(overrideDirPath));
    assert.equal(
      discoverCursorBinary(
        { HOME: isolatedHome, USERPROFILE: isolatedHome, CURSOR_AGENT_BINARY: overrideDirPath },
        "linux",
      ),
      null,
    );

    const [dirProbeResp] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CURSOR_AGENT_BINARY: overrideDirPath },
      [["agenthub/probe", {}]],
    );
    assert.equal(dirProbeResp.result?.available, false);
    assert.equal(dirProbeResp.result?.binary_path, null);
    assert.equal(dirProbeResp.result?.version, null);
    assert.match(dirProbeResp.result?.error || "", /CURSOR_AGENT_BINARY/);
    assert.match(dirProbeResp.result?.error || "", /directory/i);
    assert.ok((dirProbeResp.result?.error || "").includes(overrideDirPath));

    // 5f-2. Fail-closed --version probes (0644, exit-2, SIGTERM, hanging/SIGKILL, stdout-only version, invalid timeout fallback)
    const probeCanary = "PROBE_SECRET_CANARY_424242";

    const exit2Bin = path.join(fakeCursorDir, process.platform === "win32" ? "exit2.cmd" : "exit2-cursor");
    if (process.platform === "win32") {
      fs.writeFileSync(exit2Bin, `@echo off\r\necho ${probeCanary} 1>&2\r\nexit /b 2\r\n`, "utf8");
    } else {
      fs.writeFileSync(exit2Bin, `#!/bin/sh\necho "${probeCanary}" >&2\nexit 2\n`, "utf8");
      fs.chmodSync(exit2Bin, 0o755);
    }
    const [exit2ProbeResp] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CURSOR_AGENT_BINARY: exit2Bin },
      [["agenthub/probe", {}]],
    );
    assert.equal(exit2ProbeResp.result?.available, false);
    assert.equal(exit2ProbeResp.result?.version, null);
    assert.match(exit2ProbeResp.result?.error || "", /code 2/i);
    assert.ok(
      !JSON.stringify(exit2ProbeResp).includes(probeCanary),
      "exit-2 probe must not leak raw stderr",
    );

    if (process.platform !== "win32") {
      // Non-executable 0644 binary
      const nonExecBin = path.join(fakeCursorDir, "non-exec-cursor");
      fs.writeFileSync(nonExecBin, "#!/bin/sh\necho 1.0.0\n", "utf8");
      fs.chmodSync(nonExecBin, 0o644);
      const [nonExecProbeResp] = await callAdapterRaw(
        path.join(rootDir, "plugins/cursor-cli"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CURSOR_AGENT_BINARY: nonExecBin },
        [["agenthub/probe", {}]],
      );
      assert.equal(nonExecProbeResp.result?.available, false);
      assert.equal(nonExecProbeResp.result?.version, null);
      assert.match(nonExecProbeResp.result?.error || "", /EACCES|permission/i);

      // SIGTERM self-terminating --version binary
      const sigtermBin = path.join(fakeCursorDir, "sigterm-cursor");
      fs.writeFileSync(
        sigtermBin,
        `#!/usr/bin/env node\nprocess.stderr.write("${probeCanary}\\n");\nprocess.kill(process.pid, "SIGTERM");\n`,
        "utf8",
      );
      fs.chmodSync(sigtermBin, 0o755);
      const [sigtermProbeResp] = await callAdapterRaw(
        path.join(rootDir, "plugins/cursor-cli"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CURSOR_AGENT_BINARY: sigtermBin },
        [["agenthub/probe", {}]],
      );
      assert.equal(sigtermProbeResp.result?.available, false);
      assert.equal(sigtermProbeResp.result?.version, null);
      assert.match(sigtermProbeResp.result?.error || "", /SIGTERM/i);
      assert.ok(
        !JSON.stringify(sigtermProbeResp).includes(probeCanary),
        "SIGTERM probe must not leak raw stderr",
      );

      // Hanging --version binary that ignores SIGTERM -> must be reaped via SIGKILL
      const hangProbePidFile = path.join(fakeCursorDir, "hang-probe.pid");
      const hangProbeBin = path.join(fakeCursorDir, "hang-probe-cursor");
      fs.writeFileSync(
        hangProbeBin,
        `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(hangProbePidFile)}, String(process.pid), "utf8");
process.on("SIGTERM", () => {});
setInterval(() => {}, 10000);
`,
        "utf8",
      );
      fs.chmodSync(hangProbeBin, 0o755);
      const [hangProbeResp] = await callAdapterRaw(
        path.join(rootDir, "plugins/cursor-cli"),
        {
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          CURSOR_AGENT_BINARY: hangProbeBin,
          CURSOR_PROBE_TIMEOUT_MS: "200",
        },
        [["agenthub/probe", {}]],
      );
      assert.equal(hangProbeResp.result?.available, false);
      assert.equal(hangProbeResp.result?.version, null);
      assert.match(hangProbeResp.result?.error || "", /timed out|ETIMEDOUT/i);
      const hangProbePid = Number(fs.readFileSync(hangProbePidFile, "utf8").trim());
      assert.ok(Number.isInteger(hangProbePid) && hangProbePid > 0);
      let hangProbeAlive = true;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          process.kill(hangProbePid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch (err) {
          if (err && err.code === "ESRCH") {
            hangProbeAlive = false;
            break;
          }
        }
      }
      assert.equal(hangProbeAlive, false, "Hanging --version probe child ignoring SIGTERM must be reaped with SIGKILL");
    }

    // stdout-only version parsing and invalid timeout fallback
    const [stderrOnlyVerResp] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_VERSION_MODE: "stderr_only_zero",
        CURSOR_PROBE_TIMEOUT_MS: "-5",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(stderrOnlyVerResp.result?.available, true);
    assert.equal(stderrOnlyVerResp.result?.version, null, "Version must be parsed from stdout only");
    const [noisyVersion] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CURSOR_AGENT_BINARY: fakeCursorBin, FAKE_CURSOR_VERSION_MODE: "noisy_zero" },
      [["agenthub/probe", {}]],
    );
    assert.equal(noisyVersion.result?.available, true);
    assert.equal(noisyVersion.result?.version, null);
    assert.ok(!JSON.stringify(noisyVersion).includes("private-probe-canary"));

    // 5f-3. Stalled initialize handshake timeout -> SIGKILL reap + clean retry on same adapter
    const stallInitMarker = path.join(fakeCursorDir, "stall-init-once.marker");
    const stallInitPidFile = path.join(fakeCursorDir, "stall-init.pid");
    const [stallFirstResp, stallRetryResp] = await callAdapterRaw(
      path.join(rootDir, "plugins/cursor-cli"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_STALL_INIT_MARKER: stallInitMarker,
        FAKE_CURSOR_STALL_INIT_PID: stallInitPidFile,
        CURSOR_REQUEST_TIMEOUT_MS: "250",
      },
      [
        ["session/new", { cwd: workspaceDir, mcpServers: [] }],
        ["session/new", { cwd: workspaceDir, mcpServers: [] }],
      ],
    );
    assert.equal(stallFirstResp.error?.code, -32000);
    assert.match(stallFirstResp.error?.message || "", /timed out/i);
    assert.equal(stallRetryResp.result?.sessionId, "cursor_native_cur_1");
    if (process.platform !== "win32" && fs.existsSync(stallInitPidFile)) {
      const stalledPid = Number(fs.readFileSync(stallInitPidFile, "utf8").trim());
      assert.ok(Number.isInteger(stalledPid) && stalledPid > 0);
      let stalledAlive = true;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          process.kill(stalledPid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch (err) {
          if (err && err.code === "ESRCH") {
            stalledAlive = false;
            break;
          }
        }
      }
      assert.equal(stalledAlive, false, "Stalled initialize child ignoring SIGTERM must be reaped with SIGKILL");
    }

    // 5f-4. session/prompt timeout sends session/cancel with native sessionId and preserves other session's pending approval
    const promptTimeoutEventLog = path.join(fakeCursorDir, "prompt-timeout-events.jsonl");
    const timeoutChild = spawn(process.execPath, cursorManifest.runtime.args, {
      cwd: cursorPluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        CURSOR_AGENT_BINARY: fakeCursorBin,
        FAKE_CURSOR_AUTH_MODE: "authenticated",
        FAKE_CURSOR_EVENT_LOG: promptTimeoutEventLog,
        CURSOR_PROMPT_TIMEOUT_MS: "500",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timeoutRl = readline.createInterface({ input: timeoutChild.stdout, crlfDelay: Infinity });
    const timeoutPending = new Map();
    const timeoutPerms = new Map();
    const timeoutPermWaiters = new Map();
    let timeoutNextId = 1;

    timeoutRl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && msg.method === undefined && timeoutPending.has(msg.id)) {
        const p = timeoutPending.get(msg.id);
        timeoutPending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      if (msg.method === "session/request_permission") {
        const sid = String(msg.params?.sessionId || "");
        timeoutPerms.set(sid, msg);
        const waiter = timeoutPermWaiters.get(sid);
        if (waiter) {
          timeoutPermWaiters.delete(sid);
          waiter(msg);
        }
      }
    });

    const timeoutRpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = timeoutNextId++;
        timeoutPending.set(id, { resolve });
        timeoutChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const waitForPerm = (prefixedSid) => {
      if (timeoutPerms.has(prefixedSid)) return Promise.resolve(timeoutPerms.get(prefixedSid));
      return new Promise((resolve) => timeoutPermWaiters.set(prefixedSid, resolve));
    };

    try {
      await timeoutRpc("initialize", { protocolVersion: 1 });
      await timeoutRpc("session/load", { sessionId: "cursor_sess_a", cwd: workspaceDir, mcpServers: [] });
      await timeoutRpc("session/load", { sessionId: "cursor_sess_b", cwd: workspaceDir, mcpServers: [] });

      // Start session A prompt first so it hits CURSOR_PROMPT_TIMEOUT_MS before session B.
      const sessAPermPromise = waitForPerm("cursor_sess_a");
      const sessAPromptPromise = timeoutRpc("session/prompt", {
        sessionId: "cursor_sess_a",
        prompt: [{ type: "text", text: "HANG_WITH_PERM" }],
      });
      const sessAPerm = await sessAPermPromise;

      // Stagger session B start so its own timeout is well after session A times out.
      await new Promise((r) => setTimeout(r, 250));
      const sessBPermPromise = waitForPerm("cursor_sess_b");
      const sessBPromptPromise = timeoutRpc("session/prompt", {
        sessionId: "cursor_sess_b",
        prompt: [{ type: "text", text: "WAIT_PERM_ONLY" }],
      });
      const sessBPerm = await sessBPermPromise;

      const sessAResp = await sessAPromptPromise;
      assert.equal(sessAResp.error?.code, -32000);
      assert.match(sessAResp.error?.message || "", /timed out/i);

      // Replying to timed-out session A's stale permission should be ignored.
      timeoutChild.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: sessAPerm.id,
          result: { outcome: { outcome: "selected", optionId: "allow_once" } },
        }) + "\n",
      );

      // Session B's pending approval must still be intact and complete normally when replied to.
      timeoutChild.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: sessBPerm.id,
          result: { outcome: { outcome: "selected", optionId: "allow_once" } },
        }) + "\n",
      );
      const sessBResp = await sessBPromptPromise;
      assert.equal(sessBResp.result?.stopReason, "end_turn");
      assert.equal(sessBResp.result?.permissionOutcome?.optionId, "allow_once");

      const promptTimeoutEvents = fs
        .readFileSync(promptTimeoutEventLog, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.ok(
        promptTimeoutEvents.some((e) => e.method === "session/cancel" && e.sessionId === "sess_a"),
        "Prompt timeout must send session/cancel with native sessionId",
      );
      assert.ok(
        !promptTimeoutEvents.some((e) => e.method === "stale_perm_replied"),
        "Timed-out session's pending approval must be cleared on timeout",
      );
    } finally {
      timeoutRl.close();
      timeoutChild.kill();
    }

    console.log("PASS: cursor_cli ACP plugin fixture, auth, discovery, probe hardening, timeout & Windows shim tests");

  }
}
