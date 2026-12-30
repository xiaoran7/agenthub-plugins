import fs from "node:fs";
import path from "node:path";

export const ALLOWED_CATEGORIES = Object.freeze(["agent", "gateway", "tool"]);
export const CAPABILITY_KEYS = Object.freeze([
  "discover",
  "launch",
  "resume",
  "models",
  "history",
  "approvals",
]);
export const DEFAULT_MIN_RUNNER_VERSION = "2.8.0";

export const PLUGIN_ID_RE = /^[a-z][a-z0-9_-]{1,63}$/;
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export const RESERVED_NATIVE_AGENT_IDS = Object.freeze([
  "antigravity",
  "codex",
  "claude_desktop",
  "claude_code",
  "claude",
  "deepseek_harness",
  "acp",
]);

export const RESERVED_IDENTIFIER_PREFIXES = Object.freeze([
  "codex",
  "claude_",
  "antigravity_",
  "acp_",
  "deepseek_harness",
]);

export const FORBIDDEN_RUNTIME_ENV_PREFIXES = Object.freeze(["AGENTHUB_"]);

export const FORBIDDEN_RUNTIME_ENV_KEYS = Object.freeze([
  "NODE_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SHELL",
  "IFS",
  "BASH_ENV",
  "ENV",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SSL_KEYLOG_FILE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

export const FORBIDDEN_NODE_FLAGS = Object.freeze([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "-C",
  "--conditions",
  "--import",
  "--loader",
  "--experimental-loader",
  "--experimental-vm-modules",
  "--env-file",
  "--env-file-if-exists",
  "--inspect",
  "--inspect-brk",
  "--inspect-port",
  "--inspect-wait",
]);

export const FORBIDDEN_NODE_FLAG_PREFIXES = Object.freeze([
  "--eval=",
  "--print=",
  "--require=",
  "--conditions=",
  "--import=",
  "--loader=",
  "--experimental-loader=",
  "--env-file=",
  "--env-file-if-exists=",
  "--inspect=",
  "--inspect-brk=",
  "--inspect-port=",
  "--inspect-wait=",
]);

export const MAX_PLUGIN_FILES = 256;
export const MAX_PLUGIN_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_PLUGIN_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;

const ALLOWED_CATEGORY_SET = new Set(ALLOWED_CATEGORIES);
const RESERVED_NATIVE_AGENT_ID_SET = new Set(RESERVED_NATIVE_AGENT_IDS);
const FORBIDDEN_RUNTIME_ENV_KEY_SET = new Set(FORBIDDEN_RUNTIME_ENV_KEYS);
const FORBIDDEN_NODE_FLAG_SET = new Set(FORBIDDEN_NODE_FLAGS);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatError(context, message) {
  return context ? `${context}: ${message}` : message;
}

export function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isReservedNativeAgent(id) {
  if (typeof id !== "string") return false;
  return RESERVED_NATIVE_AGENT_ID_SET.has(id.trim().toLowerCase());
}

export function isForbiddenRuntimeEnvKey(key) {
  if (typeof key !== "string") return false;
  const upper = key.trim().toUpperCase();
  return (
    FORBIDDEN_RUNTIME_ENV_KEY_SET.has(upper) ||
    FORBIDDEN_RUNTIME_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

export function isForbiddenNodeArg(arg) {
  if (typeof arg !== "string") return false;
  const trimmed = arg.trim();
  const eqIndex = trimmed.indexOf("=");
  const flag = eqIndex >= 0 ? trimmed.slice(0, eqIndex) : trimmed;
  return FORBIDDEN_NODE_FLAG_SET.has(flag);
}

export function validatePluginId(id, context = "") {
  if (typeof id !== "string" || !PLUGIN_ID_RE.test(id)) {
    throw new Error(formatError(context, `Invalid plugin id "${String(id)}"`));
  }
  if (isReservedNativeAgent(id)) {
    throw new Error(formatError(context, `Plugin id "${id}" is a reserved native agent id`));
  }
  return id;
}

export function validateSemver(value, fieldName = "version", context = "") {
  if (typeof value !== "string" || !SEMVER_RE.test(value)) {
    throw new Error(
      formatError(context, `Invalid SemVer for ${fieldName}: "${String(value)}"`),
    );
  }
  return value;
}

export function validateCategory(category, context = "") {
  if (category === undefined) {
    return "agent";
  }
  if (typeof category !== "string" || !ALLOWED_CATEGORY_SET.has(category)) {
    throw new Error(
      formatError(
        context,
        `Invalid category "${String(category)}" (expected one of: ${ALLOWED_CATEGORIES.join(", ")})`,
      ),
    );
  }
  return category;
}

export const NON_SESSION_BLOCKED_CAPABILITIES = Object.freeze({
  tool: Object.freeze(["launch", "resume", "approvals"]),
  gateway: Object.freeze(["launch", "resume", "approvals", "discover", "history"]),
});

export function validateCapabilities(capabilities, category, context = "") {
  if (capabilities !== undefined && !isPlainObject(capabilities)) {
    throw new Error(formatError(context, "capabilities must be a plain object"));
  }
  const caps = capabilities ?? {};
  for (const key of Object.keys(caps)) {
    if (!CAPABILITY_KEYS.includes(key)) {
      throw new Error(formatError(context, `Unknown v1 key in capabilities: ${key}`));
    }
  }
  for (const key of CAPABILITY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(caps, key) && caps[key] !== undefined) {
      if (typeof caps[key] !== "boolean") {
        throw new Error(
          formatError(
            context,
            `capabilities.${key} must be a boolean (got ${typeof caps[key]})`,
          ),
        );
      }
    }
  }
  if (Object.hasOwn(NON_SESSION_BLOCKED_CAPABILITIES, category)) {
    for (const key of NON_SESSION_BLOCKED_CAPABILITIES[category]) {
      if (caps[key] !== false) {
        throw new Error(
          formatError(
            context,
            `Category "${category}" requires explicit capabilities.${key} === false`,
          ),
        );
      }
    }
    for (const key of CAPABILITY_KEYS) {
      if (typeof caps[key] !== "boolean") {
        throw new Error(
          formatError(
            context,
            `Category "${category}" requires explicit boolean capabilities.${key}`,
          ),
        );
      }
    }
  }
  return caps;
}

export function getEffectivePrefixes(manifest) {
  const seen = new Set();
  const list = [];
  const add = (value, field) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !seen.has(key)) {
      seen.add(key);
      list.push({ value: trimmed, key, field });
    }
  };
  if (typeof manifest.session_prefix === "string") add(manifest.session_prefix, "session_prefix");
  if (!list.length && typeof manifest.id === "string" && manifest.id.trim()) {
    add(`${manifest.id.trim()}_`, "session_prefix");
  }
  if (Array.isArray(manifest.session_prefixes)) {
    manifest.session_prefixes.forEach((prefix, index) => add(prefix, `session_prefixes[${index}]`));
  }
  return list;
}

function validateAliases(aliases, context) {
  if (!Array.isArray(aliases)) {
    throw new Error(formatError(context, "aliases must be an array of strings"));
  }
  const seen = new Set();
  for (const alias of aliases) {
    const key = validateIdentifierToken(alias, "aliases", context).toLowerCase();
    if (seen.has(key)) throw new Error(formatError(context, `Duplicate alias "${alias}" within the same plugin`));
    seen.add(key);
  }
}

export function validateIdentifierToken(value, fieldName, context = "") {
  if (typeof value !== "string") {
    throw new Error(formatError(context, `${fieldName} entries must be strings`));
  }
  const trimmed = value.trim();
  if (trimmed.length < 4 || trimmed.length > 64) {
    throw new Error(
      formatError(
        context,
        `Invalid ${fieldName} "${value}": trimmed length must be 4..64 characters`,
      ),
    );
  }
  const lower = trimmed.toLowerCase();
  const bare = lower.replace(/_+$/, "");
  if (
    isReservedNativeAgent(lower) ||
    isReservedNativeAgent(bare) ||
    RESERVED_IDENTIFIER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  ) {
    throw new Error(
      formatError(context, `Reserved ${fieldName} "${trimmed}" conflicts with native agent`),
    );
  }
  return trimmed;
}

export function validateRelativePath(relPath, fieldName = "path", context = "") {
  if (typeof relPath !== "string") {
    throw new Error(formatError(context, `${fieldName} must be a string`));
  }
  const trimmed = relPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.includes("\0")
  ) {
    throw new Error(formatError(context, `Unsafe ${fieldName} "${relPath}"`));
  }
  for (const segment of trimmed.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new Error(formatError(context, `Unsafe ${fieldName} segment in "${relPath}"`));
    }
  }
  return trimmed;
}

export function validateRuntimeSpec(runtime, options = {}) {
  const { pluginDir = null, filePaths = null, context = "" } = options;
  if (!isPlainObject(runtime)) {
    throw new Error(formatError(context, "runtime must be a plain object"));
  }
  if (runtime.protocol !== "acp") {
    throw new Error(
      formatError(context, `Unsupported runtime.protocol "${String(runtime.protocol)}" (expected "acp")`),
    );
  }
  if (typeof runtime.command !== "string" || runtime.command.trim().toLowerCase() !== "node") {
    throw new Error(
      formatError(context, `Forbidden runtime.command "${String(runtime.command)}" (expected "node")`),
    );
  }
  if (!Array.isArray(runtime.args) || runtime.args.length === 0) {
    throw new Error(formatError(context, "runtime.args must be a non-empty array of strings"));
  }
  for (const arg of runtime.args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new Error(formatError(context, "runtime.args entries must be NUL-free strings"));
    }
  }

  const entrypoint = validateRelativePath(runtime.args[0], "runtime.args[0]", context);
  if (entrypoint.startsWith("-") || !/\.(mjs|js)$/i.test(entrypoint)) {
    throw new Error(
      formatError(
        context,
        `Invalid runtime.args[0] "${runtime.args[0]}": Node entrypoint must end with .mjs or .js and cannot start with "-"`,
      ),
    );
  }

  if (pluginDir) {
    const resolvedPluginDir = path.resolve(pluginDir);
    const entryFullPath = path.resolve(resolvedPluginDir, entrypoint);
    const relativeCheck = path.relative(resolvedPluginDir, entryFullPath);
    if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) {
      throw new Error(
        formatError(context, `runtime.args[0] "${entrypoint}" escapes plugin directory`),
      );
    }
    let stat;
    try {
      stat = fs.lstatSync(entryFullPath);
    } catch {
      throw new Error(
        formatError(context, `Missing plugin entrypoint "${entrypoint}" in ${resolvedPluginDir}`),
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(
        formatError(
          context,
          `Plugin entrypoint "${entrypoint}" must be a regular file (not a directory or symlink)`,
        ),
      );
    }
    let realPluginDir;
    try {
      realPluginDir = fs.realpathSync(resolvedPluginDir);
    } catch {
      throw new Error(
        formatError(context, `Missing plugin directory ${resolvedPluginDir}`),
      );
    }
    let realEntryPath;
    try {
      realEntryPath = fs.realpathSync(entryFullPath);
    } catch {
      throw new Error(
        formatError(context, `Missing plugin entrypoint "${entrypoint}" in ${resolvedPluginDir}`),
      );
    }
    const realRelative = path.relative(realPluginDir, realEntryPath);
    if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
      throw new Error(
        formatError(context, `runtime.args[0] "${entrypoint}" escapes plugin directory`),
      );
    }
  }

  if (filePaths && !filePaths.has(entrypoint)) {
    throw new Error(
      formatError(context, `Plugin entrypoint "${entrypoint}" is missing from files list`),
    );
  }

  for (const arg of runtime.args) {
    if (isForbiddenNodeArg(arg)) {
      throw new Error(formatError(context, `Forbidden Node runtime flag "${arg}" in runtime.args`));
    }
  }

  if (runtime.env !== undefined) {
    if (!isPlainObject(runtime.env)) {
      throw new Error(formatError(context, "runtime.env must be a plain object"));
    }
    for (const [key, value] of Object.entries(runtime.env)) {
      if (isForbiddenRuntimeEnvKey(key)) {
        throw new Error(formatError(context, `Forbidden runtime.env key "${key}"`));
      }
      if (!ENV_KEY_RE.test(key)) {
        throw new Error(formatError(context, `Invalid runtime.env key "${key}"`));
      }
      if (typeof value !== "string" || value.includes("\0")) {
        throw new Error(
          formatError(context, `runtime.env.${key} must be a NUL-free string`),
        );
      }
    }
  }

  if (runtime.binary_hints !== undefined) {
    if (
      !Array.isArray(runtime.binary_hints) ||
      !runtime.binary_hints.every((hint) => typeof hint === "string")
    ) {
      throw new Error(formatError(context, "runtime.binary_hints must be an array of strings"));
    }
  }

  return runtime;
}

export function validatePluginManifest(manifest, options = {}) {
  const { pluginDir = null, manifestPath = null } = options;
  const context = manifestPath || (isPlainObject(manifest) && manifest.id ? `plugin:${manifest.id}` : "plugin.json");

  if (!isPlainObject(manifest)) {
    throw new Error(formatError(context, "Manifest must be a JSON object"));
  }
  if (manifest.schema_version !== 1) {
    throw new Error(
      formatError(context, `Unsupported schema_version "${String(manifest.schema_version)}" (expected 1)`),
    );
  }
  validatePluginId(manifest.id, context);
  if (typeof manifest.name !== "string" || manifest.name.trim().length === 0) {
    throw new Error(formatError(context, "name must be a non-empty string"));
  }
  validateSemver(manifest.version, "version", context);
  const category = validateCategory(manifest.category, context);
  const minRunnerVersion =
    manifest.min_runner_version === undefined
      ? DEFAULT_MIN_RUNNER_VERSION
      : validateSemver(manifest.min_runner_version, "min_runner_version", context);

  validateCapabilities(manifest.capabilities, category, context);

  if (manifest.session_prefix !== undefined && manifest.session_prefix !== null) {
    validateIdentifierToken(manifest.session_prefix, "session_prefix", context);
  }
  if (manifest.session_prefixes !== undefined) {
    if (!Array.isArray(manifest.session_prefixes)) {
      throw new Error(formatError(context, "session_prefixes must be an array of strings"));
    }
    for (const prefix of manifest.session_prefixes) {
      validateIdentifierToken(prefix, "session_prefixes", context);
    }
  }
  if (manifest.aliases !== undefined) validateAliases(manifest.aliases, context);

  validateRuntimeSpec(manifest.runtime, { pluginDir, context });

  return {
    category,
    min_runner_version: minRunnerVersion,
  };
}

export function validateRegistryEntry(entry, options = {}) {
  const { pluginDir = null, limits = {} } = options;
  const maxPluginFiles = limits.maxPluginFiles ?? MAX_PLUGIN_FILES;
  const maxPluginFileBytes = limits.maxPluginFileBytes ?? MAX_PLUGIN_FILE_BYTES;
  const maxPluginTotalBytes = limits.maxPluginTotalBytes ?? MAX_PLUGIN_TOTAL_BYTES;
  const context = isPlainObject(entry) && entry.id ? `registry:${entry.id}` : "registry entry";

  if (!isPlainObject(entry)) {
    throw new Error(formatError(context, "Registry entry must be a JSON object"));
  }
  validatePluginId(entry.id, context);
  if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
    throw new Error(formatError(context, "name must be a non-empty string"));
  }
  validateSemver(entry.version, "version", context);
  const category = validateCategory(entry.category, context);
  validateSemver(entry.min_runner_version, "min_runner_version", context);
  validateCapabilities(entry.capabilities, category, context);
  validateIdentifierToken(entry.session_prefix, "session_prefix", context);

  if (entry.session_prefixes !== undefined) {
    if (!Array.isArray(entry.session_prefixes)) {
      throw new Error(formatError(context, "session_prefixes must be an array of strings"));
    }
    for (const prefix of entry.session_prefixes) {
      validateIdentifierToken(prefix, "session_prefixes", context);
    }
  }
  if (entry.aliases !== undefined) validateAliases(entry.aliases, context);

  if (!Array.isArray(entry.files) || entry.files.length < 2) {
    throw new Error(formatError(context, "files must be an array with at least 2 entries"));
  }
  if (entry.files.length > maxPluginFiles) {
    throw new Error(
      formatError(context, `Plugin file count ${entry.files.length} exceeds limit ${maxPluginFiles}`),
    );
  }

  const seenLowerPaths = new Set();
  const filePaths = new Set();
  let totalBytes = 0;

  for (const file of entry.files) {
    if (!isPlainObject(file)) {
      throw new Error(formatError(context, "Each file entry must be a plain object"));
    }
    const relPath = validateRelativePath(file.path, "files[].path", context);
    const lowerPath = relPath.toLowerCase();
    if (seenLowerPaths.has(lowerPath)) {
      throw new Error(
        formatError(context, `Case-insensitive file path collision: "${relPath}"`),
      );
    }
    seenLowerPaths.add(lowerPath);
    filePaths.add(relPath);

    if (typeof file.url !== "string" || file.url.trim().length === 0) {
      throw new Error(formatError(context, `Invalid files[].url for "${relPath}"`));
    }
    if (typeof file.sha256 !== "string" || !SHA256_HEX_RE.test(file.sha256)) {
      throw new Error(formatError(context, `Invalid files[].sha256 for "${relPath}"`));
    }
    if (!Number.isInteger(file.size) || file.size < 0) {
      throw new Error(formatError(context, `Invalid files[].size for "${relPath}"`));
    }
    if (file.size > maxPluginFileBytes) {
      throw new Error(
        formatError(
          context,
          `File "${relPath}" size ${file.size} exceeds MAX_PLUGIN_FILE_BYTES (${maxPluginFileBytes})`,
        ),
      );
    }
    totalBytes += file.size;
    if (totalBytes > maxPluginTotalBytes) {
      throw new Error(
        formatError(
          context,
          `Total plugin size ${totalBytes} exceeds MAX_PLUGIN_TOTAL_BYTES (${maxPluginTotalBytes})`,
        ),
      );
    }
  }

  validateRuntimeSpec(entry.runtime, { pluginDir, filePaths, context });
  return entry;
}

const NON_ENGLISH_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}]/u;
const ACTIONABLE_URL_RE = /https?:\/\/\S+/i;
const ACTIONABLE_INSTALL_CMD_RE =
  /\b(?:npm\s+(?:i|install)|pnpm\s+(?:add|i|install)|yarn\s+global\s+add|uv\s+tool\s+install|pip3?\s+install|brew\s+install|cargo\s+install|go\s+install|winget\s+install|choco\s+install|apt(?:-get)?\s+install)\b/i;
const ACTIONABLE_ENV_VAR_RE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

export function validateProbeUnavailableError(errorText) {
  if (typeof errorText !== "string" || errorText.trim().length === 0) {
    return "missing or empty error string";
  }
  const trimmed = errorText.trim();
  if (NON_ENGLISH_SCRIPT_RE.test(trimmed) || !/[A-Za-z]/.test(trimmed)) {
    return `non-English error message: ${JSON.stringify(trimmed)}`;
  }
  const hasRemediationCue =
    ACTIONABLE_URL_RE.test(trimmed) ||
    ACTIONABLE_INSTALL_CMD_RE.test(trimmed) ||
    ACTIONABLE_ENV_VAR_RE.test(trimmed);
  if (!hasRemediationCue) {
    return `missing actionable remediation cue (install command, URL, or uppercase ENV_VAR): ${JSON.stringify(trimmed)}`;
  }
  return null;
}
