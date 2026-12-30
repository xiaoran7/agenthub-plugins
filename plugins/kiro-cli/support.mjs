import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_METADATA_TIMEOUT_MS = 4000;
const MAX_METADATA_TIMEOUT_MS = 5000;

function toPrefixedId(id) {
  if (!id) return "";
  return id.startsWith("kiro_") ? id : `kiro_${id}`;
}

function toNativeId(id) {
  if (!id) return "";
  return id.startsWith("kiro_") ? id.slice(5) : id;
}

function getMetadataTimeoutMs() {
  const raw = Number(process.env.KIRO_METADATA_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.floor(raw), MAX_METADATA_TIMEOUT_MS);
  }
  return DEFAULT_METADATA_TIMEOUT_MS;
}

function parseNpmCmdTarget(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, "utf8").slice(0, 8192);
    const patterns = [
      /"%(?:dp0|~dp0)%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /"%_basedir%[\\/]?([^"\r\n]+\.(?:mjs|cjs|js))"/i,
      /%(?:dp0|~dp0)%[\\/]?([^\s"\r\n]+\.(?:mjs|cjs|js))/i,
    ];
    for (const re of patterns) {
      const match = re.exec(content);
      if (!match) continue;
      const rel = match[1].replace(/^[\\/]+/, "").replace(/\\/g, path.sep);
      const candidate = path.resolve(path.dirname(cmdPath), rel);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  } catch {
    // Fall through to cmd shell wrapper
  }
  return null;
}

export function resolveSpawnSpec(bin, args = [], platform = process.platform) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const jsTarget = parseNpmCmdTarget(bin);
    if (jsTarget) {
      return {
        command: process.execPath,
        args: [jsTarget, ...args],
        options: { windowsHide: true },
      };
    }
    const unsafe = /[\r\n&|<>^%!"']/;
    for (const arg of [bin, ...args]) {
      if (unsafe.test(String(arg))) {
        throw new Error("Unsafe shell metacharacter in Windows command argument");
      }
    }
    return {
      command: bin,
      args,
      options: { shell: true, windowsHide: true },
    };
  }
  return {
    command: bin,
    args,
    options: {},
  };
}

export function getWorkspaceTrust(env = process.env) {
  const raw = (env.KIRO_WORKSPACE_TRUST || "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "trusted" || raw === "untrusted") return raw;
  const err = new Error(
    `Invalid KIRO_WORKSPACE_TRUST value "${env.KIRO_WORKSPACE_TRUST}": expected "trusted" or "untrusted"`,
  );
  err.code = -32602;
  err.data = { reason: "invalid_workspace_trust", value: env.KIRO_WORKSPACE_TRUST };
  throw err;
}

export function buildAcpArgs(env = process.env) {
  const args = ["acp", "--agent-engine=v3"];
  const trust = getWorkspaceTrust(env);
  if (trust) {
    args.push(`--workspace-trust=${trust}`);
  }
  return args;
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function inspectOverridePath(envVar, overridePath, platform) {
  try {
    if (!fs.existsSync(overridePath)) {
      return {
        binary: null,
        error: `${envVar} points to a path that does not exist: ${overridePath}. Update or unset ${envVar} to use default kiro-cli discovery.`,
      };
    }
    const stat = fs.statSync(overridePath);
    if (!stat.isFile()) {
      return {
        binary: null,
        error: `${envVar} must point to a file, not a directory: ${overridePath}. Update or unset ${envVar} to use default kiro-cli discovery.`,
      };
    }
    if (platform !== "win32") {
      try {
        fs.accessSync(overridePath, fs.constants.X_OK);
      } catch (accessErr) {
        const code =
          accessErr && typeof accessErr === "object" && "code" in accessErr && accessErr.code
            ? String(accessErr.code)
            : "EACCES";
        return {
          binary: null,
          error: `${envVar} points to a non-executable file (${code}): ${overridePath}. Ensure the binary is executable (for example, chmod +x) or update or unset ${envVar}.`,
        };
      }
    }
    return { binary: overridePath, error: null };
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err && err.code
        ? String(err.code)
        : "unknown";
    return {
      binary: null,
      error: `${envVar} cannot be accessed (${code}): ${overridePath}. Update or unset ${envVar} and try again.`,
    };
  }
}

export function inspectKiroBinary(env = process.env, platform = process.platform) {
  const overridePrimary = String(env?.KIRO_BINARY || "").trim();
  if (overridePrimary) {
    return inspectOverridePath("KIRO_BINARY", overridePrimary, platform);
  }
  const overrideSecondary = String(env?.KIRO_CLI_BINARY || "").trim();
  if (overrideSecondary) {
    return inspectOverridePath("KIRO_CLI_BINARY", overrideSecondary, platform);
  }

  const pathEnv = String(env?.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv) {
    for (const ext of exts) {
      const full = path.join(dir, `kiro-cli${ext}`);
      if (isExecutableFile(full, platform)) return { binary: full, error: null };
    }
  }

  const home = String(env?.USERPROFILE || env?.HOME || os.homedir() || "").trim();
  if (home) {
    const candidates = [
      path.join(home, ".local", "bin", "kiro-cli"),
      path.join(home, ".local", "bin", "kiro-cli.exe"),
      path.join(home, "AppData", "Roaming", "npm", "kiro-cli.cmd"),
      path.join(home, "AppData", "Roaming", "npm", "kiro-cli.bat"),
    ];
    for (const candidate of candidates) {
      if (isExecutableFile(candidate, platform)) return { binary: candidate, error: null };
    }
  }
  return {
    binary: null,
    error:
      "kiro-cli binary not found in KIRO_BINARY, KIRO_CLI_BINARY, PATH, or ~/.local/bin. Install Kiro CLI from https://kiro.dev/docs/cli/ or set KIRO_BINARY / KIRO_CLI_BINARY.",
  };
}

export function discoverKiroBinary(env = process.env, platform = process.platform) {
  return inspectKiroBinary(env, platform).binary;
}

export function parseMajorVersion(versionStr) {
  const match = /(\d+)\.(\d+)/.exec(String(versionStr || ""));
  return match ? Number(match[1]) : null;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text;
          if (part.content) return extractTextFromContent(part.content);
        }
        return "";
      })
      .filter(Boolean)
      .join("");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractTextFromContent(content.content);
  }
  return "";
}

function makeRpcError(code, message, data) {
  const err = new Error(message);
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}
const activeTurns = new Map();
const sessionOperationQueues = new Map();

function negotiateV3Capabilities(initResult) {
  const agentInfo = initResult?.agentInfo && typeof initResult.agentInfo === "object"
    ? initResult.agentInfo
    : {};
  const agentCapabilities = initResult?.agentCapabilities && typeof initResult.agentCapabilities === "object"
    ? initResult.agentCapabilities
    : {};
  const kiroMeta = agentCapabilities?._meta?.kiro && typeof agentCapabilities._meta.kiro === "object"
    ? agentCapabilities._meta.kiro
    : {};
  const extensionMethods = Array.isArray(kiroMeta.extensionMethods)
    ? kiroMeta.extensionMethods.map((m) => String(m))
    : [];

  const versionStr = typeof agentInfo.version === "string" ? agentInfo.version.trim() : "";
  const majorVersion = parseMajorVersion(versionStr);
  const hasV3Meta = Boolean(
    kiroMeta.engine === "v3" ||
    extensionMethods.length > 0 ||
    agentCapabilities.sessionCapabilities,
  );

  // protocolVersion is 1 for both V2 and V3, so determine V3 strictly from agentInfo.version & agentCapabilities._meta.kiro
  const isV3 = majorVersion !== null ? majorVersion >= 3 : hasV3Meta;

  if (!isV3) {
    const versionDetail = versionStr || "unknown";
    throw makeRpcError(
      -32000,
      `Kiro CLI V3 ACP engine is required (detected agentInfo.version=${versionDetail} without V3 capabilities; protocolVersion alone does not distinguish V2 from V3)`,
      {
        reason: "v3_engine_required",
        detectedVersion: versionDetail,
        protocolVersion: initResult?.protocolVersion ?? null,
      },
    );
  }

  return {
    protocolVersion: initResult?.protocolVersion ?? 1,
    agentInfo,
    agentCapabilities,
    kiroMeta,
    extensionMethods,
    v3: true,
    supportsLoadSession: Boolean(agentCapabilities.loadSession),
    supportsSessionList: Boolean(
      agentCapabilities.sessionCapabilities?.list !== undefined
        ? agentCapabilities.sessionCapabilities.list
        : true,
    ),
    workspaceTrust: getWorkspaceTrust(process.env),
  };
}

function extractModelsFromPayload(payload) {
  const seen = new Set();
  const models = [];

  const addModel = (id, name, description) => {
    const cleanId = String(id || "").trim();
    if (!cleanId || seen.has(cleanId.toLowerCase())) return;
    seen.add(cleanId.toLowerCase());
    const display = String(name || cleanId).trim() || cleanId;
    models.push({
      id: cleanId,
      name: display,
      display_name: display,
      ...(description ? { description: String(description) } : {}),
      upstream_provider: "kiro-cli",
    });
  };

  if (Array.isArray(payload?.configOptions)) {
    for (const opt of payload.configOptions) {
      if (!opt || typeof opt !== "object") continue;
      const isModelOpt =
        String(opt.category || "").toLowerCase() === "model" ||
        String(opt.id || "").toLowerCase() === "model";
      if (!isModelOpt) continue;
      if (Array.isArray(opt.options)) {
        for (const choice of opt.options) {
          if (typeof choice === "string") {
            addModel(choice, choice);
          } else if (choice && typeof choice === "object") {
            // Support flat option entries and grouped options
            if (Array.isArray(choice.options)) {
              for (const nested of choice.options) {
                addModel(nested?.value ?? nested?.id, nested?.name, nested?.description);
              }
            } else {
              addModel(choice.value ?? choice.modelId ?? choice.id, choice.name, choice.description);
            }
          }
        }
      }
      if (opt.currentValue) {
        addModel(opt.currentValue, opt.currentValue);
      }
    }
  }

  const availableModels = payload?.models?.availableModels;
  if (Array.isArray(availableModels)) {
    for (const m of availableModels) {
      if (typeof m === "string") {
        addModel(m, m);
      } else if (m && typeof m === "object") {
        addModel(m.modelId ?? m.id ?? m.value, m.name, m.description);
      }
    }
  }

  return models;
}

function findConfigOption(configOptions, categoryOrId) {
  if (!Array.isArray(configOptions)) return null;
  const target = categoryOrId.toLowerCase();
  return (
    configOptions.find(
      (opt) =>
        opt &&
        typeof opt === "object" &&
        (String(opt.category || "").toLowerCase() === target ||
          String(opt.id || "").toLowerCase() === target),
    ) || null
  );
}

function convertReplayUpdatesToHistoryItems(updates) {
  const items = [];
  let idx = 0;

  const appendTextItem = (type, text) => {
    if (!text) return;
    const prev = items[items.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
      return;
    }
    idx += 1;
    items.push({ id: `kiro_hist_${idx}`, type, text });
  };

  const toolItemsById = new Map();

  for (const upd of updates) {
    if (!upd || typeof upd !== "object") continue;
    const kind = String(upd.sessionUpdate || upd.type || "");
    if (kind === "user_message_chunk") {
      appendTextItem("userMessage", extractTextFromContent(upd.content ?? upd.text));
    } else if (kind === "agent_message_chunk") {
      appendTextItem("agentMessage", extractTextFromContent(upd.content ?? upd.text));
    } else if (kind === "agent_thought_chunk") {
      appendTextItem("thinking", extractTextFromContent(upd.content ?? upd.text));
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = String(upd.toolCallId || upd.id || "");
      const failureReason = upd._meta?.kiro?.failureReason
        ? String(upd._meta.kiro.failureReason)
        : undefined;
      const command = String(upd.title || upd.name || upd.rawInput?.command || "tool");
      const output = extractTextFromContent(upd.content ?? upd.rawOutput ?? "");
      const status = String(upd.status || (failureReason ? "failed" : "completed"));

      if (toolCallId && toolItemsById.has(toolCallId)) {
        const existing = toolItemsById.get(toolCallId);
        if (upd.title || upd.name) existing.command = command;
        if (output) existing.output = output;
        if (upd.status) existing.status = status;
        if (failureReason) existing.failureReason = failureReason;
      } else {
        idx += 1;
        const item = {
          id: `kiro_hist_${idx}`,
          type: "commandExecution",
          command,
          output,
          status,
          ...(failureReason ? { failureReason } : {}),
        };
        items.push(item);
        if (toolCallId) {
          toolItemsById.set(toolCallId, item);
        }
      }
    }
  }

  return items;
}

function enqueueSessionOperation(nativeId, task) {
  const prev = sessionOperationQueues.get(nativeId) || Promise.resolve();
  const run = prev.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  sessionOperationQueues.set(nativeId, tail);
  tail.finally(() => {
    if (sessionOperationQueues.get(nativeId) === tail) {
      sessionOperationQueues.delete(nativeId);
    }
  });
  return run;
}

function makeHistoryDedupeKey(nativeId, cwd, mcpServers) {
  let serializedServers = "[]";
  try {
    serializedServers = JSON.stringify(mcpServers);
  } catch {
    serializedServers = String(mcpServers?.length || 0);
  }
  return `${nativeId}\0${cwd}\0${serializedServers}`;
}

function registerActiveTurn(nativeSid, turn) {
  let turns = activeTurns.get(nativeSid);
  if (!turns) {
    turns = new Set();
    activeTurns.set(nativeSid, turns);
  }
  turns.add(turn);
}

function unregisterActiveTurn(nativeSid, turn) {
  const turns = activeTurns.get(nativeSid);
  if (!turns) return;
  turns.delete(turn);
  if (turns.size === 0) {
    activeTurns.delete(nativeSid);
  }
}

function cancelQueuedTurns(nativeSid) {
  let cancelledUndispatched = false;
  let hasDispatched = false;
  const targetSessions = nativeSid ? [nativeSid] : [...activeTurns.keys()];
  for (const sid of targetSessions) {
    const turns = activeTurns.get(sid);
    if (!turns) continue;
    for (const turn of [...turns]) {
      if (!turn.dispatched) {
        turn.cancelled = true;
        turns.delete(turn);
        cancelledUndispatched = true;
        if (turn.resolveEarly) {
          const resolve = turn.resolveEarly;
          turn.resolveEarly = null;
          resolve({ stopReason: "cancelled" });
        }
      } else {
        hasDispatched = true;
      }
    }
    if (turns.size === 0) {
      activeTurns.delete(sid);
    }
  }
  return { cancelledUndispatched, hasDispatched };
}

export { toPrefixedId, toNativeId, getMetadataTimeoutMs, parseTimestampMs, makeRpcError, activeTurns, negotiateV3Capabilities, extractModelsFromPayload, findConfigOption, convertReplayUpdatesToHistoryItems, enqueueSessionOperation, makeHistoryDedupeKey, registerActiveTurn, unregisterActiveTurn, cancelQueuedTurns };
