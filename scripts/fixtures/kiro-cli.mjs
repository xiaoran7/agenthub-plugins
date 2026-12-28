#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--version")) {
  const versionMode = process.env.FAKE_KIRO_VERSION_MODE || "v3";
  const canary = process.env.FAKE_KIRO_STDERR_CANARY || "";
  if (versionMode === "noisy") {
    process.stdout.write(`diagnostic ${canary}\n`);
    process.exit(0);
  }
  if (versionMode === "v2") {
    process.stdout.write("kiro-cli 2.1.0\n");
    process.exit(0);
  }
  if (versionMode === "exit_auth") {
    process.stderr.write(`Error: Unauthenticated - please sign in ${canary}\n`);
    process.exit(2);
  }
  if (versionMode === "exit_generic") {
    process.stderr.write(`Fatal internal trace ${canary}\n`);
    process.exit(1);
  }
  if (versionMode === "signal") {
    process.stderr.write(`Crashed with secret ${canary}\n`);
    process.kill(process.pid, "SIGKILL");
  }
  if (versionMode === "hang") {
    process.on("SIGTERM", () => {
      // Deliberately ignore SIGTERM to verify SIGKILL probe termination
    });
    setInterval(() => {}, 10_000);
    // Keep process alive until killed
  } else {
    process.stdout.write("kiro-cli 3.14.0\n");
    process.exit(0);
  }
}

const logPath = process.env.FAKE_KIRO_LOG || "";
if (logPath) {
  fs.writeFileSync(logPath, JSON.stringify({ argv: cliArgs }), "utf8");
}
const eventsLogPath = process.env.FAKE_KIRO_EVENTS_LOG || "";
function logEvent(method, sessionId = null) {
  if (!eventsLogPath) return;
  fs.appendFileSync(eventsLogPath, JSON.stringify({ method, sessionId }) + "\n", "utf8");
}

const mode = process.env.FAKE_KIRO_MODE || "v3";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReqId = 1;
const pendingClient = new Map();
const activePrompts = new Map();
const turnCounts = new Map();
let setModelCalled = false;
let setConfigCalls = [];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function makeConfigOptions(currentModel = "claude-sonnet-3.7") {
  return [
    {
      id: "model",
      category: "model",
      name: "Model",
      currentValue: currentModel,
      options: [
        { value: "claude-sonnet-3.7", name: "Claude Sonnet 3.7" },
        { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
      ],
    },
  ];
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingClient.get(String(msg.id));
    if (p) {
      pendingClient.delete(String(msg.id));
      p(msg);
    }
    return;
  }

  if (msg.method) {
    logEvent(msg.method, msg.params?.sessionId || null);
  }

  if (msg.method === "session/cancel") {
    const sid = String(msg.params?.sessionId || "");
    const active = activePrompts.get(sid);
    if (active) {
      activePrompts.delete(sid);
      clearTimeout(active.timer);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_cancel_1",
            title: "long_command",
            status: "failed",
            _meta: { kiro: { failureReason: "cancelled" } },
          },
        },
      });
      send({ jsonrpc: "2.0", id: active.reqId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (mode === "v2") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "kiro-cli", version: "2.1.0" },
          agentCapabilities: { loadSession: false },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "kiro-cli", version: "3.14.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} },
          _meta: {
            kiro: {
              engine: "v3",
              extensionMethods: ["kiro.dev/commands/execute", "kiro.dev/metadata"],
            },
          },
        },
      },
    });
    return;
  }

  if (mode === "signed_out") {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Not authenticated: please sign in" } });
    return;
  }

  if (mode === "untrusted_reject" && method === "session/new") {
    if (process.env.FAKE_KIRO_STDERR_CANARY) {
      process.stderr.write(`unrelated debug token=${process.env.FAKE_KIRO_STDERR_CANARY}\n`);
    }
    process.stderr.write("workspace-trust: remote session and .kiro/settings/cli.json blocked in untrusted workspace\n");
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: "Remote sessions are disabled in untrusted workspaces" },
    });
    return;
  }

  if (mode === "stall_new_once" && method === "session/new") {
    const markerPath = process.env.FAKE_KIRO_STALL_MARKER || "";
    if (markerPath && !fs.existsSync(markerPath)) {
      fs.writeFileSync(markerPath, String(process.pid), "utf8");
      process.on("SIGTERM", () => {
        // Ignore SIGTERM so adapter must escalate to SIGKILL
      });
      return;
    }
  }

  if (method === "session/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessions: [
          {
            sessionId: "sess_v3_alpha",
            cwd: "/tmp/kiro-proj",
            title: "Refactor auth",
            model: "claude-sonnet-4",
            updatedAt: "2026-12-22T10:00:00.000Z",
          },
        ],
      },
    });
    return;
  }

  if (method === "session/new") {
    const sid = "sess_v3_live_" + nextReqId++;
    turnCounts.set(sid, 0);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: sid,
        configOptions: makeConfigOptions("claude-sonnet-3.7"),
        _meta: {
          kiro: {
            receivedModelId: params._meta?.kiro?.modelId || null,
            setModelCalled,
          },
        },
      },
    });
    return;
  }

  if (method === "session/set_model") {
    setModelCalled = true;
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "session/set_model removed in V3" } });
    return;
  }

  if (method === "session/set_config_option") {
    setConfigCalls.push(params);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: makeConfigOptions(String(params.value || "claude-sonnet-4")),
      },
    });
    return;
  }

  if (method === "session/load") {
    const sid = String(params.sessionId || "");
    const delayMs = Number(process.env.FAKE_KIRO_LOAD_DELAY_MS || "0");
    const emitAndReply = () => {
      if (process.env.FAKE_KIRO_HISTORY_TEXT) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: process.env.FAKE_KIRO_HISTORY_TEXT } },
          },
        });
      } else if (process.env.FAKE_KIRO_SINGLE_HISTORY_ITEM === "1") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "delayed history item" } },
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello kiro" } },
          },
        });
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
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "hist_tc_1",
              title: "git status",
              status: "completed",
              content: "clean",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi from v3" } },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId: sid,
          cwd: params.cwd,
          mcpServersCount: Array.isArray(params.mcpServers) ? params.mcpServers.length : -1,
          configOptions: makeConfigOptions("claude-sonnet-4"),
        },
      });
    };
    if (Number.isFinite(delayMs) && delayMs > 0) {
      setTimeout(emitAndReply, delayMs);
    } else {
      emitAndReply();
    }
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const text = Array.isArray(params.prompt)
      ? params.prompt.map((p) => p?.text || "").join(" ")
      : String(params.prompt || "");

    if (text === "TRIGGER_CRASH") {
      if (process.env.FAKE_KIRO_STDERR_CANARY) {
        process.stderr.write(`panic details ${process.env.FAKE_KIRO_STDERR_CANARY}\n`);
      }
      process.exit(1);
    }

    if (text === "TRIGGER_EXIT_AUTH") {
      process.stderr.write(`Unauthenticated: SSO session expired ${process.env.FAKE_KIRO_STDERR_CANARY || ""}\n`);
      process.exit(2);
    }

    if (text === "TRIGGER_EXIT_PERMISSION") {
      process.stderr.write(`EACCES: permission denied ${process.env.FAKE_KIRO_STDERR_CANARY || ""}\n`);
      process.exit(1);
    }

    if (text === "TRIGGER_EXIT_MISSING_DEP") {
      process.stderr.write(`Error: Cannot find module 'kiro-core' ${process.env.FAKE_KIRO_STDERR_CANARY || ""}\n`);
      process.exit(127);
    }

    if (text === "TRIGGER_EXIT_NETWORK") {
      process.stderr.write(`429 Too Many Requests ${process.env.FAKE_KIRO_STDERR_CANARY || ""}\n`);
      process.exit(1);
    }

    if (text === "TRIGGER_STALL_PROMPT") {
      const permId = `stalled_${nextReqId++}`;
      pendingClient.set(permId, (reply) => logEvent(`approval_${reply.result?.outcome?.outcome}`, sid));
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: { sessionId: sid, toolCall: { toolCallId: "stalled" }, options: [] },
      });
      const timer = setTimeout(() => {
        activePrompts.delete(sid);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 10_000);
      activePrompts.set(sid, { reqId: id, timer });
      return;
    }

    if (text === "TRIGGER_DELAYED_LIVE") {
      const promptDelayMs = Number(process.env.FAKE_KIRO_PROMPT_DELAY_MS || "70");
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LIVE" } },
          },
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, promptDelayMs);
      return;
    }

    if (text === "TRIGGER_CANCEL") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } },
        },
      });
      const timer = setTimeout(() => {
        activePrompts.delete(sid);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 5000);
      activePrompts.set(sid, { reqId: id, timer });
      return;
    }

    if (text === "TRIGGER_PERM_ALLOW" || text === "TRIGGER_PERM_DENY") {
      const permId = "child_perm_" + nextReqId++;
      const options = [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        { optionId: "reject_always", name: "Always reject", kind: "reject_always" },
      ];
      pendingClient.set(permId, (reply) => {
        const chosen = reply?.result?.outcome?.optionId || reply?.result?.outcome?.outcome || "unknown";
        if (chosen === "reject_once" || chosen === "reject_always") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_perm_1",
                title: "rm -rf /tmp/demo",
                status: "failed",
                _meta: { kiro: { failureReason: "denied" } },
              },
            },
          });
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOutcome: chosen } });
        } else {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_perm_1",
                title: "echo ok",
                status: "completed",
                content: "ok",
              },
            },
          });
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", permissionOutcome: chosen } });
        }
      });
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc_perm_1", title: "shell_command" },
          options,
        },
      });
      return;
    }

    const turn = (turnCounts.get(sid) || 0) + 1;
    turnCounts.set(sid, turn);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `turn-${turn}-part1:` } },
      },
    });
    // Synthetic TurnEnd notification must NOT settle session/prompt prematurely
    send({ jsonrpc: "2.0", method: "TurnEnd", params: { sessionId: sid } });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text } },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn", turn, setConfigCallsCount: setConfigCalls.length },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
});
