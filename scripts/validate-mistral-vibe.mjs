import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

export default async function validate({ rootDir, tmpHome, callAdapter }) {
  // 4. Mistral Vibe synthetic fixture, fake vibe-acp stdio tests, security & reaping checks
  const vibeEmptyHome = path.join(tmpHome, "vibe-empty-home");
  fs.mkdirSync(vibeEmptyHome, { recursive: true });
  const [vMissingProbe, vFallbackModels] = await callAdapter(
    path.join(rootDir, "plugins/mistral-vibe"),
    {
      HOME: vibeEmptyHome,
      USERPROFILE: vibeEmptyHome,
      VIBE_HOME: path.join(vibeEmptyHome, ".vibe"),
      VIBE_ACP_BIN: "",
      PATH: "",
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/models", {}],
    ],
  );
  assert.equal(vMissingProbe.available, false);
  assert.equal(vMissingProbe.binary_path, null);
  assert.equal(vMissingProbe.version, null);
  assert.ok(typeof vMissingProbe.error === "string" && vMissingProbe.error.length > 0);
  assert.equal(vFallbackModels.models[0].id, "mistral-large-4-0");

  // 4b. Local session discovery, history, config.toml, path traversal & symlink escape tests
  const vibeHomeDir = path.join(tmpHome, "vibe-home");
  const vibeSessRoot = path.join(vibeHomeDir, "logs", "session");
  const vibeSessDir = path.join(vibeSessRoot, "session_20261226_abc");
  fs.mkdirSync(vibeSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(vibeHomeDir, "config.toml"),
    [
      '# Mistral Vibe config',
      'active_model = "devstral-2" # active alias',
      '',
      '[[models]]',
      'name = "devstral-small-2505"',
      'alias = "devstral-2"',
      'provider = "mistral"',
      '',
      '[[models]]',
      'name = "mistral-large-4-0"',
      'provider = "mistral"',
      '',
      '[tools]',
      'name = "should-not-be-a-model"',
      '',
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(vibeSessDir, "meta.json"),
    JSON.stringify({
      session_id: "sess_vibe_001",
      title: "Refactor parser",
      start_time: "2026-12-26T10:00:00Z",
      end_time: "2026-12-26T10:05:00Z",
      environment: { working_directory: "/tmp/vibeproj" },
      config: { active_model: "devstral-2" },
      stats: {
        session_prompt_tokens: 200,
        session_completion_tokens: 80,
        session_total_llm_tokens: 280,
        steps: 2,
      },
    }),
  );
  fs.writeFileSync(
    path.join(vibeSessDir, "messages.jsonl"),
    [
      JSON.stringify({ role: "system", content: "system prompt" }),
      JSON.stringify({ role: "user", content: "hello mistral vibe" }),
      JSON.stringify({
        role: "assistant",
        reasoning_content: "checking files first",
        tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: "{}" } }],
        content: "I will inspect the file.",
      }),
      JSON.stringify({ role: "tool", tool_call_id: "call_1", name: "read_file", content: "file contents" }),
    ].join("\n") + "\n",
  );

  const outsideVibeDir = path.join(tmpHome, "outside-vibe");
  fs.mkdirSync(outsideVibeDir, { recursive: true });
  fs.writeFileSync(
    path.join(outsideVibeDir, "meta.json"),
    JSON.stringify({ session_id: "outside_vibe", title: "CANARY_OUTSIDE_TITLE" }),
  );
  fs.writeFileSync(
    path.join(outsideVibeDir, "messages.jsonl"),
    JSON.stringify({ role: "user", content: "CANARY_VIBE_ESCAPE" }) + "\n",
  );
  const vibeSymlinkDir = path.join(vibeSessRoot, "vibe_sym_escape");
  let vibeSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideVibeDir, vibeSymlinkDir, "dir");
    vibeSymlinkCreated = true;
  } catch {
    // Symlinks may require elevated privileges on Windows
  }

  // Create fake vibe-acp Node CLI executable
  const fakeVibeDir = path.join(tmpHome, "fake-vibe-bin");
  fs.mkdirSync(fakeVibeDir, { recursive: true });
  const fakeVibeStatePath = path.join(tmpHome, "fake-vibe-state.json");
  const fakeVibeScript = path.join(fakeVibeDir, "vibe-acp.mjs");
  fs.writeFileSync(
    fakeVibeScript,
    `import fs from "node:fs";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("vibe-acp 3.2.9\\n");
  process.exit(0);
}

const statePath = process.env.FAKE_VIBE_STATE;
const state = {
  initProtocolVersion: null,
  setConfigCalls: [],
  permissionDecisions: [],
  cancelledSessions: [],
  turns: 0,
};
const save = () => {
  if (statePath) fs.writeFileSync(statePath, JSON.stringify(state));
};

let permWaiter = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.id !== undefined && msg.method === undefined && permWaiter && msg.id === permWaiter.id) {
    const w = permWaiter;
    permWaiter = null;
    w.resolve(msg);
    return;
  }

  if (msg.method === "session/cancel") {
    state.cancelledSessions.push(msg.params?.sessionId || null);
    save();
    return;
  }

  if (msg.method === "initialize") {
    state.initProtocolVersion = msg.params?.protocolVersion;
    save();
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "native_vibe_99",
        configOptions: [{ id: "model", currentValue: "devstral-2" }],
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    state.setConfigCalls.push(msg.params);
    save();
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", currentValue: msg.params?.value }] } });
    return;
  }

  if (msg.method === "session/prompt") {
    state.turns += 1;
    const turn = state.turns;
    const sid = msg.params?.sessionId;
    save();

    if (turn === 1) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking turn 1" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "run_shell", status: "in_progress" } } });
      const permId = 9001;
      permWaiter = {
        id: permId,
        resolve: (resp) => {
          state.permissionDecisions.push({ turn, resp });
          save();
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed" } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn 1 done" } } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 120, size: 128000 } } });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        },
      };
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_1", title: "run_shell" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_2", title: "write_file", status: "in_progress" } } });
    const permId = 9002;
    permWaiter = {
      id: permId,
      resolve: (resp) => {
        state.permissionDecisions.push({ turn, resp });
        save();
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_2", status: "failed" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn 2 rejected tool" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      },
    };
    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: { toolCallId: "tc_2", title: "write_file" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
  }
});
`,
  );
  const fakeVibeBin =
    process.platform === "win32"
      ? path.join(fakeVibeDir, "vibe-acp.cmd")
      : path.join(fakeVibeDir, "vibe-acp");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeVibeBin, `@echo off\r\n"${process.execPath}" "${fakeVibeScript}" %*\r\n`);
  } else {
    fs.writeFileSync(fakeVibeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeVibeScript}" "$@"\n`);
    fs.chmodSync(fakeVibeBin, 0o755);
  }

  // Interactive session test with fake vibe-acp
  {
    const pluginDir = path.join(rootDir, "plugins/mistral-vibe");
    const adapter = spawn(process.execPath, ["adapter.mjs"], {
      cwd: pluginDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        VIBE_HOME: vibeHomeDir,
        VIBE_ACP_BIN: fakeVibeBin,
        FAKE_VIBE_STATE: fakeVibeStatePath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
    const pending = new Map();
    const updates = [];
    const permRequests = [];
    let nextId = 1;

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.method === "session/update") {
        updates.push(msg.params);
        return;
      }
      if (msg.method === "session/request_permission") {
        permRequests.push(msg);
        const optionId = permRequests.length === 1 ? "allow_once" : "reject_once";
        adapter.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId } },
          }) + "\n",
        );
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const vInit = await rpc("initialize", { protocolVersion: "1.0" });
      assert.equal(vInit.result?.protocolVersion, "1.0");
      assert.equal(vInit.result?.capabilities?.approvals, true);

      const vProbe = await rpc("agenthub/probe", {});
      assert.equal(vProbe.result?.available, true);
      assert.equal(vProbe.result?.binary_path, fakeVibeBin);
      assert.equal(vProbe.result?.version, "vibe-acp 3.2.9");

      const vModels = await rpc("agenthub/models", {});
      assert.equal(vModels.result?.models?.length, 2);
      assert.equal(vModels.result?.models?.[0]?.id, "devstral-2");
      assert.equal(vModels.result?.models?.[1]?.id, "mistral-large-4-0");

      const vDisc = await rpc("agenthub/discover", {});
      assert.equal(vDisc.result?.sessions?.length, 1);
      assert.equal(vDisc.result?.sessions?.[0]?.id, "vibe_sess_vibe_001");
      assert.equal(vDisc.result?.sessions?.[0]?.cwd, "/tmp/vibeproj");
      assert.equal(vDisc.result?.sessions?.[0]?.title, "Refactor parser");
      assert.equal(vDisc.result?.sessions?.[0]?.model, "devstral-2");
      assert.equal(vDisc.result?.sessions?.[0]?.total_tokens, 280);

      const vHist = await rpc("agenthub/history", { sessionId: "vibe_sess_vibe_001" });
      assert.equal(vHist.result?.items?.length, 4);
      assert.equal(vHist.result?.items?.[0]?.type, "userMessage");
      assert.equal(vHist.result?.items?.[1]?.type, "thinking");
      assert.equal(vHist.result?.items?.[2]?.type, "commandExecution");
      assert.equal(vHist.result?.items?.[2]?.output, "file contents");
      assert.equal(vHist.result?.items?.[3]?.type, "agentMessage");

      // Path traversal & invalid sessionId rejection (-32602)
      for (const badId of ["vibe_../../../outside-vibe", "../outside-vibe", "vibe_-flag"]) {
        const hErr = await rpc("agenthub/history", { sessionId: badId });
        assert.equal(hErr.error?.code, -32602);
        const lErr = await rpc("session/load", { sessionId: badId });
        assert.equal(lErr.error?.code, -32602);
        const pErr = await rpc("session/prompt", { sessionId: badId, prompt: [{ text: "x" }] });
        assert.equal(pErr.error?.code, -32602);
      }
      if (vibeSymlinkCreated) {
        const symHist = await rpc("agenthub/history", { sessionId: "vibe_vibe_sym_escape" });
        assert.deepEqual(symHist.result?.items, []);
      }

      // session/new + initial model via session/set_config_option
      const vNew = await rpc("session/new", {
        cwd: tmpHome,
        mcpServers: [],
        _meta: { model: "devstral-2" },
      });
      assert.equal(vNew.result?.sessionId, "vibe_native_vibe_99");

      // Turn 1: streaming + tool_call + permission allow_once + usage_update
      const turn1 = await rpc("session/prompt", {
        sessionId: "vibe_native_vibe_99",
        prompt: [{ type: "text", text: "run turn 1" }],
      });
      assert.equal(turn1.result?.stopReason, "end_turn");

      // Turn 2: model switch via _meta.model + permission reject_once
      const turn2 = await rpc("session/prompt", {
        sessionId: "vibe_native_vibe_99",
        prompt: [{ type: "text", text: "run turn 2" }],
        _meta: { model: "mistral-large-4-0" },
      });
      assert.equal(turn2.result?.stopReason, "end_turn");

      // session/cancel notification forwarding
      adapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "vibe_native_vibe_99" },
        }) + "\n",
      );
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(permRequests.length, 2);
      assert.equal(permRequests[0].params.sessionId, "vibe_native_vibe_99");
      assert.equal(permRequests[1].params.sessionId, "vibe_native_vibe_99");
      assert.ok(updates.every((u) => u.sessionId === "vibe_native_vibe_99"));
      const updateKinds = updates.map((u) => u.update?.sessionUpdate);
      assert.ok(updateKinds.includes("agent_thought_chunk"));
      assert.ok(updateKinds.includes("tool_call"));
      assert.ok(updateKinds.includes("tool_call_update"));
      assert.ok(updateKinds.includes("agent_message_chunk"));
      assert.ok(updateKinds.includes("usage_update"));

      const childState = JSON.parse(fs.readFileSync(fakeVibeStatePath, "utf8"));
      assert.strictEqual(childState.initProtocolVersion, 1);
      assert.deepEqual(childState.setConfigCalls, [
        { sessionId: "native_vibe_99", configId: "model", value: "devstral-2" },
        { sessionId: "native_vibe_99", configId: "model", value: "mistral-large-4-0" },
      ]);
      assert.equal(childState.permissionDecisions[0].resp.result.outcome.optionId, "allow_once");
      assert.equal(childState.permissionDecisions[1].resp.result.outcome.optionId, "reject_once");
      assert.deepEqual(childState.cancelledSessions, ["native_vibe_99"]);
    } finally {
      adapter.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          adapter.kill("SIGKILL");
          resolve();
        }, 3000);
        adapter.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  // 4c. Child process reaping test (SIGTERM-ignoring fake child escalated to SIGKILL)
  if (process.platform !== "win32") {
    const stubbornPidPath = path.join(tmpHome, "stubborn-vibe.pid");
    const stubbornScript = path.join(fakeVibeDir, "stubborn-vibe-acp.mjs");
    fs.writeFileSync(
      stubbornScript,
      `import fs from "node:fs";
import readline from "node:readline";

process.on("SIGTERM", () => {
  // Intentionally ignore SIGTERM to test SIGKILL escalation
});
fs.writeFileSync(process.env.STUBBORN_PID_FILE, String(process.pid));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "stubborn_1" } });
  }
});
setInterval(() => {}, 10000);
`,
    );
    const stubbornBin = path.join(fakeVibeDir, "stubborn-vibe-acp");
    fs.writeFileSync(stubbornBin, `#!/bin/sh\nexec "${process.execPath}" "${stubbornScript}" "$@"\n`);
    fs.chmodSync(stubbornBin, 0o755);

    const adapter = spawn(process.execPath, ["adapter.mjs"], {
      cwd: path.join(rootDir, "plugins/mistral-vibe"),
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        VIBE_HOME: vibeHomeDir,
        VIBE_ACP_BIN: stubbornBin,
        STUBBORN_PID_FILE: stubbornPidPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
    const waitResp = new Promise((resolve) => {
      rl.on("line", (line) => {
        const t = line.trim();
        if (!t.startsWith("{")) return;
        const msg = JSON.parse(t);
        if (msg.id === 1) resolve(msg);
      });
    });
    adapter.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: tmpHome } }) + "\n",
    );
    const newResp = await waitResp;
    assert.equal(newResp.result?.sessionId, "vibe_stubborn_1");
    const stubbornPid = Number(fs.readFileSync(stubbornPidPath, "utf8").trim());
    assert.ok(Number.isInteger(stubbornPid) && stubbornPid > 0);

    const startedReap = Date.now();
    const exitCode = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        adapter.kill("SIGKILL");
        resolve(-1);
      }, 5000);
      adapter.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      adapter.stdin.end();
    });
    const elapsedMs = Date.now() - startedReap;
    assert.equal(exitCode, 0);
    assert.ok(elapsedMs >= 1300, `Expected SIGTERM grace window before SIGKILL, got ${elapsedMs}ms`);
    let stillAlive = false;
    try {
      process.kill(stubbornPid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false, `Stubborn child PID ${stubbornPid} was not reaped`);
  }

  // 4d. Child stderr sanitization & exit-reason distinction regression tests
  {
    const syntheticEmail = "alice.synthetic@example.invalid";
    const syntheticNote = "PRIVATE_NOTE_SYNTHETIC_9F3A";
    const leakyScript = path.join(fakeVibeDir, "leaky-vibe-acp.mjs");
    fs.writeFileSync(
      leakyScript,
      `import readline from "node:readline";

const email = ${JSON.stringify(syntheticEmail)};
const note = ${JSON.stringify(syntheticNote)};
const mode = process.env.LEAKY_MODE || "exit_1";

if (process.argv.includes("--version")) {
  process.stderr.write(\`diag user=\${email} note=\${note}\\n\`);
  if (mode === "probe_ok_stderr") {
    process.exit(0);
  }
  process.stdout.write(\`stdout_diag user=\${email} note=\${note}\\n\`);
  process.exit(2);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    process.stderr.write(\`fatal user=\${email} private_note=\${note}\\n\`);
    if (mode === "signal_term" && process.platform !== "win32") {
      process.kill(process.pid, "SIGTERM");
      return;
    }
    process.exit(1);
  }
});
`,
    );
    const leakyBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "leaky-vibe-acp.cmd")
        : path.join(fakeVibeDir, "leaky-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(leakyBin, `@echo off\r\n"${process.execPath}" "${leakyScript}" %*\r\n`);
    } else {
      fs.writeFileSync(leakyBin, `#!/bin/sh\nexec "${process.execPath}" "${leakyScript}" "$@"\n`);
      fs.chmodSync(leakyBin, 0o755);
    }

    const runLeakyRpc = async (mode, method, params = {}) => {
      const adapter = spawn(process.execPath, ["adapter.mjs"], {
        cwd: path.join(rootDir, "plugins/mistral-vibe"),
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          VIBE_HOME: vibeHomeDir,
          VIBE_ACP_BIN: leakyBin,
          LEAKY_MODE: mode,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
      const waitResp = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method} (${mode})`)), 5000);
        rl.on("line", (line) => {
          const t = line.trim();
          if (!t.startsWith("{")) return;
          const msg = JSON.parse(t);
          if (msg.id === 1) {
            clearTimeout(timer);
            resolve(msg);
          }
        });
      });
      try {
        adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
        return await waitResp;
      } finally {
        adapter.stdin.end();
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            adapter.kill("SIGKILL");
            resolve();
          }, 3000);
          adapter.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    };

    const probeFail = await runLeakyRpc("probe_fail", "agenthub/probe");
    assert.equal(probeFail.result?.available, false);
    assert.match(probeFail.result?.error || "", /category=probe_exit/);
    assert.match(probeFail.result?.error || "", /code=2/);
    assert.ok(!JSON.stringify(probeFail).includes(syntheticEmail));
    assert.ok(!JSON.stringify(probeFail).includes(syntheticNote));

    const probeOkStderr = await runLeakyRpc("probe_ok_stderr", "agenthub/probe");
    assert.equal(probeOkStderr.result?.available, true);
    assert.equal(probeOkStderr.result?.version, null);
    assert.ok(!JSON.stringify(probeOkStderr).includes(syntheticEmail));
    assert.ok(!JSON.stringify(probeOkStderr).includes(syntheticNote));

    const exitResp = await runLeakyRpc("exit_1", "session/new", { cwd: tmpHome });
    assert.equal(exitResp.error?.code, -32000);
    assert.match(exitResp.error?.message || "", /category=process_exit/);
    assert.match(exitResp.error?.message || "", /code=1/);
    assert.ok(!JSON.stringify(exitResp).includes(syntheticEmail));
    assert.ok(!JSON.stringify(exitResp).includes(syntheticNote));

    if (process.platform !== "win32") {
      const sigResp = await runLeakyRpc("signal_term", "session/new", { cwd: tmpHome });
      assert.equal(sigResp.error?.code, -32000);
      assert.match(sigResp.error?.message || "", /category=process_signal/);
      assert.match(sigResp.error?.message || "", /signal=SIGTERM/);
      assert.notEqual(sigResp.error?.message, exitResp.error?.message);
      assert.ok(!JSON.stringify(sigResp).includes(syntheticEmail));
      assert.ok(!JSON.stringify(sigResp).includes(syntheticNote));
    }
  }

  // 4e. Delayed preparation cancellation regression test (cancel during session/set_config_option)
  {
    const delayedStatePath = path.join(tmpHome, "delayed-vibe-state.json");
    const delayedScript = path.join(fakeVibeDir, "delayed-vibe-acp.mjs");
    fs.writeFileSync(
      delayedScript,
      `import fs from "node:fs";
import readline from "node:readline";

const stateFile = process.env.DELAYED_VIBE_STATE;
const state = {
  setConfigReceived: false,
  promptHeld: false,
  promptCount: 0,
  cancelledSessions: [],
};
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
save();

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let heldSetConfig = null;
let heldPrompt = null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "delayed_sess_1" } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    state.setConfigReceived = true;
    save();
    heldSetConfig = msg;
    return;
  }
  if (msg.method === "session/cancel") {
    state.cancelledSessions.push(msg.params?.sessionId || "");
    save();
    if (heldSetConfig) {
      const pendingCfg = heldSetConfig;
      heldSetConfig = null;
      send({ jsonrpc: "2.0", id: pendingCfg.id, result: {} });
    }
    if (heldPrompt) {
      const pendingPrompt = heldPrompt;
      heldPrompt = null;
      send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    state.promptCount += 1;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "hold_prompt") {
      state.promptHeld = true;
      save();
      heldPrompt = msg;
      return;
    }
    save();
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const delayedBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "delayed-vibe-acp.cmd")
        : path.join(fakeVibeDir, "delayed-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(delayedBin, `@echo off\r\n"${process.execPath}" "${delayedScript}" %*\r\n`);
    } else {
      fs.writeFileSync(delayedBin, `#!/bin/sh\nexec "${process.execPath}" "${delayedScript}" "$@"\n`);
      fs.chmodSync(delayedBin, 0o755);
    }

    const adapter = spawn(process.execPath, ["adapter.mjs"], {
      cwd: path.join(rootDir, "plugins/mistral-vibe"),
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        VIBE_HOME: vibeHomeDir,
        VIBE_ACP_BIN: delayedBin,
        DELAYED_VIBE_STATE: delayedStatePath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
    const pending = new Map();
    let nextId = 1;
    rl.on("line", (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout waiting for ${method} (id=${id})`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    const waitForState = async (predicate, label) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (fs.existsSync(delayedStatePath)) {
          try {
            const st = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
            if (predicate(st)) return st;
          } catch {
            // retry on partial write
          }
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for delayed vibe state: ${label}`);
    };

    try {
      const newResp = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
      assert.equal(newResp.result?.sessionId, "vibe_delayed_sess_1");

      // Turn 1: switch model via _meta.model, cancel while session/set_config_option is held
      const cancelledTurnPromise = rpc("session/prompt", {
        sessionId: "vibe_delayed_sess_1",
        prompt: [{ type: "text", text: "should not dispatch" }],
        _meta: { model: "mistral-large-4-0" },
      });
      await waitForState((st) => st.setConfigReceived === true, "setConfigReceived");

      adapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "vibe_delayed_sess_1" },
        }) + "\n",
      );

      const cancelledTurnResp = await cancelledTurnPromise;
      assert.equal(cancelledTurnResp.result?.stopReason, "cancelled");
      const stateAfterCancel = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
      assert.equal(stateAfterCancel.promptCount, 0);
      assert.deepEqual(stateAfterCancel.cancelledSessions, ["delayed_sess_1"]);

      // Turn 2: subsequent turn on the same session completes normally
      const nextTurnResp = await rpc("session/prompt", {
        sessionId: "vibe_delayed_sess_1",
        prompt: [{ type: "text", text: "normal next turn" }],
      });
      assert.equal(nextTurnResp.result?.stopReason, "end_turn");
      const stateAfterNext = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
      assert.equal(stateAfterNext.promptCount, 1);

      // Turn 3: already-dispatched prompt still forwards session/cancel to child
      const inflightPromptPromise = rpc("session/prompt", {
        sessionId: "vibe_delayed_sess_1",
        prompt: [{ type: "text", text: "hold_prompt" }],
      });
      await waitForState((st) => st.promptHeld === true, "promptHeld");
      adapter.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "vibe_delayed_sess_1" },
        }) + "\n",
      );
      const inflightResp = await inflightPromptPromise;
      assert.equal(inflightResp.result?.stopReason, "cancelled");
      const finalState = JSON.parse(fs.readFileSync(delayedStatePath, "utf8"));
      assert.equal(finalState.promptCount, 2);
      assert.deepEqual(finalState.cancelledSessions, ["delayed_sess_1", "delayed_sess_1"]);
    } finally {
      adapter.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          adapter.kill("SIGKILL");
          resolve();
        }, 3000);
        adapter.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
  // 4f. Hardening tests: inspectVibeBinary overrides, probe/RPC/prompt timeouts, stderr classification & recovery
  {
    const adapterMod = await import(
      pathToFileURL(path.join(rootDir, "plugins/mistral-vibe/adapter.mjs")).href
    );
    assert.equal(typeof adapterMod.inspectVibeBinary, "function");

    const missingPath = path.join(tmpHome, "nonexistent-vibe-acp-bin");
    const missingCheck = adapterMod.inspectVibeBinary({ VIBE_ACP_BIN: missingPath, PATH: "" });
    assert.equal(missingCheck.binary, null);
    assert.match(missingCheck.error || "", /VIBE_ACP_BIN/);
    assert.match(missingCheck.error || "", /does not exist/i);

    const [missingOverrideProbe] = await callAdapter(
      path.join(rootDir, "plugins/mistral-vibe"),
      {
        HOME: vibeEmptyHome,
        USERPROFILE: vibeEmptyHome,
        VIBE_HOME: path.join(vibeEmptyHome, ".vibe"),
        VIBE_ACP_BIN: missingPath,
        PATH: "",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(missingOverrideProbe.available, false);
    assert.equal(missingOverrideProbe.binary_path, null);
    assert.match(missingOverrideProbe.error || "", /VIBE_ACP_BIN/);
    assert.match(missingOverrideProbe.error || "", /does not exist/i);

    const dirOverride = path.join(tmpHome, "vibe-dir-override");
    fs.mkdirSync(dirOverride, { recursive: true });
    const dirCheck = adapterMod.inspectVibeBinary({ VIBE_ACP_BIN: dirOverride, PATH: "" });
    assert.equal(dirCheck.binary, null);
    assert.match(dirCheck.error || "", /VIBE_ACP_BIN/);
    assert.match(dirCheck.error || "", /directory/i);

    const [dirOverrideProbe] = await callAdapter(
      path.join(rootDir, "plugins/mistral-vibe"),
      {
        HOME: vibeEmptyHome,
        USERPROFILE: vibeEmptyHome,
        VIBE_HOME: path.join(vibeEmptyHome, ".vibe"),
        VIBE_ACP_BIN: dirOverride,
        PATH: "",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(dirOverrideProbe.available, false);
    assert.equal(dirOverrideProbe.binary_path, null);
    assert.match(dirOverrideProbe.error || "", /VIBE_ACP_BIN/);
    assert.match(dirOverrideProbe.error || "", /directory/i);

    if (process.platform !== "win32") {
      const nonExecFile = path.join(tmpHome, "vibe-acp-nonexec");
      fs.writeFileSync(nonExecFile, "#!/bin/sh\necho 1.0.0\n");
      fs.chmodSync(nonExecFile, 0o644);
      const eaccesCheck = adapterMod.inspectVibeBinary({ VIBE_ACP_BIN: nonExecFile, PATH: "" });
      assert.equal(eaccesCheck.binary, null);
      assert.match(eaccesCheck.error || "", /VIBE_ACP_BIN/);
      assert.match(eaccesCheck.error || "", /EACCES/);

      const [eaccesProbe] = await callAdapter(
        path.join(rootDir, "plugins/mistral-vibe"),
        {
          HOME: vibeEmptyHome,
          USERPROFILE: vibeEmptyHome,
          VIBE_HOME: path.join(vibeEmptyHome, ".vibe"),
          VIBE_ACP_BIN: nonExecFile,
          PATH: "",
        },
        [["agenthub/probe", {}]],
      );
      assert.equal(eaccesProbe.available, false);
      assert.equal(eaccesProbe.binary_path, null);
      assert.match(eaccesProbe.error || "", /VIBE_ACP_BIN/);
      assert.match(eaccesProbe.error || "", /EACCES/);
    }

    // Probe timeout and invalid-timeout fallback
    const slowProbeScript = path.join(fakeVibeDir, "slow-probe-vibe-acp.mjs");
    fs.writeFileSync(
      slowProbeScript,
      `if (process.argv.includes("--version")) {
  process.on("SIGTERM", () => {});
  setTimeout(() => {
    process.stdout.write("vibe-acp 3.2.9\\n");
    process.exit(0);
  }, 5000);
}
`,
    );
    const slowProbeBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "slow-probe-vibe-acp.cmd")
        : path.join(fakeVibeDir, "slow-probe-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(slowProbeBin, `@echo off\r\n"${process.execPath}" "${slowProbeScript}" %*\r\n`);
    } else {
      fs.writeFileSync(slowProbeBin, `#!/bin/sh\nexec "${process.execPath}" "${slowProbeScript}" "$@"\n`);
      fs.chmodSync(slowProbeBin, 0o755);
    }

    const probeStartedAt = Date.now();
    const [probeTimeoutRes] = await callAdapter(
      path.join(rootDir, "plugins/mistral-vibe"),
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        VIBE_HOME: vibeHomeDir,
        VIBE_ACP_BIN: slowProbeBin,
        VIBE_PROBE_TIMEOUT_MS: "150",
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(probeTimeoutRes.available, false);
    assert.equal(probeTimeoutRes.binary_path, slowProbeBin);
    assert.match(probeTimeoutRes.error || "", /category=probe_timeout/);
    assert.ok(Date.now() - probeStartedAt < 4500, "a probe ignoring SIGTERM must be killed before its 5s sleep completes");

    for (const invalidVal of ["0", "-50", "not-a-number", "", "0.5", "2147483648"]) {
      const [fallbackProbeRes] = await callAdapter(
        path.join(rootDir, "plugins/mistral-vibe"),
        {
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          VIBE_HOME: vibeHomeDir,
          VIBE_ACP_BIN: fakeVibeBin,
          VIBE_PROBE_TIMEOUT_MS: invalidVal,
          VIBE_REQUEST_TIMEOUT_MS: invalidVal,
          VIBE_PROMPT_TIMEOUT_MS: invalidVal,
        },
        [["agenthub/probe", {}]],
      );
      assert.equal(fallbackProbeRes.available, true);
      assert.equal(fallbackProbeRes.version, "vibe-acp 3.2.9");
    }

    // 401 auth vs generic stderr exit classification with canary non-leak assertions
    const authCanaryToken = "CANARY_MISTRAL_KEY_401_SECRET";
    const genericCanaryNote = "CANARY_GENERIC_ERR_9B7C";
    const classifyScript = path.join(fakeVibeDir, "classify-vibe-acp.mjs");
    fs.writeFileSync(
      classifyScript,
      `import readline from "node:readline";
const mode = process.env.CLASSIFY_MODE || "generic";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    if (mode === "auth_401") {
      process.stderr.write("HTTP 401 Unauthorized: invalid MISTRAL_API_KEY token=${authCanaryToken}\\n");
    } else {
      process.stderr.write("unexpected internal failure detail=${genericCanaryNote}\\n");
    }
    process.exit(1);
  }
});
`,
    );
    const classifyBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "classify-vibe-acp.cmd")
        : path.join(fakeVibeDir, "classify-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(classifyBin, `@echo off\r\n"${process.execPath}" "${classifyScript}" %*\r\n`);
    } else {
      fs.writeFileSync(classifyBin, `#!/bin/sh\nexec "${process.execPath}" "${classifyScript}" "$@"\n`);
      fs.chmodSync(classifyBin, 0o755);
    }

    const runSingleRpc = async (envExtra, method, params = {}) => {
      const adapter = spawn(process.execPath, ["adapter.mjs"], {
        cwd: path.join(rootDir, "plugins/mistral-vibe"),
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          VIBE_HOME: vibeHomeDir,
          ...envExtra,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
      const waitResp = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
        rl.on("line", (line) => {
          const t = line.trim();
          if (!t.startsWith("{")) return;
          const msg = JSON.parse(t);
          if (msg.id === 1) {
            clearTimeout(timer);
            resolve(msg);
          }
        });
      });
      try {
        adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
        return await waitResp;
      } finally {
        adapter.stdin.end();
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            adapter.kill("SIGKILL");
            resolve();
          }, 3000);
          adapter.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    };

    const authExitResp = await runSingleRpc(
      { VIBE_ACP_BIN: classifyBin, CLASSIFY_MODE: "auth_401" },
      "session/new",
      { cwd: tmpHome },
    );
    assert.equal(authExitResp.error?.code, -32000);
    assert.match(authExitResp.error?.message || "", /category=process_exit/);
    assert.match(authExitResp.error?.message || "", /code=1/);
    assert.match(authExitResp.error?.message || "", /authentication error/i);
    assert.ok(!JSON.stringify(authExitResp).includes(authCanaryToken));

    const genericExitResp = await runSingleRpc(
      { VIBE_ACP_BIN: classifyBin, CLASSIFY_MODE: "generic" },
      "session/new",
      { cwd: tmpHome },
    );
    assert.equal(genericExitResp.error?.code, -32000);
    assert.match(genericExitResp.error?.message || "", /category=process_exit/);
    assert.match(genericExitResp.error?.message || "", /code=1/);
    assert.match(genericExitResp.error?.message || "", /process exit error/i);
    assert.notEqual(authExitResp.error?.message, genericExitResp.error?.message);
    assert.ok(!JSON.stringify(genericExitResp).includes(genericCanaryNote));

    // VIBE_REQUEST_TIMEOUT_MS with initialize timeout & recovery
    const initTimeoutStatePath = path.join(tmpHome, "init-timeout-vibe-state.json");
    const initTimeoutScript = path.join(fakeVibeDir, "init-timeout-vibe-acp.mjs");
    fs.writeFileSync(
      initTimeoutScript,
      `import fs from "node:fs";
import readline from "node:readline";

const stateFile = process.env.INIT_TIMEOUT_STATE;
let state = { spawns: 0 };
try {
  if (fs.existsSync(stateFile)) {
    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  }
} catch {}
state.spawns += 1;
const mySpawn = state.spawns;
if (mySpawn === 1) {
  process.on("SIGTERM", () => {});
  state.firstPid = process.pid;
}
fs.writeFileSync(stateFile, JSON.stringify(state));

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    if (mySpawn === 1) {
      // Intentionally hang first initialize to trigger timeout and recovery
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered_sess_1" } });
  }
});
`,
    );
    const initTimeoutBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "init-timeout-vibe-acp.cmd")
        : path.join(fakeVibeDir, "init-timeout-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(initTimeoutBin, `@echo off\r\n"${process.execPath}" "${initTimeoutScript}" %*\r\n`);
    } else {
      fs.writeFileSync(initTimeoutBin, `#!/bin/sh\nexec "${process.execPath}" "${initTimeoutScript}" "$@"\n`);
      fs.chmodSync(initTimeoutBin, 0o755);
    }

    {
      const adapter = spawn(process.execPath, ["adapter.mjs"], {
        cwd: path.join(rootDir, "plugins/mistral-vibe"),
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          VIBE_HOME: vibeHomeDir,
          VIBE_ACP_BIN: initTimeoutBin,
          INIT_TIMEOUT_STATE: initTimeoutStatePath,
          VIBE_REQUEST_TIMEOUT_MS: "500",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
      const pending = new Map();
      let nextId = 1;
      rl.on("line", (line) => {
        const t = line.trim();
        if (!t.startsWith("{")) return;
        const msg = JSON.parse(t);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          p.resolve(msg);
        }
      });
      const rpc = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`Timeout waiting for ${method} (id=${id})`));
          }, 5000);
          pending.set(id, {
            resolve: (msg) => {
              clearTimeout(timer);
              resolve(msg);
            },
          });
          adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      try {
        const firstTry = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
        assert.equal(firstTry.error?.code, -32000);
        assert.match(firstTry.error?.message || "", /initialize/);
        assert.match(firstTry.error?.message || "", /timed out/i);

        const secondTry = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
        assert.equal(secondTry.result?.sessionId, "vibe_recovered_sess_1");

        const st = JSON.parse(fs.readFileSync(initTimeoutStatePath, "utf8"));
        assert.equal(st.spawns, 2);
        assert.throws(() => process.kill(st.firstPid, 0), { code: "ESRCH" });
      } finally {
        adapter.stdin.end();
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            adapter.kill("SIGKILL");
            resolve();
          }, 3000);
          adapter.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }

    // VIBE_PROMPT_TIMEOUT_MS with session/cancel forwarding
    const promptTimeoutStatePath = path.join(tmpHome, "prompt-timeout-vibe-state.json");
    const promptTimeoutScript = path.join(fakeVibeDir, "prompt-timeout-vibe-acp.mjs");
    fs.writeFileSync(
      promptTimeoutScript,
      `import fs from "node:fs";
import readline from "node:readline";

const stateFile = process.env.PROMPT_TIMEOUT_STATE;
const state = { cancelledSessions: [] };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
save();

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t.startsWith("{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "prompt_timeout_sess_1" } });
  } else if (msg.method === "session/cancel") {
    state.cancelledSessions.push(msg.params?.sessionId || null);
    save();
  } else if (msg.method === "session/prompt") {
    // Intentionally hang prompt to trigger VIBE_PROMPT_TIMEOUT_MS
  }
});
`,
    );
    const promptTimeoutBin =
      process.platform === "win32"
        ? path.join(fakeVibeDir, "prompt-timeout-vibe-acp.cmd")
        : path.join(fakeVibeDir, "prompt-timeout-vibe-acp");
    if (process.platform === "win32") {
      fs.writeFileSync(promptTimeoutBin, `@echo off\r\n"${process.execPath}" "${promptTimeoutScript}" %*\r\n`);
    } else {
      fs.writeFileSync(promptTimeoutBin, `#!/bin/sh\nexec "${process.execPath}" "${promptTimeoutScript}" "$@"\n`);
      fs.chmodSync(promptTimeoutBin, 0o755);
    }

    {
      const adapter = spawn(process.execPath, ["adapter.mjs"], {
        cwd: path.join(rootDir, "plugins/mistral-vibe"),
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          VIBE_HOME: vibeHomeDir,
          VIBE_ACP_BIN: promptTimeoutBin,
          PROMPT_TIMEOUT_STATE: promptTimeoutStatePath,
          VIBE_PROMPT_TIMEOUT_MS: "150",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = readline.createInterface({ input: adapter.stdout, crlfDelay: Infinity });
      const pending = new Map();
      let nextId = 1;
      rl.on("line", (line) => {
        const t = line.trim();
        if (!t.startsWith("{")) return;
        const msg = JSON.parse(t);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          p.resolve(msg);
        }
      });
      const rpc = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`Timeout waiting for ${method} (id=${id})`));
          }, 5000);
          pending.set(id, {
            resolve: (msg) => {
              clearTimeout(timer);
              resolve(msg);
            },
          });
          adapter.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      try {
        const created = await rpc("session/new", { cwd: tmpHome, mcpServers: [] });
        assert.equal(created.result?.sessionId, "vibe_prompt_timeout_sess_1");

        const timedOutPrompt = await rpc("session/prompt", {
          sessionId: "vibe_prompt_timeout_sess_1",
          prompt: [{ type: "text", text: "hang forever" }],
        });
        assert.equal(timedOutPrompt.error?.code, -32000);
        assert.match(timedOutPrompt.error?.message || "", /session\/prompt/);
        assert.match(timedOutPrompt.error?.message || "", /timed out/i);

        const deadline = Date.now() + 2000;
        let cancelled = [];
        while (Date.now() < deadline) {
          try {
            const st = JSON.parse(fs.readFileSync(promptTimeoutStatePath, "utf8"));
            if (Array.isArray(st.cancelledSessions) && st.cancelledSessions.length > 0) {
              cancelled = st.cancelledSessions;
              break;
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.deepEqual(cancelled, ["prompt_timeout_sess_1"]);
      } finally {
        adapter.stdin.end();
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            adapter.kill("SIGKILL");
            resolve();
          }, 3000);
          adapter.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
  }
  console.log("PASS: mistral_vibe ACP plugin fixture, security & reaping tests");
}
