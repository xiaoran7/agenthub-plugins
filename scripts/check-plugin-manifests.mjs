import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAdapterSession } from "./adapter-rpc-client.mjs";
import {
  ALLOWED_CATEGORIES,
  CAPABILITY_KEYS,
  ENV_KEY_RE,
  NON_SESSION_BLOCKED_CAPABILITIES,
  PLUGIN_ID_RE,
  RESERVED_IDENTIFIER_PREFIXES,
  RESERVED_NATIVE_AGENT_IDS,
  SEMVER_RE,
  getEffectivePrefixes,
  isForbiddenNodeArg,
  isForbiddenRuntimeEnvKey,
  isReservedNativeAgent,
  validateProbeUnavailableError,
} from "./registry-contract.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RPC_TIMEOUT_MS = 5000;
const ISOLATED_ENV_KEYS = new Set([
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "TMPDIR", "TMP", "TEMP", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR",
]);

const CAPABILITY_RPC_MAP = [
  ["discover", "agenthub/discover", () => ({})],
  ["models", "agenthub/models", () => ({})],
  ["history", "agenthub/history", (prefix) => ({ sessionId: `${prefix}audit_probe` })],
];

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const addError = (errors, file, field, reason, hint) => {
  errors.push(`${file}:${field} - ${reason}. Fix: ${hint}`);
};

function toPosixDisplay(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : targetPath.replace(/\\/g, "/");
}

function validateRelativePath(rel) {
  if (typeof rel !== "string") return "Path must be a non-empty POSIX relative string";
  const trimmed = rel.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== rel ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.includes("\0")
  ) {
    return `Unsafe or non-POSIX relative path "${rel}"`;
  }
  for (const part of trimmed.split("/")) {
    if (part.length === 0 || part === "." || part === "..") {
      return `Unsafe path segment in "${rel}"`;
    }
  }
  return null;
}

function isInsideDir(realBaseDir, realTargetPath) {
  const rel = path.relative(realBaseDir, realTargetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function validateIdentifierToken(value) {
  if (typeof value !== "string") return "Value must be a string";
  const trimmed = value.trim();
  if (trimmed.length < 4 || trimmed.length > 64) {
    return `Length ${trimmed.length} is outside AgentHub Runner bounds (4-64 chars) for "${value}"`;
  }
  const lower = trimmed.toLowerCase();
  const bare = lower.replace(/_+$/, "");
  if (
    isReservedNativeAgent(lower) ||
    isReservedNativeAgent(bare) ||
    RESERVED_IDENTIFIER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  ) {
    return `Reserved native agent token "${trimmed}"`;
  }
  return null;
}

function scanPluginDirFiles(pluginDir, displayDir, errors) {
  const regularFiles = [];
  let realPluginDir;
  try {
    realPluginDir = fs.realpathSync(pluginDir);
  } catch (err) {
    addError(errors, displayDir, "<dir>", `Cannot resolve plugin directory: ${err.message}`, "Ensure the plugin directory exists and is readable");
    return { realPluginDir: null, regularFiles };
  }

  function walk(currentDir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      addError(errors, relPrefix ? `${displayDir}/${relPrefix}` : displayDir, "<dir>", `Cannot read directory: ${err.message}`, "Ensure directory permissions allow reading");
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const displayPath = `${displayDir}/${relPosix}`;
      if (entry.isSymbolicLink()) {
        let resolved;
        try {
          resolved = fs.realpathSync(fullPath);
        } catch {
          addError(errors, displayPath, "<symlink>", `Broken symlink "${relPosix}" inside plugin directory`, "Remove the broken symlink or replace it with a regular file inside the plugin directory");
          continue;
        }
        if (!isInsideDir(realPluginDir, resolved)) {
          addError(errors, displayPath, "<symlink>", `Symlink "${relPosix}" escapes the plugin directory`, "Replace the external symlink with a regular file contained inside the plugin directory");
        } else {
          addError(errors, displayPath, "<symlink>", `Symlink "${relPosix}" is not allowed inside plugin directory`, "Replace the symlink with a regular file inside the plugin directory");
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile() && !/^readme/i.test(entry.name)) {
        regularFiles.push(relPosix);
      }
    }
  }

  walk(pluginDir, "");
  return { realPluginDir, regularFiles: regularFiles.sort() };
}

function checkPluginReadme(pluginDir, displayDir, realPluginDir, errors) {
  const readmeDisplay = `${displayDir}/README.md`;
  const readmePath = path.join(pluginDir, "README.md");
  let lstat;
  try {
    lstat = fs.lstatSync(readmePath);
  } catch {
    addError(
      errors,
      readmeDisplay,
      "<file>",
      "Missing plugin README.md documentation",
      "Add a non-empty README.md covering setup, environment variables, and verification status",
    );
    return;
  }
  if (realPluginDir) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(readmePath);
    } catch {
      addError(
        errors,
        readmeDisplay,
        "<file>",
        "README.md is a broken symlink",
        "Replace README.md with a regular UTF-8 Markdown file inside the plugin directory",
      );
      return;
    }
    if (!isInsideDir(realPluginDir, realTarget)) {
      addError(
        errors,
        readmeDisplay,
        "<file>",
        "README.md resolves outside the plugin directory",
        "Keep README.md as a regular file inside the plugin directory",
      );
      return;
    }
    if (!fs.statSync(realTarget).isFile()) {
      addError(
        errors,
        readmeDisplay,
        "<file>",
        "README.md is not a regular file",
        "Replace README.md with a non-empty regular Markdown file",
      );
      return;
    }
  } else if (!lstat.isFile()) {
    addError(
      errors,
      readmeDisplay,
      "<file>",
      "README.md is not a regular file",
      "Replace README.md with a non-empty regular Markdown file",
    );
    return;
  }

  let content;
  try {
    content = fs.readFileSync(readmePath, "utf8");
  } catch (err) {
    addError(
      errors,
      readmeDisplay,
      "<file>",
      `Cannot read README.md (${err.message})`,
      "Ensure README.md is readable UTF-8 text",
    );
    return;
  }
  if (content.trim().length === 0) {
    addError(
      errors,
      readmeDisplay,
      "<file>",
      "README.md is empty",
      "Document plugin capabilities, prerequisites, environment variables, and verification status in README.md",
    );
  }
}

function checkContainedFile(pluginDir, realPluginDir, relPosix, manifestDisplay, field, label, errors) {
  const pathErr = validateRelativePath(relPosix);
  if (pathErr) {
    const example = label === "icon" ? "icon.svg" : "adapter.mjs";
    addError(errors, manifestDisplay, field, `${label}: ${pathErr}`, `Use a POSIX '/' relative path inside the plugin directory (for example, "${example}")`);
    return false;
  }
  const abs = path.join(pluginDir, ...relPosix.split("/"));
  let lstat;
  try {
    lstat = fs.lstatSync(abs);
  } catch {
    addError(errors, manifestDisplay, field, `Declared ${label} file "${relPosix}" does not exist`, `Add "${relPosix}" inside the plugin directory or update ${field}`);
    return false;
  }
  if (lstat.isSymbolicLink()) {
    addError(errors, manifestDisplay, field, `Declared ${label} file "${relPosix}" cannot be a symlink`, `Replace "${relPosix}" with a regular file inside the plugin directory`);
    return false;
  }
  if (realPluginDir) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(abs);
    } catch {
      addError(errors, manifestDisplay, field, `Declared ${label} file "${relPosix}" is a broken symlink`, `Replace "${relPosix}" with a regular file inside the plugin directory`);
      return false;
    }
    if (!isInsideDir(realPluginDir, realTarget)) {
      addError(errors, manifestDisplay, field, `Declared ${label} file "${relPosix}" resolves outside the plugin directory`, `Move "${relPosix}" inside the plugin directory without escaping symlinks`);
      return false;
    }
    if (!fs.statSync(realTarget).isFile()) {
      addError(errors, manifestDisplay, field, `Declared ${label} path "${relPosix}" is not a regular file`, `Point ${field} to a regular file inside the plugin directory`);
      return false;
    }
  } else if (!lstat.isFile()) {
    addError(errors, manifestDisplay, field, `Declared ${label} path "${relPosix}" is not a regular file`, `Point ${field} to a regular file inside the plugin directory`);
    return false;
  }
  return true;
}

function validateManifestStatic(pluginDir, manifestDisplay, realPluginDir, errors) {
  const manifestPath = path.join(pluginDir, "plugin.json");
  if (!fs.existsSync(manifestPath)) {
    addError(errors, manifestDisplay, "<file>", "Missing plugin.json manifest", "Create a valid plugin.json manifest in the plugin directory");
    return { manifest: null, canProbeRpc: false };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    addError(errors, manifestDisplay, "<json>", `Invalid JSON in plugin.json (${err.message})`, "Fix JSON syntax errors and save as UTF-8");
    return { manifest: null, canProbeRpc: false };
  }
  if (!isPlainObject(manifest)) {
    addError(errors, manifestDisplay, "<root>", "Manifest root must be a JSON object", "Wrap plugin fields in a top-level JSON object");
    return { manifest: null, canProbeRpc: false };
  }

  if (manifest.schema_version !== 1) {
    addError(errors, manifestDisplay, "schema_version", `Unsupported schema_version "${manifest.schema_version}" (expected 1)`, 'Set "schema_version": 1');
  }

  if (typeof manifest.id !== "string" || manifest.id.trim().length === 0) {
    addError(errors, manifestDisplay, "id", "Missing or empty plugin id", 'Set "id" to a lowercase identifier matching /^[a-z][a-z0-9_-]{1,63}$/');
  } else {
    if (!PLUGIN_ID_RE.test(manifest.id)) {
      addError(errors, manifestDisplay, "id", `Invalid plugin id "${manifest.id}" (must match /^[a-z][a-z0-9_-]{1,63}$/)`, "Use 2-64 lowercase ASCII letters, digits, underscores, or hyphens starting with a letter");
    }
    if (isReservedNativeAgent(manifest.id)) {
      addError(errors, manifestDisplay, "id", `Plugin id "${manifest.id}" is a reserved AgentHub native agent ID`, `Choose a non-reserved id (reserved: ${RESERVED_NATIVE_AGENT_IDS.join(", ")})`);
    }
  }

  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    addError(errors, manifestDisplay, "name", "Missing or empty plugin name", 'Provide a non-empty string for "name"');
  }
  if (typeof manifest.version !== "string" || !manifest.version.trim()) {
    addError(errors, manifestDisplay, "version", "Missing or empty plugin version", 'Provide a semantic version string such as "1.0.0"');
  } else if (!SEMVER_RE.test(manifest.version)) {
    addError(errors, manifestDisplay, "version", `Invalid SemVer plugin version "${manifest.version}"`, 'Provide a strict SemVer string such as "1.0.0"');
  }
  if (manifest.category !== undefined) {
    if (typeof manifest.category !== "string" || !ALLOWED_CATEGORIES.includes(manifest.category)) {
      addError(
        errors,
        manifestDisplay,
        "category",
        `Invalid category "${manifest.category}" (allowed: ${ALLOWED_CATEGORIES.join(", ")})`,
        `Set "category" to one of: ${ALLOWED_CATEGORIES.map((c) => `"${c}"`).join(", ")}`
      );
    }
  }
  if (manifest.min_runner_version !== undefined) {
    if (typeof manifest.min_runner_version !== "string" || !SEMVER_RE.test(manifest.min_runner_version)) {
      addError(
        errors,
        manifestDisplay,
        "min_runner_version",
        `Invalid SemVer min_runner_version "${manifest.min_runner_version}"`,
        'Provide a strict SemVer string such as "2.8.0" (or omit min_runner_version)'
      );
    }
  }

  if (manifest.session_prefix !== undefined && manifest.session_prefix !== null) {
    const err = validateIdentifierToken(manifest.session_prefix);
    if (err) addError(errors, manifestDisplay, "session_prefix", err, 'Use a non-reserved prefix of 4-64 characters (for example, "myplugin_")');
  }
  if (manifest.session_prefixes !== undefined) {
    if (!Array.isArray(manifest.session_prefixes)) {
      addError(errors, manifestDisplay, "session_prefixes", "session_prefixes must be an array of strings", 'Set "session_prefixes" to an array of 4-64 char prefix strings');
    } else {
      manifest.session_prefixes.forEach((prefix, idx) => {
        const err = validateIdentifierToken(prefix);
        if (err) addError(errors, manifestDisplay, `session_prefixes[${idx}]`, err, "Use a non-reserved prefix of 4-64 characters");
      });
    }
  }
  if (manifest.aliases !== undefined) {
    if (!Array.isArray(manifest.aliases)) {
      addError(errors, manifestDisplay, "aliases", "aliases must be an array of strings", 'Set "aliases" to an array of 4-64 char alias strings');
    } else {
      const seenLocal = new Set();
      manifest.aliases.forEach((alias, idx) => {
        const err = validateIdentifierToken(alias);
        if (err) {
          addError(errors, manifestDisplay, `aliases[${idx}]`, err, "Use a non-reserved alias of 4-64 characters");
        } else {
          const lower = alias.trim().toLowerCase();
          if (seenLocal.has(lower)) {
            addError(errors, manifestDisplay, `aliases[${idx}]`, `Duplicate alias "${alias}" within the same plugin`, "Remove the duplicate alias entry");
          }
          seenLocal.add(lower);
        }
      });
    }
  }

  if (manifest.icon !== undefined && manifest.icon !== null && manifest.icon !== "") {
    checkContainedFile(pluginDir, realPluginDir, manifest.icon, manifestDisplay, "icon", "icon", errors);
  }

  let canProbeRpc = true;
  if (!isPlainObject(manifest.runtime)) {
    addError(errors, manifestDisplay, "runtime", "Missing or invalid runtime object", 'Define "runtime": { "protocol": "acp", "command": "node", "args": ["adapter.mjs"], "env": {} }');
    canProbeRpc = false;
  } else {
    const rt = manifest.runtime;
    const protocol = rt.protocol === undefined ? "acp" : rt.protocol;
    if (protocol !== "acp") {
      addError(errors, manifestDisplay, "runtime.protocol", `Unsupported runtime.protocol "${protocol}" (expected "acp")`, 'Set "runtime.protocol": "acp"');
      canProbeRpc = false;
    }
    if (typeof rt.command !== "string" || !rt.command.trim()) {
      addError(errors, manifestDisplay, "runtime.command", "Missing or empty runtime.command", 'Set "runtime.command": "node"');
      canProbeRpc = false;
    } else if (rt.command.trim().toLowerCase() !== "node") {
      addError(errors, manifestDisplay, "runtime.command", `Forbidden runtime.command "${rt.command}" (AgentHub Runner only allows "node" by default)`, 'Set "runtime.command": "node" with a local .mjs/.js entrypoint in runtime.args[0]');
      canProbeRpc = false;
    }

    if (rt.env !== undefined) {
      if (!isPlainObject(rt.env)) {
        addError(errors, manifestDisplay, "runtime.env", "runtime.env must be a JSON object of string key-value pairs", 'Set "runtime.env": {}');
        canProbeRpc = false;
      } else {
        for (const [key, value] of Object.entries(rt.env)) {
          if (!ENV_KEY_RE.test(key)) {
            addError(errors, manifestDisplay, `runtime.env.${key}`, `Invalid runtime.env key "${key}" (must match /^[A-Za-z_][A-Za-z0-9_]*$/)`, `Rename or remove "${key}" in runtime.env`);
            canProbeRpc = false;
          } else if (isForbiddenRuntimeEnvKey(key)) {
            addError(errors, manifestDisplay, `runtime.env.${key}`, `Forbidden runtime.env key "${key}" rejected by AgentHub Runner`, `Remove "${key}" from runtime.env`);
            canProbeRpc = false;
          }
          if (typeof value !== "string" || value.includes("\0")) {
            addError(errors, manifestDisplay, `runtime.env.${key}`, `Invalid runtime.env value for "${key}" (must be a NUL-free string)`, `Set runtime.env.${key} to a plain string value`);
            canProbeRpc = false;
          }
        }
      }
    }

    if (!Array.isArray(rt.args) || rt.args.length === 0) {
      addError(errors, manifestDisplay, "runtime.args", "runtime.args must be a non-empty array with the adapter entrypoint at args[0]", 'Set "runtime.args": ["adapter.mjs"]');
      canProbeRpc = false;
    } else {
      const firstArg = rt.args[0];
      if (typeof firstArg !== "string" || firstArg.trim().startsWith("-") || !/\.(mjs|js)$/i.test(firstArg.trim())) {
        addError(errors, manifestDisplay, "runtime.args[0]", `Invalid Node.js entrypoint "${firstArg}" (must end with .mjs or .js and cannot start with "-")`, 'Set runtime.args[0] to a relative .mjs or .js file such as "adapter.mjs"');
        canProbeRpc = false;
      } else if (!checkContainedFile(pluginDir, realPluginDir, firstArg, manifestDisplay, "runtime.args[0]", "entrypoint", errors)) {
        canProbeRpc = false;
      }

      rt.args.forEach((arg, idx) => {
        if (typeof arg !== "string" || arg.includes("\0")) {
          addError(errors, manifestDisplay, `runtime.args[${idx}]`, "Runtime argument must be a NUL-free string", "Ensure runtime.args contains only NUL-free strings");
          canProbeRpc = false;
        } else if (isForbiddenNodeArg(arg)) {
          addError(errors, manifestDisplay, `runtime.args[${idx}]`, `Forbidden Node.js runtime flag "${arg}" rejected by AgentHub Runner`, `Remove "${arg}" from runtime.args`);
          canProbeRpc = false;
        }
      });
    }
  }

  if (manifest.capabilities !== undefined) {
    if (!isPlainObject(manifest.capabilities)) {
      addError(errors, manifestDisplay, "capabilities", "capabilities must be a JSON object of boolean flags", 'Define "capabilities" as an object with boolean properties');
    } else {
      for (const key of Object.keys(manifest.capabilities)) {
        if (!CAPABILITY_KEYS.includes(key)) {
          addError(
            errors,
            manifestDisplay,
            `capabilities.${key}`,
            `Unknown capability key "${key}" rejected by AgentHub Runner`,
            `Remove "${key}" from capabilities (allowed keys: ${CAPABILITY_KEYS.join(", ")})`
          );
        }
      }
      for (const key of CAPABILITY_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(manifest.capabilities, key)) continue;
        const val = manifest.capabilities[key];
        if (typeof val !== "boolean") {
          addError(
            errors,
            manifestDisplay,
            `capabilities.${key}`,
            `Invalid capability value for "${key}" (${JSON.stringify(val)}, expected boolean)`,
            `Set capabilities.${key} to true or false`
          );
        }
      }
    }
  }

  if (Object.hasOwn(NON_SESSION_BLOCKED_CAPABILITIES, manifest.category)) {
    const blocked = NON_SESSION_BLOCKED_CAPABILITIES[manifest.category];
    for (const key of CAPABILITY_KEYS) {
      const value = manifest.capabilities?.[key];
      if (typeof value !== "boolean" || (blocked.includes(key) && value)) {
        const expected = blocked.includes(key) ? "false" : "true or false";
        addError(errors, manifestDisplay, `capabilities.${key}`, `Invalid ${manifest.category} capability`, `Set capabilities.${key} explicitly to ${expected}`);
        canProbeRpc = false;
      }
    }
  }
  return { manifest, canProbeRpc };
}

function buildIsolatedAuditEnv(tmpHome, manifestEnv) {
  const tmpDir = path.join(tmpHome, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });

  const env = {};
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "WINDIR"]) {
      const hostVal = process.env[key] ?? process.env[key.toUpperCase()];
      if (typeof hostVal === "string" && hostVal.length > 0 && !hostVal.includes("\0")) {
        env[key] = hostVal;
      }
    }
  }

  if (isPlainObject(manifestEnv)) {
    for (const [key, value] of Object.entries(manifestEnv)) {
      if (!ENV_KEY_RE.test(key)) continue;
      const upper = key.toUpperCase();
      if (isForbiddenRuntimeEnvKey(key) || ISOLATED_ENV_KEYS.has(upper)) continue;
      if (typeof value !== "string" || value.includes("\0")) continue;
      env[key] = value;
    }
  }

  env.HOME = tmpHome;
  env.USERPROFILE = tmpHome;
  env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
  env.XDG_DATA_HOME = path.join(tmpHome, ".local", "share");
  env.XDG_CACHE_HOME = path.join(tmpHome, ".cache");
  env.TMPDIR = tmpDir;
  env.TMP = tmpDir;
  env.TEMP = tmpDir;
  if (process.platform === "win32") {
    env.PATH = "";
    env.APPDATA = path.join(tmpHome, "AppData", "Roaming");
    env.LOCALAPPDATA = path.join(tmpHome, "AppData", "Local");
  }
  return env;
}

async function probePluginRpc(pluginDir, manifest, manifestDisplay, errors) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-audit-home-"));
  let session = null;
  let childClosed;

  try {
    const isolatedEnv = buildIsolatedAuditEnv(tmpHome, manifest.runtime?.env);
    session = startAdapterSession(pluginDir, {}, {
      args: manifest.runtime.args,
      env: isolatedEnv,
      defaultTimeoutMs: RPC_TIMEOUT_MS,
      suppressStderrInError: true,
    });
    childClosed = new Promise((resolve) => session.child.once("close", resolve));
    const callRpc = (method, params = {}) => session.rpcRaw(method, params, RPC_TIMEOUT_MS);

    let initResp;
    try {
      initResp = await callRpc("initialize", { protocolVersion: "1.0" });
    } catch (err) {
      addError(errors, manifestDisplay, "runtime.rpc.initialize", err.message, "Ensure the adapter handles JSON-RPC 2.0 'initialize' over stdio within the timeout");
      return;
    }

    const manifestCaps = isPlainObject(manifest.capabilities) ? manifest.capabilities : {};
    if (initResp.error) {
      addError(errors, manifestDisplay, "runtime.rpc.initialize", `initialize returned JSON-RPC error ${initResp.error.code}: ${initResp.error.message}`, "Return a valid initialize result containing protocolVersion and capabilities");
    } else {
      const result = initResp.result;
      const pv = result?.protocolVersion;
      const validProtocolVersion =
        (typeof pv === "string" && pv.trim().length > 0) ||
        (typeof pv === "number" && Number.isInteger(pv) && pv > 0);
      if (!isPlainObject(result) || !validProtocolVersion) {
        addError(
          errors,
          manifestDisplay,
          "runtime.rpc.initialize.protocolVersion",
          "initialize result is missing a valid protocolVersion (non-empty string or positive integer)",
          'Return { protocolVersion: "1.0", capabilities: { ... } } (or a positive integer protocolVersion such as 1) from initialize',
        );
      }
      if (!isPlainObject(result?.capabilities)) {
        addError(errors, manifestDisplay, "capabilities", "initialize result is missing a capabilities object", "Return a capabilities object from initialize matching plugin.json");
      } else {
        for (const key of new Set([...CAPABILITY_KEYS, ...Object.keys(manifestCaps)])) {
          if (typeof manifestCaps[key] !== "boolean") continue;
          if (result.capabilities[key] !== manifestCaps[key]) {
            addError(errors, manifestDisplay, `capabilities.${key}`, `Mismatch between plugin.json (${manifestCaps[key]}) and initialize RPC response (${JSON.stringify(result.capabilities[key])})`, `Align initialize capabilities.${key} with plugin.json`);
          }
        }
      }
    }

    try {
      const probeResp = await callRpc("agenthub/probe", {});
      if (probeResp.error?.code === -32601) {
        addError(errors, manifestDisplay, "runtime.rpc.agenthub/probe", 'Live RPC "agenthub/probe" returned JSON-RPC -32601 (Method not found)', `Implement the "agenthub/probe" handler in ${manifest.runtime.args[0]}`);
      } else if (!probeResp.error && probeResp.result?.available === false) {
        const probeErrReason = validateProbeUnavailableError(probeResp.result.error);
        if (probeErrReason) {
          addError(
            errors,
            manifestDisplay,
            "runtime.rpc.agenthub/probe.error",
            `Unavailable agenthub/probe response error is not actionable English (${probeErrReason})`,
            `Return a plain English error in agenthub/probe naming an install command, upstream URL, or uppercase environment variable in ${manifest.runtime.args[0]}`,
          );
        }
      }
    } catch (err) {
      addError(errors, manifestDisplay, "runtime.rpc.agenthub/probe", err.message, `Ensure "agenthub/probe" responds cleanly without hanging or crashing in ${manifest.runtime.args[0]}`);
      return;
    }

    const probePrefix = getEffectivePrefixes(manifest)[0]?.value || `${manifest.id || "plugin"}_`;
    for (const [capKey, method, buildParams] of CAPABILITY_RPC_MAP) {
      if (manifestCaps[capKey] !== true) continue;
      try {
        const resp = await callRpc(method, buildParams(probePrefix));
        if (resp.error?.code === -32601) {
          addError(errors, manifestDisplay, `capabilities.${capKey}`, `Live RPC "${method}" returned JSON-RPC -32601 (Method not found) while capabilities.${capKey} is true`, `Implement "${method}" in ${manifest.runtime.args[0]} or set capabilities.${capKey} to false`);
        }
      } catch (err) {
        addError(errors, manifestDisplay, `capabilities.${capKey}`, `Live RPC "${method}" failed: ${err.message}`, `Ensure "${method}" responds cleanly with an isolated HOME in ${manifest.runtime.args[0]}`);
        return;
      }
    }
  } finally {
    if (session) {
      session.close();
      await childClosed;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function checkCrossPluginCollisions(auditedPlugins, errors) {
  const seenIds = new Map();
  const seenIdOrAlias = new Map();
  const allPrefixes = [];

  for (const { manifest, manifestDisplay } of auditedPlugins) {
    if (!manifest) continue;
    if (typeof manifest.id === "string" && manifest.id.trim()) {
      const idLower = manifest.id.trim().toLowerCase();
      if (seenIds.has(idLower)) {
        addError(errors, manifestDisplay, "id", `Duplicate plugin id "${manifest.id}" (case-insensitive collision with ${seenIds.get(idLower)})`, "Assign a unique plugin id across all plugins");
      } else {
        seenIds.set(idLower, manifestDisplay);
      }
      const prev = seenIdOrAlias.get(idLower);
      if (prev && prev.manifestDisplay !== manifestDisplay) {
        addError(errors, manifestDisplay, "id", `Plugin id "${manifest.id}" collides case-insensitively with ${prev.kind} "${prev.raw}" in ${prev.manifestDisplay}`, "Choose a unique plugin id that does not collide with another plugin's id or alias");
      } else if (!prev) {
        seenIdOrAlias.set(idLower, { manifestDisplay, kind: "id", raw: manifest.id });
      }
    }

    if (Array.isArray(manifest.aliases)) {
      manifest.aliases.forEach((alias, idx) => {
        if (typeof alias !== "string" || !alias.trim()) return;
        const lower = alias.trim().toLowerCase();
        const prev = seenIdOrAlias.get(lower);
        if (prev && prev.manifestDisplay !== manifestDisplay) {
          addError(errors, manifestDisplay, `aliases[${idx}]`, `Alias "${alias}" collides case-insensitively with ${prev.kind} "${prev.raw}" in ${prev.manifestDisplay}`, "Remove or rename the colliding alias");
        } else if (!prev) {
          seenIdOrAlias.set(lower, { manifestDisplay, kind: "alias", raw: alias });
        }
      });
    }

    for (const p of getEffectivePrefixes(manifest)) allPrefixes.push({ ...p, manifestDisplay });
  }

  for (let i = 0; i < allPrefixes.length; i += 1) {
    for (let j = i + 1; j < allPrefixes.length; j += 1) {
      const a = allPrefixes[i];
      const b = allPrefixes[j];
      if (a.manifestDisplay === b.manifestDisplay) continue;
      if (a.key === b.key) {
        addError(errors, b.manifestDisplay, b.field, `Exact session prefix collision "${b.value}" with ${a.manifestDisplay}:${a.field} ("${a.value}")`, "Choose distinct session prefixes across all plugins");
      } else if (a.key.startsWith(b.key) || b.key.startsWith(a.key)) {
        addError(errors, b.manifestDisplay, b.field, `Overlapping session prefix "${b.value}" with ${a.manifestDisplay}:${a.field} ("${a.value}")`, "Ensure no plugin session prefix is a prefix of another plugin's session prefix");
      }
    }
  }
}

function auditRegistry(rootDir, auditedPlugins, errors) {
  const registryPath = path.join(rootDir, "registry.json");
  const regDisplay = "registry.json";

  if (!fs.existsSync(registryPath)) {
    addError(errors, regDisplay, "<file>", "Missing registry.json", 'Run "node scripts/build-registry.mjs" to generate registry.json');
    return;
  }

  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  } catch (err) {
    addError(errors, regDisplay, "<json>", `Invalid JSON in registry.json (${err.message})`, 'Run "node scripts/build-registry.mjs" to regenerate registry.json');
    return;
  }

  if (!isPlainObject(registry) || registry.schema_version !== 1 || !Array.isArray(registry.plugins)) {
    addError(errors, regDisplay, "schema_version", "registry.json must have schema_version: 1 and a plugins array", 'Run "node scripts/build-registry.mjs" to regenerate registry.json');
    return;
  }

  const seenRegIds = new Map();
  const pluginByIdLower = new Map();
  for (const item of auditedPlugins) {
    if (typeof item.manifest?.id === "string" && item.manifest.id.trim()) {
      const lower = item.manifest.id.trim().toLowerCase();
      if (!pluginByIdLower.has(lower)) pluginByIdLower.set(lower, item);
    }
  }

  registry.plugins.forEach((entry, pIdx) => {
    const entryPrefix = `plugins[${pIdx}]`;
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
      addError(errors, regDisplay, `${entryPrefix}.id`, "Missing or invalid plugin id in registry.json", 'Run "node scripts/build-registry.mjs" to regenerate registry.json');
      return;
    }

    const idLower = entry.id.trim().toLowerCase();
    if (seenRegIds.has(idLower)) {
      addError(errors, regDisplay, `${entryPrefix}.id`, `Duplicate plugin id "${entry.id}" in registry.json (case-insensitive collision with plugins[${seenRegIds.get(idLower)}])`, "Remove duplicate plugin directories and regenerate registry.json");
    } else {
      seenRegIds.set(idLower, pIdx);
    }

    const matchedPlugin = pluginByIdLower.get(idLower);
    if (!matchedPlugin) {
      addError(errors, regDisplay, `${entryPrefix}.id`, `Registry entry "${entry.id}" has no matching plugin directory under plugins/`, 'Run "node scripts/build-registry.mjs" to sync registry.json with plugins/');
    }
    if (!Array.isArray(entry.files) || entry.files.length === 0) {
      addError(errors, regDisplay, `${entryPrefix}.files`, `Registry entry "${entry.id}" has no files listed`, 'Run "node scripts/build-registry.mjs" to regenerate registry.json');
      return;
    }

    const regFilePaths = new Set();
    entry.files.forEach((file, fIdx) => {
      const fField = `${entryPrefix}.files[${fIdx}]`;
      const pathErr = validateRelativePath(file?.path);
      if (pathErr) {
        addError(errors, regDisplay, `${fField}.path`, pathErr, "Use POSIX '/' relative paths in registry.json file entries");
      } else {
        regFilePaths.add(file.path);
      }

      const urlErr = validateRelativePath(file?.url);
      if (urlErr) {
        addError(errors, regDisplay, `${fField}.url`, urlErr, "Use POSIX '/' relative paths in registry.json file URLs");
        return;
      }

      const abs = path.join(rootDir, ...file.url.split("/"));
      if (!fs.existsSync(abs)) {
        addError(errors, regDisplay, `${fField}.url`, `Referenced file "${file.url}" does not exist on disk`, 'Restore the missing file or run "node scripts/build-registry.mjs"');
        return;
      }

      if (matchedPlugin?.realPluginDir) {
        let realTarget;
        try {
          realTarget = fs.realpathSync(abs);
        } catch {
          addError(errors, regDisplay, `${fField}.url`, `Referenced file "${file.url}" is a broken symlink`, "Replace the broken symlink with a regular file inside the plugin directory");
          return;
        }
        if (!isInsideDir(matchedPlugin.realPluginDir, realTarget)) {
          addError(errors, regDisplay, `${fField}.url`, `Referenced file "${file.url}" resolves outside the plugin directory`, "Ensure all packaged plugin files live inside the plugin directory");
          return;
        }
      }

      const bytes = fs.readFileSync(abs);
      const sha = crypto.createHash("sha256").update(bytes).digest("hex");
      if (sha !== file.sha256) {
        addError(errors, regDisplay, `${fField}.sha256`, `SHA-256 mismatch for "${file.url}" (expected ${file.sha256}, actual ${sha})`, 'Run "node scripts/build-registry.mjs" to update SHA-256 digests');
      }
      if (bytes.length !== file.size) {
        addError(errors, regDisplay, `${fField}.size`, `Byte length mismatch for "${file.url}" (expected ${file.size}, actual ${bytes.length})`, 'Run "node scripts/build-registry.mjs" to update file sizes');
      }
    });

    if (matchedPlugin) {
      for (const relFile of matchedPlugin.regularFiles) {
        if (!regFilePaths.has(relFile)) {
          addError(errors, regDisplay, `${entryPrefix}.files`, `File "${relFile}" in ${matchedPlugin.displayDir} is missing from registry.json`, 'Run "node scripts/build-registry.mjs" to include all plugin files');
        }
      }
    }
  });

  for (const item of auditedPlugins) {
    const id = item.manifest?.id;
    if (typeof id === "string" && id.trim() && !seenRegIds.has(id.trim().toLowerCase())) {
      addError(errors, regDisplay, "plugins", `Plugin "${id}" (${item.manifestDisplay}) is missing from registry.json`, 'Run "node scripts/build-registry.mjs" to add the plugin to registry.json');
    }
  }
}

async function auditSinglePluginDir(pluginDir, rootDir = path.dirname(pluginDir)) {
  const errors = [];
  const absDir = path.resolve(pluginDir);
  const displayDir = toPosixDisplay(rootDir, absDir);
  const manifestDisplay = `${displayDir}/plugin.json`;

  const { realPluginDir, regularFiles } = scanPluginDirFiles(absDir, displayDir, errors);
  checkPluginReadme(absDir, displayDir, realPluginDir, errors);
  const { manifest, canProbeRpc } = validateManifestStatic(absDir, manifestDisplay, realPluginDir, errors);
  if (manifest && canProbeRpc) await probePluginRpc(absDir, manifest, manifestDisplay, errors);

  return { errors, plugin: { dir: absDir, displayDir, manifestDisplay, realPluginDir, regularFiles, manifest } };
}

async function auditRepo(rootDir) {
  const errors = [];
  const pluginsRoot = path.join(rootDir, "plugins");
  if (!fs.existsSync(pluginsRoot)) {
    addError(errors, "plugins", "<dir>", "Missing plugins/ directory", "Run this script from the repository root or pass --dir <pluginDir>");
    return { errors, auditedPlugins: [] };
  }

  const dirs = fs.readdirSync(pluginsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  const auditedPlugins = [];
  for (const dirEntry of dirs) {
    const pluginDir = path.join(pluginsRoot, dirEntry.name);
    const displayDir = `plugins/${dirEntry.name}`;
    const manifestDisplay = `${displayDir}/plugin.json`;
    const { realPluginDir, regularFiles } = scanPluginDirFiles(pluginDir, displayDir, errors);
    checkPluginReadme(pluginDir, displayDir, realPluginDir, errors);
    const { manifest, canProbeRpc } = validateManifestStatic(pluginDir, manifestDisplay, realPluginDir, errors);
    auditedPlugins.push({ dir: pluginDir, displayDir, manifestDisplay, realPluginDir, regularFiles, manifest, canProbeRpc });
  }

  checkCrossPluginCollisions(auditedPlugins, errors);
  auditRegistry(rootDir, auditedPlugins, errors);

  for (const item of auditedPlugins) {
    if (item.manifest && item.canProbeRpc) {
      await probePluginRpc(item.dir, item.manifest, item.manifestDisplay, errors);
    }
  }

  return { errors, auditedPlugins };
}

function makeMinimalAdapter(overrides = {}) {
  const caps = overrides.capabilities || {
    discover: true, launch: true, resume: true, models: true, history: true, approvals: false,
  };
  const probeError =
    overrides.probeError !== undefined
      ? overrides.probeError
      : "alpha CLI not found in ALPHA_BINARY or PATH. Install with 'npm install -g alpha-cli' or set ALPHA_BINARY.";
  const protocolVersion = overrides.protocolVersion !== undefined ? overrides.protocolVersion : "1.0";
  return [
    'import readline from "node:readline";',
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
    'rl.on("line", (line) => {',
    "  const t = line.trim(); if (!t) return;",
    "  const { id, method } = JSON.parse(t);",
    `  if (method === "initialize") send({ jsonrpc: "2.0", id, result: { protocolVersion: ${JSON.stringify(protocolVersion)}, capabilities: ${JSON.stringify(caps)} } });`,
    `  else if (method === "agenthub/probe") send({ jsonrpc: "2.0", id, result: { available: false, binary_path: null, version: null, error: ${JSON.stringify(probeError)} } });`,
    '  else if (method === "agenthub/discover") send({ jsonrpc: "2.0", id, result: { sessions: [] } });',
    '  else if (method === "agenthub/models") send({ jsonrpc: "2.0", id, result: { models: [] } });',
    `  else if (method === "agenthub/history" && ${!overrides.omitHistory}) send({ jsonrpc: "2.0", id, result: { items: [] } });`,
    '  else send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });',
    "});",
    "",
  ].join("\n");
}

function writeFixturePlugin(
  pluginDir,
  manifest,
  adapterCode = makeMinimalAdapter(),
  includeIcon = true,
  readmeContent = "# Fixture Plugin\n\nSetup, environment variables, and verification notes.\n",
) {
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  if (adapterCode !== null) fs.writeFileSync(path.join(pluginDir, "adapter.mjs"), adapterCode, "utf8");
  if (includeIcon) fs.writeFileSync(path.join(pluginDir, "icon.svg"), "<svg></svg>\n", "utf8");
  if (readmeContent !== null) fs.writeFileSync(path.join(pluginDir, "README.md"), readmeContent, "utf8");
}

function buildFixtureRegistry(repoDir, pluginEntries) {
  const plugins = pluginEntries.map(({ dirName, manifest, fileOverrides = {} }) => {
    const pluginDir = path.join(repoDir, "plugins", dirName);
    const files = fs
      .readdirSync(pluginDir)
      .filter((name) => !/^readme/i.test(name))
      .sort()
      .map((name) => {
        const bytes = fs.readFileSync(path.join(pluginDir, name));
        return {
          path: name,
          url: `plugins/${dirName}/${name}`,
          sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
          ...(fileOverrides[name] || {}),
        };
      });
    return { id: manifest.id, files };
  });
  fs.writeFileSync(path.join(repoDir, "registry.json"), JSON.stringify({ schema_version: 1, name: "Fixture", plugins }, null, 2) + "\n", "utf8");
}

const baseManifest = (overrides = {}) => ({
  schema_version: 1,
  id: "alpha_agent",
  name: "Alpha Agent",
  version: "1.0.0",
  session_prefix: "alpha_",
  icon: "icon.svg",
  aliases: ["alpha_cli"],
  runtime: { protocol: "acp", command: "node", args: ["adapter.mjs"], env: {} },
  capabilities: { discover: true, launch: true, resume: true, models: true, history: true, approvals: false },
  ...overrides,
});

async function runSelfTest() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-manifest-selftest-"));
  const failures = [];
  const expect = (label, condition, detail = "") => {
    if (!condition) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  };
  const hasDiag = (errors, needle) => errors.some((e) => e.includes(needle) && e.includes(" - ") && e.includes("Fix:"));

  try {
    // 0. Valid baseline fixture
    const validRepo = path.join(tmpRoot, "valid-repo");
    const mValid = baseManifest();
    writeFixturePlugin(path.join(validRepo, "plugins", "alpha"), mValid);
    buildFixtureRegistry(validRepo, [{ dirName: "alpha", manifest: mValid }]);
    const validRes = await auditRepo(validRepo);
    expect("valid-baseline", validRes.errors.length === 0, validRes.errors.join("; "));

    // 1. Defect Class 1: Duplicate plugin id (case-insensitive across dirs & registry.json)
    const dupRepo = path.join(tmpRoot, "dup-id-repo");
    const m1 = baseManifest({ id: "alpha_agent", session_prefix: "alpha_", aliases: ["alpha_one"] });
    const m2 = baseManifest({ id: "ALPHA_AGENT", session_prefix: "beta_", aliases: ["beta_one"] });
    writeFixturePlugin(path.join(dupRepo, "plugins", "alpha1"), m1);
    writeFixturePlugin(path.join(dupRepo, "plugins", "alpha2"), m2);
    buildFixtureRegistry(dupRepo, [{ dirName: "alpha1", manifest: m1 }, { dirName: "alpha2", manifest: m2 }]);
    const dupRes = await auditRepo(dupRepo);
    expect("defect-1-dup-plugin-id", hasDiag(dupRes.errors, "plugins/alpha2/plugin.json:id"), dupRes.errors.join("; "));
    expect("defect-1-dup-registry-id", hasDiag(dupRes.errors, "registry.json:plugins[1].id"), dupRes.errors.join("; "));

    // 2. Defect Class 2: Cross-plugin alias & overlapping prefix collisions
    const colRepo = path.join(tmpRoot, "collision-repo");
    const c1 = baseManifest({ id: "delta_one", session_prefix: "delta_", aliases: ["shared_alias"] });
    const c2 = baseManifest({ id: "gamma_two", session_prefix: "delta_sub_", aliases: ["SHARED_ALIAS"] });
    writeFixturePlugin(path.join(colRepo, "plugins", "delta"), c1);
    writeFixturePlugin(path.join(colRepo, "plugins", "gamma"), c2);
    buildFixtureRegistry(colRepo, [{ dirName: "delta", manifest: c1 }, { dirName: "gamma", manifest: c2 }]);
    const colRes = await auditRepo(colRepo);
    expect("defect-2-alias-collision", hasDiag(colRes.errors, "plugins/gamma/plugin.json:aliases[0]"), colRes.errors.join("; "));
    expect("defect-2-prefix-overlap", hasDiag(colRes.errors, "plugins/gamma/plugin.json:session_prefix"), colRes.errors.join("; "));
    const implicitPrefixes = getEffectivePrefixes({ id: "delta", session_prefixes: ["legacy_"] });
    expect("implicit-prefix-with-legacy", implicitPrefixes.map(({ key }) => key).join(",") === "delta_,legacy_");

    // 3. Defect Class 3: Runner identifier bounds, reserved ID, unsafe path, symlink escape, hash/size mismatch
    const parityRepo = path.join(tmpRoot, "parity-repo");
    const mParity = baseManifest({ id: "codex", session_prefix: "ab_", aliases: ["xy"], icon: "sub\\icon.svg" });
    const parityPluginDir = path.join(parityRepo, "plugins", "bad-parity");
    writeFixturePlugin(parityPluginDir, mParity);
    const outsideFile = path.join(tmpRoot, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "secret\n", "utf8");
    let symlinkTested = false;
    try {
      fs.symlinkSync(outsideFile, path.join(parityPluginDir, "escape.txt"));
      symlinkTested = true;
    } catch {
      // Symlinks may be restricted on some Windows setups
    }
    buildFixtureRegistry(parityRepo, [{
      dirName: "bad-parity",
      manifest: mParity,
      fileOverrides: { "adapter.mjs": { sha256: "0".repeat(64), size: 999999 } },
    }]);
    const parityRes = await auditRepo(parityRepo);
    expect("defect-3-reserved-id", hasDiag(parityRes.errors, "plugins/bad-parity/plugin.json:id"), parityRes.errors.join("; "));
    expect("defect-3-short-prefix", hasDiag(parityRes.errors, "plugins/bad-parity/plugin.json:session_prefix"), parityRes.errors.join("; "));
    expect("defect-3-short-alias", hasDiag(parityRes.errors, "plugins/bad-parity/plugin.json:aliases[0]"), parityRes.errors.join("; "));
    expect("defect-3-windows-path", hasDiag(parityRes.errors, "plugins/bad-parity/plugin.json:icon"), parityRes.errors.join("; "));
    if (symlinkTested) {
      expect("defect-3-symlink-escape", hasDiag(parityRes.errors, "plugins/bad-parity/escape.txt:<symlink>"), parityRes.errors.join("; "));
    }
    expect("defect-3-sha256-mismatch", hasDiag(parityRes.errors, ".sha256"), parityRes.errors.join("; "));
    expect("defect-3-size-mismatch", hasDiag(parityRes.errors, ".size"), parityRes.errors.join("; "));

    // 4. Defect Class 4: Runtime security parity & missing assets
    const secDir = path.join(tmpRoot, "sec-plugin");
    const mSec = baseManifest({
      id: "sec_bad",
      session_prefix: "secbad_",
      icon: "missing-icon.svg",
      runtime: {
        protocol: "acp",
        command: "node",
        args: ["missing-adapter.mjs", "--eval=1", "--require", "evil"],
        env: { NODE_OPTIONS: "--inspect", PATH: "/tmp/evil", LD_PRELOAD: "/tmp/x.so", "BAD KEY": "x", NON_STRING: 123 },
      },
    });
    writeFixturePlugin(secDir, mSec, null, false);
    const secRes = await auditSinglePluginDir(secDir, tmpRoot);
    expect("defect-4-env-node-options", hasDiag(secRes.errors, "plugin.json:runtime.env.NODE_OPTIONS"), secRes.errors.join("; "));
    expect("defect-4-env-path", hasDiag(secRes.errors, "plugin.json:runtime.env.PATH"), secRes.errors.join("; "));
    expect("defect-4-env-ld-preload", hasDiag(secRes.errors, "plugin.json:runtime.env.LD_PRELOAD"), secRes.errors.join("; "));
    expect("defect-4-env-invalid-key", hasDiag(secRes.errors, "plugin.json:runtime.env.BAD KEY"), secRes.errors.join("; "));
    expect("defect-4-env-non-string", hasDiag(secRes.errors, "plugin.json:runtime.env.NON_STRING"), secRes.errors.join("; "));
    expect("defect-4-forbidden-eval", hasDiag(secRes.errors, "plugin.json:runtime.args[1]"), secRes.errors.join("; "));
    expect("defect-4-forbidden-require", hasDiag(secRes.errors, "plugin.json:runtime.args[2]"), secRes.errors.join("; "));
    expect("defect-4-missing-entrypoint", hasDiag(secRes.errors, "plugin.json:runtime.args[0]"), secRes.errors.join("; "));
    expect("defect-4-missing-icon", hasDiag(secRes.errors, "plugin.json:icon"), secRes.errors.join("; "));

    // 4b. Non-boolean standard capability declarations (string, number, null) vs omitted capabilities
    const capBadDir = path.join(tmpRoot, "cap-type-bad-plugin");
    const mCapBad = baseManifest({
      id: "cap_bad",
      session_prefix: "capbad_",
      capabilities: { discover: true, models: 1, history: "true", approvals: null },
    });
    writeFixturePlugin(capBadDir, mCapBad);
    const capBadRes = await auditSinglePluginDir(capBadDir, tmpRoot);
    expect("cap-type-string", hasDiag(capBadRes.errors, "plugin.json:capabilities.history"), capBadRes.errors.join("; "));
    expect("cap-type-number", hasDiag(capBadRes.errors, "plugin.json:capabilities.models"), capBadRes.errors.join("; "));
    expect("cap-type-null", hasDiag(capBadRes.errors, "plugin.json:capabilities.approvals"), capBadRes.errors.join("; "));
    expect(
      "cap-type-omitted-not-flagged",
      !capBadRes.errors.some((e) => e.includes("capabilities.launch") || e.includes("capabilities.resume") || e.includes("capabilities.discover")),
      capBadRes.errors.join("; ")
    );

    const capOmittedDir = path.join(tmpRoot, "cap-omitted-ok-plugin");
    const mCapOmitted = baseManifest({
      id: "cap_omitted",
      session_prefix: "capomit_",
      capabilities: { discover: true },
    });
    writeFixturePlugin(capOmittedDir, mCapOmitted);
    const capOmittedRes = await auditSinglePluginDir(capOmittedDir, tmpRoot);
    expect("cap-omitted-allowed", capOmittedRes.errors.length === 0, capOmittedRes.errors.join("; "));

    for (const category of ["tool", "gateway"]) {
      const dir = path.join(tmpRoot, `bad-${category}`);
      writeFixturePlugin(dir, baseManifest({ category, capabilities: { launch: true } }));
      const { errors } = await auditSinglePluginDir(dir, tmpRoot);
      for (const key of CAPABILITY_KEYS) {
        expect(`${category}-${key}`, hasDiag(errors, `plugin.json:capabilities.${key}`), errors.join("; "));
      }
      const enabled = Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, true]));
      writeFixturePlugin(dir, baseManifest({ category, capabilities: enabled }));
      const blocked = await auditSinglePluginDir(dir, tmpRoot);
      const requiredFalse = category === "tool"
        ? ["launch", "resume", "approvals"]
        : ["launch", "resume", "approvals", "discover", "history"];
      for (const key of requiredFalse) {
        expect(`${category}-blocked-${key}`, hasDiag(blocked.errors, `plugin.json:capabilities.${key}`), blocked.errors.join("; "));
      }
    }

    // 4c. Runner parity: AGENTHUB_* env keys, TLS & proxy env keys, unknown capabilities, invalid category, non-SemVer version & min_runner_version
    const runnerParityDir = path.join(tmpRoot, "runner-parity-bad-plugin");
    const mRunnerParity = baseManifest({
      id: "runner_parity_bad",
      session_prefix: "rparity_",
      version: "1.0",
      min_runner_version: "2.8",
      category: "custom",
      runtime: {
        protocol: "acp",
        command: "node",
        args: ["adapter.mjs"],
        env: {
          AGENTHUB_ALLOW_NATIVE_PLUGINS: "1",
          agenthub_token: "secret",
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
          NODE_EXTRA_CA_CERTS: "/tmp/ca.pem",
          SSL_CERT_FILE: "/tmp/cert.pem",
          SSL_CERT_DIR: "/tmp/certs",
          HTTP_PROXY: "http://127.0.0.1:8080",
          https_proxy: "http://127.0.0.1:8443",
          ALL_PROXY: "socks5://127.0.0.1:1080",
          NO_PROXY: "localhost",
        },
      },
      capabilities: {
        discover: true,
        launch: true,
        resume: true,
        models: true,
        history: true,
        approvals: false,
        streaming: true,
      },
    });
    writeFixturePlugin(runnerParityDir, mRunnerParity);
    const runnerParityRes = await auditSinglePluginDir(runnerParityDir, tmpRoot);
    expect("runner-parity-version-semver", hasDiag(runnerParityRes.errors, "plugin.json:version"), runnerParityRes.errors.join("; "));
    expect("runner-parity-min-runner-semver", hasDiag(runnerParityRes.errors, "plugin.json:min_runner_version"), runnerParityRes.errors.join("; "));
    expect("runner-parity-category", hasDiag(runnerParityRes.errors, "plugin.json:category"), runnerParityRes.errors.join("; "));
    expect("runner-parity-unknown-cap", hasDiag(runnerParityRes.errors, "plugin.json:capabilities.streaming"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-agenthub-upper", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.AGENTHUB_ALLOW_NATIVE_PLUGINS"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-agenthub-lower", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.agenthub_token"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-tls-reject", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.NODE_TLS_REJECT_UNAUTHORIZED"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-tls-ca", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.NODE_EXTRA_CA_CERTS"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-ssl-file", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.SSL_CERT_FILE"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-ssl-dir", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.SSL_CERT_DIR"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-http-proxy", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.HTTP_PROXY"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-https-proxy", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.https_proxy"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-all-proxy", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.ALL_PROXY"), runnerParityRes.errors.join("; "));
    expect("runner-parity-env-no-proxy", hasDiag(runnerParityRes.errors, "plugin.json:runtime.env.NO_PROXY"), runnerParityRes.errors.join("; "));

    // 5. Defect Class 5: Live stdio capability-to-RPC mismatch & -32601
    const rpcDir = path.join(tmpRoot, "rpc-bad-plugin");
    const mRpc = baseManifest({ id: "rpc_bad", session_prefix: "rpcbad_" });
    const badAdapter = makeMinimalAdapter({
      capabilities: { discover: true, launch: true, resume: true, models: false, history: true, approvals: false },
      omitHistory: true,
    });
    writeFixturePlugin(rpcDir, mRpc, badAdapter, true);
    const rpcRes = await auditSinglePluginDir(rpcDir, tmpRoot);
    expect("defect-5-cap-mismatch", hasDiag(rpcRes.errors, "plugin.json:capabilities.models"), rpcRes.errors.join("; "));
    expect("defect-5-rpc-32601", hasDiag(rpcRes.errors, "plugin.json:capabilities.history"), rpcRes.errors.join("; "));

    // 5b. Host env isolation (synthetic marker must NOT leak) + allowed manifest env pass-through
    const hadMarker = Object.prototype.hasOwnProperty.call(process.env, "REVIEW_FIXTURE_MARKER");
    const prevMarker = process.env.REVIEW_FIXTURE_MARKER;
    process.env.REVIEW_FIXTURE_MARKER = "synthetic-host-env-marker-do-not-inherit";
    try {
      const isoDir = path.join(tmpRoot, "env-iso-plugin");
      const mIso = baseManifest({
        id: "env_iso",
        session_prefix: "enviso_",
        runtime: { protocol: "acp", command: "node", args: ["adapter.mjs"], env: { ALLOWED_AUDIT_FLAG: "present" } },
      });
      const isoAdapter = [
        'import readline from "node:readline";',
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        'rl.on("line", (line) => {',
        "  const t = line.trim(); if (!t) return;",
        "  const { id, method } = JSON.parse(t);",
        '  if (method === "initialize") {',
        '    const leaked = Object.hasOwn(process.env, "REVIEW_FIXTURE_MARKER") || Boolean(process.env.PATH);',
        '    const allowedOk = process.env.ALLOWED_AUDIT_FLAG === "present";',
        "    const tmpOk = typeof process.env.HOME === 'string' && typeof process.env.TMPDIR === 'string' && process.env.TMPDIR.startsWith(process.env.HOME);",
        "    if (leaked || !allowedOk || !tmpOk) {",
        '      send({ jsonrpc: "2.0", id, error: { code: -32000, message: `isolation_failed:leaked=${leaked},allowedOk=${allowedOk},tmpOk=${tmpOk}` } });',
        "    } else {",
        `      send({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", capabilities: ${JSON.stringify(mIso.capabilities)} } });`,
        "    }",
        '  } else if (method === "agenthub/probe") send({ jsonrpc: "2.0", id, result: { available: false, binary_path: null, version: null, error: "env_iso CLI not found. Set ENV_ISO_BINARY." } });',
        '  else if (method === "agenthub/discover") send({ jsonrpc: "2.0", id, result: { sessions: [] } });',
        '  else if (method === "agenthub/models") send({ jsonrpc: "2.0", id, result: { models: [] } });',
        '  else if (method === "agenthub/history") send({ jsonrpc: "2.0", id, result: { items: [] } });',
        '  else send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });',
        "});",
        "",
      ].join("\n");
      writeFixturePlugin(isoDir, mIso, isoAdapter, true);
      const isoRes = await auditSinglePluginDir(isoDir, tmpRoot);
      expect("env-isolation-no-marker-leak", isoRes.errors.length === 0, isoRes.errors.join("; "));
    } finally {
      if (hadMarker) process.env.REVIEW_FIXTURE_MARKER = prevMarker;
      else delete process.env.REVIEW_FIXTURE_MARKER;
    }

    // 5c. Raw child stderr must NOT leak into audit error output
    const stderrDir = path.join(tmpRoot, "stderr-crash-plugin");
    const mStderr = baseManifest({ id: "stderr_bad", session_prefix: "stderrbad_" });
    const crashAdapter = 'process.stderr.write("RAW_STDERR_SENTINEL_DO_NOT_LOG\\n"); process.exit(1);\n';
    writeFixturePlugin(stderrDir, mStderr, crashAdapter, true);
    const stderrRes = await auditSinglePluginDir(stderrDir, tmpRoot);
    expect("stderr-crash-detected", hasDiag(stderrRes.errors, "plugin.json:runtime.rpc.initialize"), stderrRes.errors.join("; "));
    expect("stderr-raw-suppressed", !stderrRes.errors.some((e) => e.includes("RAW_STDERR_SENTINEL_DO_NOT_LOG")), stderrRes.errors.join("; "));
    expect("stderr-suppressed-note", stderrRes.errors.some((e) => e.includes("suppressed")), stderrRes.errors.join("; "));

    // 5d. Internal symlinks (entrypoint & icon) must be rejected
    const internalEntrySymDir = path.join(tmpRoot, "internal-entry-symlink-plugin");
    writeFixturePlugin(internalEntrySymDir, baseManifest({ id: "sym_entry", session_prefix: "symentry_" }), null, true);
    fs.writeFileSync(path.join(internalEntrySymDir, "real-adapter.mjs"), makeMinimalAdapter(), "utf8");
    let entrySymlinkTested = false;
    try {
      fs.symlinkSync("real-adapter.mjs", path.join(internalEntrySymDir, "adapter.mjs"));
      entrySymlinkTested = true;
    } catch {
      // Symlinks may be restricted on some Windows setups
    }
    if (entrySymlinkTested) {
      const symEntryRes = await auditSinglePluginDir(internalEntrySymDir, tmpRoot);
      expect("internal-entrypoint-symlink-field", hasDiag(symEntryRes.errors, "plugin.json:runtime.args[0]"), symEntryRes.errors.join("; "));
      expect("internal-entrypoint-symlink-scan", hasDiag(symEntryRes.errors, "adapter.mjs:<symlink>"), symEntryRes.errors.join("; "));
    }

    const internalIconSymDir = path.join(tmpRoot, "internal-icon-symlink-plugin");
    writeFixturePlugin(internalIconSymDir, baseManifest({ id: "sym_icon", session_prefix: "symicon_" }), makeMinimalAdapter(), false);
    fs.writeFileSync(path.join(internalIconSymDir, "real-icon.svg"), "<svg></svg>\n", "utf8");
    let iconSymlinkTested = false;
    try {
      fs.symlinkSync("real-icon.svg", path.join(internalIconSymDir, "icon.svg"));
      iconSymlinkTested = true;
    } catch {
      // Symlinks may be restricted on some Windows setups
    }
    if (iconSymlinkTested) {
      const symIconRes = await auditSinglePluginDir(internalIconSymDir, tmpRoot);
      expect("internal-icon-symlink-field", hasDiag(symIconRes.errors, "plugin.json:icon"), symIconRes.errors.join("; "));
      expect("internal-icon-symlink-scan", hasDiag(symIconRes.errors, "icon.svg:<symlink>"), symIconRes.errors.join("; "));
    }

    // 5e. protocolVersion acceptance (positive integer) and rejection (0, negative, float, empty/whitespace, null, boolean)
    const pvIntDir = path.join(tmpRoot, "pv-int-ok-plugin");
    writeFixturePlugin(
      pvIntDir,
      baseManifest({ id: "pv_int_ok", session_prefix: "pvintok_" }),
      makeMinimalAdapter({ protocolVersion: 1 }),
      true,
    );
    const pvIntRes = await auditSinglePluginDir(pvIntDir, tmpRoot);
    expect("protocol-version-positive-int-ok", pvIntRes.errors.length === 0, pvIntRes.errors.join("; "));

    for (const [label, badVersion] of [
      ["zero", 0],
      ["negative", -1],
      ["float", 1.5],
      ["empty-string", ""],
      ["whitespace-string", "   "],
      ["null", null],
      ["boolean", true],
    ]) {
      const pvBadDir = path.join(tmpRoot, `pv-bad-${label}-plugin`);
      writeFixturePlugin(
        pvBadDir,
        baseManifest({ id: `pv_bad_${label.replace(/-/g, "_")}`, session_prefix: `pvbad_${label.slice(0, 6)}_` }),
        makeMinimalAdapter({ protocolVersion: badVersion }),
        true,
      );
      const pvBadRes = await auditSinglePluginDir(pvBadDir, tmpRoot);
      expect(
        `protocol-version-reject-${label}`,
        hasDiag(pvBadRes.errors, "plugin.json:runtime.rpc.initialize.protocolVersion"),
        pvBadRes.errors.join("; "),
      );
    }

    // 6. Defect Class 6: Single-pass collection confirmed across multiple simultaneous faults
    expect("defect-6-single-pass-count", secRes.errors.length >= 9, `expected >=9 errors, got ${secRes.errors.length}`);

    // 7. Defect Class 7: Missing/empty README.md & non-English or non-actionable probe errors
    const noReadmeDir = path.join(tmpRoot, "no-readme-plugin");
    writeFixturePlugin(noReadmeDir, baseManifest({ id: "no_readme", session_prefix: "noread_" }), makeMinimalAdapter(), true, null);
    const noReadmeRes = await auditSinglePluginDir(noReadmeDir, tmpRoot);
    expect("defect-7-missing-readme", hasDiag(noReadmeRes.errors, "no-readme-plugin/README.md:<file>"), noReadmeRes.errors.join("; "));

    const emptyReadmeDir = path.join(tmpRoot, "empty-readme-plugin");
    writeFixturePlugin(emptyReadmeDir, baseManifest({ id: "empty_readme", session_prefix: "emread_" }), makeMinimalAdapter(), true, "   \n");
    const emptyReadmeRes = await auditSinglePluginDir(emptyReadmeDir, tmpRoot);
    expect("defect-7-empty-readme", hasDiag(emptyReadmeRes.errors, "empty-readme-plugin/README.md:<file>"), emptyReadmeRes.errors.join("; "));

    const zhProbeDir = path.join(tmpRoot, "zh-probe-plugin");
    writeFixturePlugin(
      zhProbeDir,
      baseManifest({ id: "zh_probe", session_prefix: "zhprob_" }),
      makeMinimalAdapter({ probeError: "alpha CLI 未找到，请安装 alpha 或设置 ALPHA_BINARY" }),
      true,
    );
    const zhProbeRes = await auditSinglePluginDir(zhProbeDir, tmpRoot);
    expect("defect-7-chinese-probe-error", hasDiag(zhProbeRes.errors, "plugin.json:runtime.rpc.agenthub/probe.error"), zhProbeRes.errors.join("; "));

    const vagueProbeDir = path.join(tmpRoot, "vague-probe-plugin");
    writeFixturePlugin(
      vagueProbeDir,
      baseManifest({ id: "vague_probe", session_prefix: "vaguep_" }),
      makeMinimalAdapter({ probeError: "CLI not found in PATH" }),
      true,
    );
    const vagueProbeRes = await auditSinglePluginDir(vagueProbeDir, tmpRoot);
    expect("defect-7-vague-probe-error", hasDiag(vagueProbeRes.errors, "plugin.json:runtime.rpc.agenthub/probe.error"), vagueProbeRes.errors.join("; "));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error("check-plugin-manifests: --self-test FAILED:");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log("PASS: check-plugin-manifests --self-test (all 7 defect classes + valid baseline verified)");
}

function parseArgs(argv) {
  let dir = null;
  let root = null;
  let selfTest = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("--dir requires a plugin directory path");
      dir = path.resolve(next);
      i += 1;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a repository root path");
      root = path.resolve(next);
      i += 1;
    } else if (arg === "--self-test") {
      selfTest = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (selfTest && (dir || root)) {
    throw new Error("--self-test cannot be combined with --dir or --root");
  }
  return { dir, root, selfTest };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`check-plugin-manifests: ${err.message}`);
    console.error("Usage: node scripts/check-plugin-manifests.mjs [--dir <pluginDir> | --root <repoDir> | --self-test]");
    process.exit(1);
  }

  if (opts.selfTest) {
    await runSelfTest();
    return;
  }

  if (opts.dir) {
    const { errors, plugin } = await auditSinglePluginDir(opts.dir, process.cwd());
    if (errors.length > 0) {
      for (const err of errors) console.error(err);
      console.error(`FAIL: check-plugin-manifests found ${errors.length} error(s) in ${plugin.displayDir}`);
      process.exit(1);
    }
    console.log(`PASS: check-plugin-manifests audited plugin "${plugin.manifest?.id}" (${plugin.displayDir})`);
    return;
  }

  const rootDir = opts.root ?? DEFAULT_ROOT;
  const { errors, auditedPlugins } = await auditRepo(rootDir);
  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    console.error(`FAIL: check-plugin-manifests found ${errors.length} error(s) across ${auditedPlugins.length} plugin(s)`);
    process.exit(1);
  }
  const ids = auditedPlugins.map((p) => p.manifest?.id).filter(Boolean).join(", ");
  console.log(`PASS: check-plugin-manifests audited ${auditedPlugins.length} plugin(s) (${ids}) and registry.json`);
}

main();
