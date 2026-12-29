import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PLUGIN_NAME = "agenthub-cc-switch-tool";
const PLUGIN_VERSION = "1.0.1";
const PROXY_TIMEOUT_MS = 1500;
const MAX_PROXY_BODY_BYTES = 64 * 1024;
const MAX_PROXY_ENDPOINTS = 4;
const MAX_SETTINGS_ARRAY_ITEMS = 64;
const SETTINGS_IDENTIFIER_RE = /^[a-z0-9_-]{1,32}$/;
const DEFAULT_PROXY_HOST = "127.0.0.1";
const DEFAULT_PROXY_PORT = 15721;

export const ALLOWED_SETTINGS_KEYS = Object.freeze([
  "visibleApps",
  "managedApps",
  "disabledFeatures",
  "enableLocalProxy",
  "enableStackMode",
  "minimizeToTrayOnClose",
  "silentStartup",
  "language",
]);

export const NON_SECRET_SQL = Object.freeze({
  userVersion: "PRAGMA user_version",
  tables: "SELECT name FROM sqlite_master WHERE type = 'table'",
  providers:
    "SELECT id, app_type, name, category, is_current, in_failover_queue FROM providers ORDER BY app_type ASC, is_current DESC, name ASC",
  proxyConfig:
    "SELECT app_type, proxy_enabled, listen_address, listen_port, enabled, auto_failover_enabled FROM proxy_config ORDER BY app_type ASC",
  providerHealth:
    "SELECT provider_id, app_type, is_healthy, consecutive_failures, last_success_at, last_failure_at, updated_at FROM provider_health ORDER BY app_type ASC, provider_id ASC",
  countMcpServers: "SELECT COUNT(*) AS count FROM mcp_servers",
  countPrompts: "SELECT COUNT(*) AS count FROM prompts",
  countSkills: "SELECT COUNT(*) AS count FROM skills",
  countProxyLiveBackup: "SELECT COUNT(*) AS count FROM proxy_live_backup",
});

let sqliteMod = null;
async function loadSqlite() {
  if (!sqliteMod) {
    sqliteMod = await import("node:sqlite");
  }
  return sqliteMod;
}

export function resolveConfigDir(env = process.env, platform = process.platform) {
  const pathImpl = platform === "win32" ? path.win32 : path;
  const override = String(env.CC_SWITCH_CONFIG_DIR || "").trim();
  if (override) {
    return override.replace(/^\\\\\?\\/, "");
  }
  const home =
    String(env.USERPROFILE || "").trim() ||
    String(env.HOME || "").trim() ||
    os.homedir();
  const cleanHome = home.replace(/^\\\\\?\\/, "");
  return pathImpl.join(cleanHome, ".cc-switch");
}

export function normalizeHost(rawHost) {
  const trimmed = String(rawHost || "").trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isLoopbackHost(rawHost) {
  const host = normalizeHost(rawHost);
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function sanitizeIdentifierArray(val) {
  if (!Array.isArray(val)) return null;
  const seen = new Set();
  const result = [];
  for (const item of val) {
    if (typeof item !== "string" || !SETTINGS_IDENTIFIER_RE.test(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (result.length >= MAX_SETTINGS_ARRAY_ITEMS) break;
  }
  return result;
}

function getDisabledFeatures(settingsInfo) {
  const list = settingsInfo?.settings?.disabledFeatures;
  return Array.isArray(list) ? list : [];
}

function isFeatureDisabled(settingsInfo, featureId) {
  return getDisabledFeatures(settingsInfo).includes(featureId);
}

function getManagedApps(settingsInfo) {
  const list = settingsInfo?.settings?.managedApps;
  return Array.isArray(list) ? list : null;
}

function isAppManaged(settingsInfo, appType) {
  const managed = getManagedApps(settingsInfo);
  if (managed === null) return true;
  return managed.includes(String(appType || "").toLowerCase());
}

export function readAllowlistedSettings(configDir) {
  const settingsPath = path.join(configDir, "settings.json");
  if (!isRegularFile(settingsPath)) {
    return { present: false, settings: null, error: null };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return { present: true, settings: null, error: "invalid_settings_json" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { present: true, settings: null, error: "invalid_settings_structure" };
  }

  const filtered = {};
  for (const key of ALLOWED_SETTINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const val = raw[key];
    if (key === "visibleApps") {
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const apps = {};
        for (const [appKey, appVal] of Object.entries(val)) {
          if (/^[a-z0-9_-]{1,32}$/i.test(appKey) && typeof appVal === "boolean") {
            apps[appKey] = appVal;
          }
        }
        filtered.visibleApps = apps;
      } else if (Array.isArray(val)) {
        filtered.visibleApps = val
          .filter((item) => typeof item === "string" && /^[a-z0-9_-]{1,32}$/i.test(item))
          .slice(0, 32);
      }
    } else if (key === "managedApps" || key === "disabledFeatures") {
      const sanitized = sanitizeIdentifierArray(val);
      if (sanitized !== null) {
        if (key === "disabledFeatures" && val.includes("routing") && !sanitized.includes("routing")) {
          sanitized[MAX_SETTINGS_ARRAY_ITEMS - 1] = "routing";
        }
        filtered[key] = sanitized;
      }
    } else if (key === "language") {
      if (typeof val === "string") {
        filtered.language = val.trim().slice(0, 32);
      }
    } else if (typeof val === "boolean") {
      filtered[key] = val;
    }
  }
  return { present: true, settings: filtered, error: null };
}

function safeQueryAll(db, tables, tableName, sql) {
  if (!tables.has(tableName)) return [];
  try {
    return db.prepare(sql).all();
  } catch {
    return [];
  }
}

function safeQueryCount(db, tables, tableName, sql) {
  if (!tables.has(tableName)) return 0;
  try {
    const row = db.prepare(sql).get();
    return Number(row?.count || 0);
  } catch {
    return 0;
  }
}

export async function readCcSwitchDatabase(configDir) {
  const dbPath = path.join(configDir, "cc-switch.db");
  if (!isRegularFile(dbPath)) {
    return {
      present: false,
      readable: false,
      path: null,
      schemaVersion: null,
      providers: [],
      proxyConfig: [],
      providerHealth: [],
      counts: { mcp_servers: 0, prompts: 0, skills: 0, proxy_live_backup: 0 },
      error: null,
    };
  }

  const { DatabaseSync } = await loadSqlite();
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON;");

    const versionRow = db.prepare(NON_SECRET_SQL.userVersion).get();
    const schemaVersion = Number(versionRow?.user_version ?? 0);

    const tableRows = db.prepare(NON_SECRET_SQL.tables).all();
    const tables = new Set(tableRows.map((r) => String(r.name || "")));

    const providers = safeQueryAll(db, tables, "providers", NON_SECRET_SQL.providers).map((r) => ({
      id: String(r.id ?? ""),
      app_type: String(r.app_type ?? ""),
      name: String(r.name ?? ""),
      category: r.category == null ? null : String(r.category),
      is_current: Boolean(r.is_current),
      in_failover_queue: Boolean(r.in_failover_queue),
    }));

    const proxyConfig = safeQueryAll(db, tables, "proxy_config", NON_SECRET_SQL.proxyConfig).map(
      (r) => ({
        app_type: String(r.app_type ?? ""),
        proxy_enabled: Boolean(r.proxy_enabled),
        listen_address: r.listen_address == null ? null : String(r.listen_address),
        listen_port: r.listen_port == null ? null : Number(r.listen_port),
        enabled: Boolean(r.enabled),
        auto_failover_enabled: Boolean(r.auto_failover_enabled),
      }),
    );

    const providerHealth = safeQueryAll(
      db,
      tables,
      "provider_health",
      NON_SECRET_SQL.providerHealth,
    ).map((r) => ({
      provider_id: String(r.provider_id ?? ""),
      app_type: String(r.app_type ?? ""),
      is_healthy: Boolean(r.is_healthy),
      consecutive_failures: Number(r.consecutive_failures ?? 0),
      last_success_at: r.last_success_at == null ? null : String(r.last_success_at),
      last_failure_at: r.last_failure_at == null ? null : String(r.last_failure_at),
      updated_at: r.updated_at == null ? null : String(r.updated_at),
    }));

    const counts = {
      mcp_servers: safeQueryCount(db, tables, "mcp_servers", NON_SECRET_SQL.countMcpServers),
      prompts: safeQueryCount(db, tables, "prompts", NON_SECRET_SQL.countPrompts),
      skills: safeQueryCount(db, tables, "skills", NON_SECRET_SQL.countSkills),
      proxy_live_backup: safeQueryCount(
        db,
        tables,
        "proxy_live_backup",
        NON_SECRET_SQL.countProxyLiveBackup,
      ),
    };

    return {
      present: true,
      readable: true,
      path: dbPath,
      schemaVersion,
      providers,
      proxyConfig,
      providerHealth,
      counts,
      error: null,
    };
  } catch {
    return {
      present: true,
      readable: false,
      path: dbPath,
      schemaVersion: null,
      providers: [],
      proxyConfig: [],
      providerHealth: [],
      counts: { mcp_servers: 0, prompts: 0, skills: 0, proxy_live_backup: 0 },
      error: "database_corrupt_or_unreadable",
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors on corrupt handles
      }
    }
  }
}

function httpGetJsonNoOrigin(host, port, reqPath, timeoutMs = PROXY_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    const req = http.request(
      {
        hostname: normalizeHost(host),
        port,
        path: reqPath,
        method: "GET",
        headers: {
          Accept: "application/json",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let overflow = false;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total <= MAX_PROXY_BODY_BYTES) {
            chunks.push(chunk);
          } else {
            overflow = true;
          }
        });
        res.on("end", () => {
          const statusCode = Number(res.statusCode || 0);
          const responded = statusCode > 0;
          if (overflow) {
            finish({ ok: false, responded, statusCode, data: null, error: "response_too_large" });
            return;
          }
          const bodyText = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = bodyText ? JSON.parse(bodyText) : null;
          } catch {
            parsed = null;
          }
          finish({
            ok: statusCode >= 200 && statusCode < 300,
            responded,
            statusCode,
            data: parsed,
            error: statusCode >= 200 && statusCode < 300 ? null : `http_${statusCode}`,
          });
        });
        res.on("error", () => {
          finish({ ok: false, responded: false, statusCode: 0, data: null, error: "response_error" });
        });
      },
    );

    timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, responded: false, statusCode: 0, data: null, error: "timeout" });
    }, timeoutMs);

    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, responded: false, statusCode: 0, data: null, error: "timeout" });
    });
    req.on("error", () => {
      finish({ ok: false, responded: false, statusCode: 0, data: null, error: "connection_failed" });
    });
    req.end();
  });
}

const EXPECTED_HEALTH_STATUSES = new Set(["ok", "healthy", "degraded", "unhealthy"]);

function isValidHealthTimestamp(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 64) return false;
    return Number.isFinite(Date.parse(trimmed));
  }
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function sanitizeHealthPayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rawStatus =
    typeof data.status === "string" && data.status.trim().length > 0
      ? data.status.trim().slice(0, 64)
      : null;
  const status =
    rawStatus !== null && EXPECTED_HEALTH_STATUSES.has(rawStatus.toLowerCase())
      ? rawStatus
      : null;
  const timestamp = isValidHealthTimestamp(data.timestamp)
    ? typeof data.timestamp === "string"
      ? data.timestamp.trim()
      : data.timestamp
    : null;
  if (status === null || timestamp === null) return null;
  return { status, timestamp };
}

function sanitizeStatusPayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const running = typeof data.running === "boolean" ? data.running : null;
  const port =
    typeof data.port === "number" && Number.isInteger(data.port) && data.port >= 1 && data.port <= 65535
      ? data.port
      : null;
  const totalRequests =
    typeof data.total_requests === "number" &&
    Number.isFinite(data.total_requests) &&
    data.total_requests >= 0
      ? data.total_requests
      : null;
  const successRequests =
    typeof data.success_requests === "number" &&
    Number.isFinite(data.success_requests) &&
    data.success_requests >= 0
      ? data.success_requests
      : null;
  const failedRequests =
    typeof data.failed_requests === "number" &&
    Number.isFinite(data.failed_requests) &&
    data.failed_requests >= 0
      ? data.failed_requests
      : null;
  const hasActiveTargets = Array.isArray(data.active_targets);
  const recognizedFieldCount = [
    running !== null,
    port !== null,
    totalRequests !== null,
    successRequests !== null,
    failedRequests !== null,
    hasActiveTargets,
  ].filter(Boolean).length;
  const hasProxySpecificField =
    totalRequests !== null ||
    successRequests !== null ||
    failedRequests !== null ||
    hasActiveTargets;
  if (recognizedFieldCount < 2 || !hasProxySpecificField) {
    return null;
  }
  const activeTargets = hasActiveTargets
    ? data.active_targets.slice(0, 32).map((t) => ({
        app_type: typeof t?.app_type === "string" ? t.app_type.slice(0, 64) : null,
        provider_id: typeof t?.provider_id === "string" ? t.provider_id.slice(0, 128) : null,
        provider_name: typeof t?.provider_name === "string" ? t.provider_name.slice(0, 128) : null,
      }))
    : [];
  return {
    running,
    port,
    total_requests: totalRequests,
    success_requests: successRequests,
    failed_requests: failedRequests,
    active_targets: activeTargets,
  };
}

export async function probeLocalProxy(host, port, timeoutMs = PROXY_TIMEOUT_MS) {
  const normalizedHost = normalizeHost(host);
  const numericPort = Number(port);
  if (!isLoopbackHost(normalizedHost)) {
    return {
      host: String(host || ""),
      port: Number.isFinite(numericPort) ? numericPort : null,
      portReachable: false,
      reachable: false,
      skipped: true,
      reason: "non_loopback_address_rejected",
      health: null,
      status: null,
    };
  }
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    return {
      host: normalizedHost,
      port: null,
      portReachable: false,
      reachable: false,
      skipped: true,
      reason: "invalid_port",
      health: null,
      status: null,
    };
  }

  const [healthRes, statusRes] = await Promise.all([
    httpGetJsonNoOrigin(normalizedHost, numericPort, "/health", timeoutMs),
    httpGetJsonNoOrigin(normalizedHost, numericPort, "/status", timeoutMs),
  ]);

  const health = healthRes.ok ? sanitizeHealthPayload(healthRes.data) : null;
  const status = statusRes.ok ? sanitizeStatusPayload(statusRes.data) : null;
  const portReachable = Boolean(healthRes.responded || statusRes.responded);
  const reachable = Boolean(health !== null || status !== null);
  const reason = reachable
    ? null
    : portReachable && (healthRes.ok || statusRes.ok)
      ? "unrecognized_proxy_response"
      : healthRes.error || statusRes.error || "unreachable";
  return {
    host: normalizedHost,
    port: numericPort,
    portReachable,
    reachable,
    skipped: false,
    reason,
    health,
    status,
  };
}

function buildSkippedProbe(host, port, reason) {
  const normalizedHost = normalizeHost(host);
  const numericPort = Number(port);
  return {
    host: normalizedHost || String(host || ""),
    port:
      Number.isInteger(numericPort) && numericPort >= 1 && numericPort <= 65535
        ? numericPort
        : null,
    portReachable: false,
    reachable: false,
    skipped: true,
    reason,
    health: null,
    status: null,
  };
}

async function probeConfiguredProxies(dbInfo, settingsInfo) {
  const routingDisabled = isFeatureDisabled(settingsInfo, "routing");
  const candidates = [];
  const seen = new Set();

  for (const cfg of dbInfo.proxyConfig) {
    const rawHost = cfg.listen_address || DEFAULT_PROXY_HOST;
    const rawPort = cfg.listen_port ?? DEFAULT_PROXY_PORT;
    const key = `${normalizeHost(rawHost)}:${rawPort}`;
    if (seen.has(key)) continue;

    if (!isLoopbackHost(rawHost)) {
      seen.add(key);
      candidates.push({ host: rawHost, port: rawPort, shouldProbe: false });
      continue;
    }

    if (cfg.proxy_enabled || cfg.enabled || settingsInfo.settings?.enableLocalProxy === true) {
      seen.add(key);
      candidates.push({ host: rawHost, port: rawPort, shouldProbe: true });
    }
  }

  if (candidates.length === 0 && settingsInfo.settings?.enableLocalProxy === true) {
    candidates.push({
      host: DEFAULT_PROXY_HOST,
      port: DEFAULT_PROXY_PORT,
      shouldProbe: true,
    });
  }

  if (routingDisabled && !candidates.some((c) => c.shouldProbe)) {
    candidates.push({
      host: DEFAULT_PROXY_HOST,
      port: DEFAULT_PROXY_PORT,
      shouldProbe: true,
    });
  }

  const limited = candidates.slice(0, MAX_PROXY_ENDPOINTS);
  return Promise.all(
    limited.map((c) => {
      if (routingDisabled && c.shouldProbe) {
        return buildSkippedProbe(c.host, c.port, "routing_disabled");
      }
      return probeLocalProxy(c.host, c.port);
    }),
  );
}

export async function collectDiagnostics(env = process.env) {
  const configDir = resolveConfigDir(env);
  const dirExists = isDirectory(configDir);
  if (!dirExists) {
    return {
      available: false,
      configDir,
      dirExists: false,
      db: {
        present: false,
        readable: false,
        path: null,
        schemaVersion: null,
        providers: [],
        proxyConfig: [],
        providerHealth: [],
        counts: { mcp_servers: 0, prompts: 0, skills: 0, proxy_live_backup: 0 },
        error: null,
      },
      settings: { present: false, settings: null, error: null },
      proxyProbes: [],
      proxyReachable: false,
      error:
        "CC Switch config directory not found at ~/.cc-switch. Install and initialize CC Switch or set CC_SWITCH_CONFIG_DIR to your CC Switch data directory.",
    };
  }

  const settings = readAllowlistedSettings(configDir);
  const db = await readCcSwitchDatabase(configDir);
  const proxyProbes = await probeConfiguredProxies(db, settings);
  const proxyReachable = proxyProbes.some((p) => p.reachable);

  const available = Boolean(db.readable || settings.settings !== null || proxyReachable);
  let error = null;
  if (!available) {
    if (db.error) {
      error = db.error;
    } else if (settings.error) {
      error = settings.error;
    } else {
      error =
        "CC Switch database and settings not found in ~/.cc-switch. Initialize CC Switch or set CC_SWITCH_CONFIG_DIR to your CC Switch data directory.";
    }
  }

  return {
    available,
    configDir,
    dirExists: true,
    db,
    settings,
    proxyProbes,
    proxyReachable,
    error,
  };
}

function collectAppTypes(diag) {
  const set = new Set();
  for (const p of diag.db.providers) {
    if (p.app_type) set.add(p.app_type);
  }
  for (const c of diag.db.proxyConfig) {
    if (c.app_type) set.add(c.app_type);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function getLastActivityMs(diag) {
  let maxMs = 0;
  for (const h of diag.db.providerHealth) {
    for (const ts of [h.updated_at, h.last_success_at, h.last_failure_at]) {
      if (!ts) continue;
      const parsed = Date.parse(ts);
      if (Number.isFinite(parsed) && parsed > maxMs) {
        maxMs = parsed;
      }
    }
  }
  if (maxMs === 0 && diag.db.path) {
    try {
      maxMs = Math.floor(fs.statSync(diag.db.path).mtimeMs);
    } catch {
      maxMs = 0;
    }
  }
  return maxMs;
}

function buildDiscoverSessions(diag) {
  if (!diag.dirExists) return [];
  if (!diag.db.present && !diag.settings.present && !diag.proxyReachable) return [];

  const lastActivityMs = getLastActivityMs(diag);
  const appTypes = collectAppTypes(diag);
  const routingDisabled = isFeatureDisabled(diag.settings, "routing");
  const proxyState = routingDisabled
    ? "routing disabled"
    : diag.proxyReachable
      ? "proxy online"
      : "proxy offline";
  const overviewTitle = diag.db.readable
    ? `CC Switch Diagnostics (${diag.db.providers.length} providers, ${proxyState})`
    : `CC Switch Diagnostics (${diag.db.error || "no readable db"}, ${proxyState})`;

  const sessions = [
    {
      id: "ccswitch_overview",
      cwd: diag.configDir,
      title: overviewTitle,
      model: null,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cache_read_tokens: 0,
      context_used_tokens: 0,
      context_window_tokens: 0,
      request_count: 1,
      last_activity_at_ms: lastActivityMs,
      resumable: false,
      status: { type: "idle" },
    },
  ];

  for (const appType of appTypes) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(appType)) continue;
    const appProviders = diag.db.providers.filter((p) => p.app_type === appType);
    const active = appProviders.find((p) => p.is_current);
    const unmanagedSuffix = isAppManaged(diag.settings, appType) ? "" : " (unmanaged)";
    const title = active
      ? `CC Switch [${appType}]: ${active.name}${unmanagedSuffix}`
      : `CC Switch [${appType}]: ${appProviders.length} provider(s)${unmanagedSuffix}`;
    sessions.push({
      id: `ccswitch_app_${appType}`,
      cwd: diag.configDir,
      title,
      model: null,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cache_read_tokens: 0,
      context_used_tokens: 0,
      context_window_tokens: 0,
      request_count: 1,
      last_activity_at_ms: lastActivityMs,
      resumable: false,
      status: { type: "idle" },
    });
  }

  return sessions;
}

function formatDiagnosticReport(diag, targetAppType = null) {
  const lines = [];
  const managedApps = getManagedApps(diag.settings);
  const disabledFeatures = getDisabledFeatures(diag.settings);
  const routingDisabled = disabledFeatures.includes("routing");

  lines.push(
    targetAppType
      ? `CC Switch Read-Only Diagnostics [${targetAppType}]`
      : "CC Switch Read-Only Diagnostics (Overview)",
  );
  lines.push(`Config Dir: ${diag.configDir}`);
  lines.push(
    `Database: ${diag.db.readable ? `readable (schema v${diag.db.schemaVersion})` : diag.db.present ? `unreadable (${diag.db.error})` : "not found"}`,
  );

  if (diag.settings.settings) {
    lines.push(`Settings (allowlisted): ${JSON.stringify(diag.settings.settings)}`);
  } else if (diag.settings.error) {
    lines.push(`Settings: unreadable (${diag.settings.error})`);
  } else {
    lines.push("Settings: not found");
  }

  if (managedApps !== null) {
    lines.push(
      managedApps.length === 0
        ? "Managed Apps: none (0 managed)"
        : `Managed Apps: ${managedApps.join(", ")} (${managedApps.length} managed)`,
    );
  }
  if (targetAppType && !isAppManaged(diag.settings, targetAppType)) {
    lines.push(`App Scope: ${targetAppType} is outside managedApps (unmanaged)`);
  }
  if (disabledFeatures.length > 0) {
    lines.push(`Disabled Features: ${disabledFeatures.join(", ")}`);
  }
  lines.push(
    `Proxy Status: ${routingDisabled ? "routing disabled" : diag.proxyReachable ? "proxy online" : "proxy offline"}`,
  );

  const providers = targetAppType
    ? diag.db.providers.filter((p) => p.app_type === targetAppType)
    : diag.db.providers;
  lines.push(`Providers (${providers.length}):`);
  for (const p of providers) {
    const flags = [
      p.is_current ? "current" : null,
      p.in_failover_queue ? "failover" : null,
      p.category ? `category=${p.category}` : null,
      !isAppManaged(diag.settings, p.app_type) ? "unmanaged" : null,
    ]
      .filter(Boolean)
      .join(", ");
    lines.push(`- [${p.app_type}] ${p.name} (id=${p.id}${flags ? `, ${flags}` : ""})`);
  }

  const healthRows = targetAppType
    ? diag.db.providerHealth.filter((h) => h.app_type === targetAppType)
    : diag.db.providerHealth;
  if (healthRows.length > 0) {
    lines.push(`Provider Health (${healthRows.length}):`);
    for (const h of healthRows) {
      lines.push(
        `- [${h.app_type}] ${h.provider_id}: healthy=${h.is_healthy}, failures=${h.consecutive_failures}, updated=${h.updated_at || "n/a"}`,
      );
    }
  }

  const proxyConfigs = targetAppType
    ? diag.db.proxyConfig.filter((c) => c.app_type === targetAppType)
    : diag.db.proxyConfig;
  if (proxyConfigs.length > 0) {
    lines.push(`Proxy Config (${proxyConfigs.length}):`);
    for (const c of proxyConfigs) {
      const scopeSuffix = !isAppManaged(diag.settings, c.app_type) ? ", unmanaged" : "";
      lines.push(
        `- [${c.app_type}] enabled=${c.enabled}, proxy_enabled=${c.proxy_enabled}, listen=${c.listen_address || "default"}:${c.listen_port ?? "default"}, auto_failover=${c.auto_failover_enabled}${scopeSuffix}`,
      );
    }
  }

  lines.push(`Proxy Probes (${diag.proxyProbes.length}):`);
  for (const probe of diag.proxyProbes) {
    if (probe.skipped) {
      lines.push(`- ${probe.host}:${probe.port ?? "n/a"} skipped (${probe.reason})`);
    } else if (probe.reachable) {
      const running = probe.status?.running ?? "unknown";
      const totalReqs = probe.status?.total_requests ?? "n/a";
      const healthStatus = probe.health?.status ?? "unknown";
      lines.push(
        `- ${probe.host}:${probe.port} reachable (health=${healthStatus}, running=${running}, total_requests=${totalReqs})`,
      );
    } else if (probe.portReachable) {
      lines.push(
        `- ${probe.host}:${probe.port} port reachable, unrecognized proxy (${probe.reason})`,
      );
    } else {
      lines.push(`- ${probe.host}:${probe.port} unreachable (${probe.reason})`);
    }
  }

  if (!targetAppType) {
    const c = diag.db.counts;
    lines.push(
      `Resource Counts: mcp_servers=${c.mcp_servers}, prompts=${c.prompts}, skills=${c.skills}, proxy_live_backup=${c.proxy_live_backup}`,
    );
  }

  return lines.join("\n");
}

async function loadDiagnosticHistory(sessionId) {
  const rawId = String(sessionId || "").trim();
  const normalized = rawId.startsWith("ccswitch_") ? rawId.slice("ccswitch_".length) : rawId;
  if (!normalized) return [];

  let targetAppType = null;
  if (normalized === "overview") {
    targetAppType = null;
  } else if (normalized.startsWith("app_")) {
    const candidate = normalized.slice("app_".length);
    if (!/^[a-z0-9_-]{1,32}$/i.test(candidate)) return [];
    targetAppType = candidate;
  } else {
    return [];
  }

  const diag = await collectDiagnostics();
  if (!diag.dirExists) return [];
  if (!diag.db.present && !diag.settings.present && !diag.proxyReachable) return [];
  if (targetAppType && !collectAppTypes(diag).includes(targetAppType)) {
    return [];
  }

  return [
    {
      id: `diag_${normalized}`,
      type: "agentMessage",
      text: formatDiagnosticReport(diag, targetAppType),
    },
  ];
}

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeOut({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeOut({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: "1.0",
          agentInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          agentCapabilities: { loadSession: false },
          capabilities: {
            discover: true,
            launch: false,
            resume: false,
            models: false,
            history: true,
            approvals: false,
          },
        });
        break;
      }
      case "agenthub/probe": {
        const diag = await collectDiagnostics();
        sendResult(id, {
          available: diag.available,
          binary_path: diag.db.path || (diag.dirExists ? diag.configDir : null),
          version: diag.db.schemaVersion != null ? `schema-v${diag.db.schemaVersion}` : null,
          error: diag.error,
          diagnostics: {
            config_dir: diag.configDir,
            db_present: diag.db.present,
            db_readable: diag.db.readable,
            schema_version: diag.db.schemaVersion,
            settings_present: diag.settings.present,
            settings: diag.settings.settings,
            counts: diag.db.counts,
            proxy_reachable: diag.proxyReachable,
            proxy_probes: diag.proxyProbes,
          },
        });
        break;
      }
      case "agenthub/discover": {
        const diag = await collectDiagnostics();
        sendResult(id, { sessions: buildDiscoverSessions(diag) });
        break;
      }
      case "agenthub/history": {
        const items = await loadDiagnosticHistory(params.sessionId);
        sendResult(id, { items });
        break;
      }
      case "session/new":
      case "session/load":
      case "session/prompt":
      case "session/cancel":
      case "agenthub/models": {
        sendError(id, -32601, `Unsupported method for read-only tool plugin: ${method}`);
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch {
    sendError(id, -32000, "internal_diagnostic_error");
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && typeof msg.method === "string") {
      handleRequest(msg);
    }
  });
}
