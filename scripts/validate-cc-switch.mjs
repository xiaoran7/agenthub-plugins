import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {

  // 11. CC Switch read-only tool plugin fixtures
  const ccEntry = registry.plugins.find((p) => p.id === "cc_switch");
  assert.ok(ccEntry, "registry.json must include cc_switch");
  assert.equal(ccEntry.category, "tool");
  assert.equal(ccEntry.session_prefix, "ccswitch_");
  assert.deepEqual(ccEntry.capabilities, {
    discover: true,
    launch: false,
    resume: false,
    models: false,
    history: true,
    approvals: false,
  });

  // 5a. Missing ~/.cc-switch graceful degradation
  const missingCcDir = path.join(tmpHome, "nonexistent-cc-switch");
  const [ccMissInit, ccMissProbe, ccMissDisc, ccMissHist] = await callAdapter(
    path.join(rootDir, "plugins/cc-switch"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: missingCcDir },
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "ccswitch_overview" }],
    ],
  );
  assert.equal(ccMissInit.protocolVersion, "1.0");
  assert.equal(ccMissInit.capabilities.launch, false);
  assert.equal(ccMissInit.capabilities.resume, false);
  assert.equal(ccMissProbe.available, false);
  assert.equal(ccMissProbe.binary_path, null);
  assert.match(ccMissProbe.error || "", /~\/\.cc-switch/);
  assert.match(ccMissProbe.error || "", /CC_SWITCH_CONFIG_DIR/);
  assert.deepEqual(ccMissDisc.sessions, []);
  assert.deepEqual(ccMissHist.items, []);

  // 5b. Synthetic WAL SQLite DB with secret canaries + loopback mock proxy + non-loopback rejection
  const ccDir = path.join(tmpHome, "cc-switch-fixture");
  fs.mkdirSync(ccDir, { recursive: true });
  const seenProxyRequests = [];
  const mockProxyServer = http.createServer((req, res) => {
    seenProxyRequests.push({
      method: req.method,
      url: req.url,
      origin: req.headers.origin ?? null,
    });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({ status: "ok", timestamp: "2026-12-26T12:00:00Z" }));
      return;
    }
    if (req.url === "/status") {
      res.end(
        JSON.stringify({
          running: true,
          port: mockProxyPort,
          total_requests: 42,
          success_requests: 40,
          failed_requests: 2,
          active_targets: [
            { app_type: "claude", provider_id: "prov_1", provider_name: "Anthropic Primary" },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise((resolve) => mockProxyServer.listen(0, "127.0.0.1", resolve));
  const mockProxyPort = mockProxyServer.address().port;

  const SECRET_CANARIES = [
    "CANARY_PROVIDER_SETTINGS_API_KEY_991",
    "CANARY_PROVIDER_META_TOKEN_992",
    "CANARY_PROVIDER_NOTES_SECRET_993",
    "CANARY_MCP_SERVER_CONFIG_SECRET_994",
    "CANARY_LIVE_BACKUP_ORIGINAL_CONFIG_995",
    "CANARY_WEBDAV_PASSWORD_996",
    "CANARY_S3_SECRET_ACCESS_KEY_997",
    "CANARY_UNKNOWN_SETTINGS_TOKEN_998",
  ];

  try {
    const ccDbPath = path.join(ccDir, "cc-switch.db");
    const ccDb = new DatabaseSync(ccDbPath);
    ccDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = 31;
      CREATE TABLE providers (
        id TEXT NOT NULL,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        category TEXT,
        meta TEXT NOT NULL DEFAULT '{}',
        notes TEXT,
        is_current BOOLEAN NOT NULL DEFAULT 0,
        in_failover_queue BOOLEAN NOT NULL DEFAULT 0,
        PRIMARY KEY (id, app_type)
      );
      CREATE TABLE proxy_config (
        app_type TEXT PRIMARY KEY,
        proxy_enabled INTEGER NOT NULL DEFAULT 0,
        listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
        listen_port INTEGER NOT NULL DEFAULT 15721,
        enabled INTEGER NOT NULL DEFAULT 0,
        auto_failover_enabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE provider_health (
        provider_id TEXT NOT NULL,
        app_type TEXT NOT NULL,
        is_healthy INTEGER NOT NULL DEFAULT 1,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_success_at TEXT,
        last_failure_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider_id, app_type)
      );
      CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, server_config TEXT NOT NULL);
      CREATE TABLE prompts (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE proxy_live_backup (app_type TEXT PRIMARY KEY, original_config TEXT NOT NULL);

      INSERT INTO providers VALUES (
        'prov_1', 'claude', 'Anthropic Primary',
        '{"env":{"ANTHROPIC_AUTH_TOKEN":"${SECRET_CANARIES[0]}"}}',
        'official', '{"secret":"${SECRET_CANARIES[1]}"}', '${SECRET_CANARIES[2]}', 1, 1
      );
      INSERT INTO providers VALUES (
        'prov_2', 'codex', 'OpenAI Backup',
        '{"api_key":"${SECRET_CANARIES[0]}"}',
        'third_party', '{}', NULL, 1, 0
      );
      INSERT INTO proxy_config VALUES ('claude', 1, '127.0.0.1', ${mockProxyPort}, 1, 1);
      INSERT INTO proxy_config VALUES ('codex', 1, '192.168.1.50', 15721, 1, 0);
      INSERT INTO provider_health VALUES ('prov_1', 'claude', 1, 0, '2026-12-26T11:50:00Z', NULL, '2026-12-26T11:55:00Z');
      INSERT INTO mcp_servers VALUES ('mcp_1', '{"env":{"TOKEN":"${SECRET_CANARIES[3]}"}}');
      INSERT INTO prompts VALUES ('prompt_1', 'Code Review');
      INSERT INTO skills VALUES ('skill_1', 'Refactor');
      INSERT INTO proxy_live_backup VALUES ('claude', '{"apiKey":"${SECRET_CANARIES[4]}"}');
    `);
    ccDb.close();

    fs.writeFileSync(
      path.join(ccDir, "settings.json"),
      JSON.stringify({
        visibleApps: { claude: true, codex: true, gemini: false },
        enableLocalProxy: true,
        enableStackMode: false,
        minimizeToTrayOnClose: true,
        silentStartup: false,
        language: "en",
        webdavSync: { password: SECRET_CANARIES[5], url: "https://dav.example.com" },
        s3Sync: { secretAccessKey: SECRET_CANARIES[6], bucket: "private" },
        customUnknownSecret: SECRET_CANARIES[7],
      }),
    );

    const beforeStat = fs.statSync(ccDbPath);
    const beforeSha = crypto.createHash("sha256").update(fs.readFileSync(ccDbPath)).digest("hex");

    // Two-turn RPC roundtrip: initialize -> probe -> discover -> history (overview & per-app)
    const [ccInit, ccProbe, ccDisc, ccHistOverview, ccHistClaude, ccHistInvalid] = await callAdapter(
      path.join(rootDir, "plugins/cc-switch"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: ccDir },
      [
        ["initialize", { protocolVersion: "1.0" }],
        ["agenthub/probe", {}],
        ["agenthub/discover", {}],
        ["agenthub/history", { sessionId: "ccswitch_overview" }],
        ["agenthub/history", { sessionId: "ccswitch_app_claude" }],
        ["agenthub/history", { sessionId: "ccswitch_../../../etc/passwd" }],
      ],
    );

    const afterStat = fs.statSync(ccDbPath);
    const afterSha = crypto.createHash("sha256").update(fs.readFileSync(ccDbPath)).digest("hex");
    assert.equal(afterSha, beforeSha, "cc-switch.db SHA-256 must not change");
    assert.equal(afterStat.size, beforeStat.size, "cc-switch.db size must not change");
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "cc-switch.db mtime must not change");

    assert.equal(ccInit.protocolVersion, "1.0");
    assert.equal(ccProbe.available, true);
    assert.equal(ccProbe.version, "schema-v31");
    assert.equal(ccProbe.diagnostics.schema_version, 31);
    assert.equal(ccProbe.diagnostics.proxy_reachable, true);
    assert.deepEqual(ccProbe.diagnostics.counts, {
      mcp_servers: 1,
      prompts: 1,
      skills: 1,
      proxy_live_backup: 1,
    });
    assert.equal(ccProbe.diagnostics.settings.language, "en");
    assert.equal(ccProbe.diagnostics.settings.enableLocalProxy, true);
    assert.equal("webdavSync" in ccProbe.diagnostics.settings, false);
    assert.equal("s3Sync" in ccProbe.diagnostics.settings, false);
    assert.equal("customUnknownSecret" in ccProbe.diagnostics.settings, false);

    // Verify loopback probe sent GET /health and GET /status with NO Origin header
    assert.ok(seenProxyRequests.some((r) => r.method === "GET" && r.url === "/health" && r.origin === null));
    assert.ok(seenProxyRequests.some((r) => r.method === "GET" && r.url === "/status" && r.origin === null));
    // Verify non-loopback host was rejected
    const rejectedProbe = ccProbe.diagnostics.proxy_probes.find((p) => p.host === "192.168.1.50");
    assert.equal(rejectedProbe?.skipped, true);
    assert.equal(rejectedProbe?.reason, "non_loopback_address_rejected");

    assert.equal(ccDisc.sessions.length, 3);
    assert.ok(ccDisc.sessions.every((s) => s.resumable === false));
    assert.ok(ccDisc.sessions.some((s) => s.id === "ccswitch_overview"));
    assert.ok(ccDisc.sessions.some((s) => s.id === "ccswitch_app_claude"));
    assert.ok(ccDisc.sessions.some((s) => s.id === "ccswitch_app_codex"));
    assert.equal(ccHistOverview.items.length, 1);
    assert.match(ccHistOverview.items[0].text, /Anthropic Primary/);
    assert.match(ccHistOverview.items[0].text, /schema v31/);
    assert.equal(ccHistClaude.items.length, 1);
    assert.match(ccHistClaude.items[0].text, /\[claude\]/);
    assert.deepEqual(ccHistInvalid.items, []);

    const serializedAll = JSON.stringify([ccInit, ccProbe, ccDisc, ccHistOverview, ccHistClaude]);
    for (const canary of SECRET_CANARIES) {
      assert.equal(
        serializedAll.includes(canary),
        false,
        `Secret canary leaked in CC Switch RPC output: ${canary}`,
      );
    }

    // 5c. Unsupported agent method rejection
    const unsupportedResps = await callAdapterRaw(
      path.join(rootDir, "plugins/cc-switch"),
      { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: ccDir },
      [
        ["session/new", { cwd: "/tmp" }],
        ["session/load", { sessionId: "ccswitch_overview" }],
        ["session/prompt", { sessionId: "ccswitch_overview", prompt: [{ text: "hi" }] }],
        ["session/cancel", { sessionId: "ccswitch_overview" }],
        ["agenthub/models", {}],
      ],
    );
    for (const resp of unsupportedResps) {
      assert.ok(
        resp.error?.code === -32601 || resp.error?.code === -32602,
        `Expected -32601/-32602 for unsupported method, got ${JSON.stringify(resp)}`,
      );
    }
  } finally {
    await new Promise((resolve) => mockProxyServer.close(resolve));
  }

  // 5d. Corrupt DB graceful degradation without leaking raw file contents
  const corruptCcDir = path.join(tmpHome, "cc-switch-corrupt");
  fs.mkdirSync(corruptCcDir, { recursive: true });
  const corruptCanary = "CANARY_CORRUPT_DB_RAW_CONTENT_999";
  fs.writeFileSync(path.join(corruptCcDir, "cc-switch.db"), `NOT_A_SQLITE_DB_${corruptCanary}`);
  const [ccCorruptProbe, ccCorruptDisc, ccCorruptHist] = await callAdapter(
    path.join(rootDir, "plugins/cc-switch"),
    { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: corruptCcDir },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "ccswitch_overview" }],
    ],
  );
  assert.equal(ccCorruptProbe.available, false);
  assert.equal(ccCorruptProbe.error, "database_corrupt_or_unreadable");
  assert.equal(ccCorruptDisc.sessions.length, 1);
  assert.equal(ccCorruptDisc.sessions[0].resumable, false);
  assert.equal(ccCorruptHist.items.length, 1);
  assert.equal(
    JSON.stringify([ccCorruptProbe, ccCorruptDisc, ccCorruptHist]).includes(corruptCanary),
    false,
  );

  // 5e. Windows path handling & loopback host guard unit checks
  const {
    resolveConfigDir: resolveCcConfigDir,
    isLoopbackHost: isCcLoopbackHost,
    probeLocalProxy: probeCcLocalProxy,
    collectDiagnostics: collectCcDiagnostics,
  } = await import(pathToFileURL(path.join(rootDir, "plugins/cc-switch/adapter.mjs")).href);
  assert.equal(
    resolveCcConfigDir({ USERPROFILE: "C:\\Users\\Alice" }, "win32"),
    "C:\\Users\\Alice\\.cc-switch",
  );
  assert.equal(
    resolveCcConfigDir(
      { CC_SWITCH_CONFIG_DIR: "\\\\?\\D:\\Tools\\cc-switch", USERPROFILE: "C:\\Users\\Alice" },
      "win32",
    ),
    "D:\\Tools\\cc-switch",
  );
  for (const okHost of ["127.0.0.1", "::1", "[::1]", "localhost", "LOCALHOST"]) {
    assert.equal(isCcLoopbackHost(okHost), true, `Expected loopback: ${okHost}`);
  }
  for (const badHost of ["0.0.0.0", "192.168.1.10", "example.com", "::", "127.0.0.2", ""]) {
    assert.equal(isCcLoopbackHost(badHost), false, `Expected non-loopback: ${badHost}`);
  }

  // 5f. Proxy response discrimination fixtures: HTML, empty 204, unrelated JSON, and single-endpoint valid
  async function withLoopbackServer(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await fn(server.address().port);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  function createProxyOnlyConfigDir(name, port) {
    const dir = path.join(tmpHome, name);
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, "cc-switch.db"));
    db.exec(`
      PRAGMA user_version = 31;
      CREATE TABLE proxy_config (
        app_type TEXT PRIMARY KEY,
        proxy_enabled INTEGER NOT NULL DEFAULT 0,
        listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
        listen_port INTEGER NOT NULL DEFAULT 15721,
        enabled INTEGER NOT NULL DEFAULT 0,
        auto_failover_enabled INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO proxy_config VALUES ('claude', 1, '127.0.0.1', ${port}, 1, 0);
    `);
    db.close();
    return dir;
  }

  // 200 + HTML on both /health and /status must not be misreported as a healthy proxy
  await withLoopbackServer(
    (_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<!doctype html><html><body>Other Local Service</body></html>");
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");

      const htmlDir = createProxyOnlyConfigDir("cc-switch-html-proxy", port);
      const diag = await collectCcDiagnostics({ CC_SWITCH_CONFIG_DIR: htmlDir });
      assert.equal(diag.proxyReachable, false);
      const [histRes] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: htmlDir },
        [["agenthub/history", { sessionId: "ccswitch_overview" }]],
      );
      assert.equal(histRes.items.length, 1);
      assert.match(histRes.items[0].text, /port reachable, unrecognized proxy/);
      assert.equal(histRes.items[0].text.includes("health=ok"), false);
    },
  );

  // Empty 204 No Content on both endpoints
  await withLoopbackServer(
    (_req, res) => {
      res.statusCode = 204;
      res.end();
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");
    },
  );

  // 200 + unrelated JSON on both endpoints
  await withLoopbackServer(
    (_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ service: "unrelated-app", ok: true, version: "9.9.9" }));
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");
    },
  );

  // Generic single-field /health responses (/status fixed 404) must stay unconfirmed (not proxy online)
  for (const [fixtureName, healthPayload] of [
    ["cc-switch-timestamp-only", { timestamp: "2026-01-01T00:00:00Z" }],
    ["cc-switch-maintenance-only", { status: "maintenance" }],
  ]) {
    await withLoopbackServer(
      (req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/health") {
          res.statusCode = 200;
          res.end(JSON.stringify(healthPayload));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not_found" }));
      },
      async (port) => {
        const probe = await probeCcLocalProxy("127.0.0.1", port);
        assert.equal(probe.portReachable, true);
        assert.equal(probe.reachable, false);
        assert.equal(probe.health, null);
        assert.equal(probe.status, null);
        assert.equal(probe.reason, "unrecognized_proxy_response");

        const dir = createProxyOnlyConfigDir(fixtureName, port);
        const diag = await collectCcDiagnostics({ CC_SWITCH_CONFIG_DIR: dir });
        assert.equal(diag.proxyReachable, false);
        const [discRes, histRes] = await callAdapter(
          path.join(rootDir, "plugins/cc-switch"),
          { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: dir },
          [
            ["agenthub/discover", {}],
            ["agenthub/history", { sessionId: "ccswitch_overview" }],
          ],
        );
        assert.equal(discRes.sessions[0].title.includes("proxy online"), false);
        assert.match(discRes.sessions[0].title, /proxy offline/);
        assert.match(histRes.items[0].text, /port reachable, unrecognized proxy/);
      },
    );
  }

  // Generic single-field /status response (/health fixed 404) must also stay unconfirmed
  await withLoopbackServer(
    (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/status") {
        res.statusCode = 200;
        res.end(JSON.stringify({ running: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, false);
      assert.equal(probe.health, null);
      assert.equal(probe.status, null);
      assert.equal(probe.reason, "unrecognized_proxy_response");
    },
  );

  // Only /status valid (/health returns 200 HTML) -> confirmed proxy, health must be "unknown" (not "ok")
  await withLoopbackServer(
    (req, res) => {
      if (req.url === "/status") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ running: true, total_requests: 7 }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html");
      res.end("<html>not health json</html>");
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, true);
      assert.equal(probe.reason, null);
      assert.equal(probe.health, null);
      assert.equal(probe.status?.running, true);
      assert.equal(probe.status?.total_requests, 7);

      const statusOnlyDir = createProxyOnlyConfigDir("cc-switch-status-only", port);
      const [probeRes, histRes] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: statusOnlyDir },
        [
          ["agenthub/probe", {}],
          ["agenthub/history", { sessionId: "ccswitch_overview" }],
        ],
      );
      assert.equal(probeRes.diagnostics.proxy_reachable, true);
      assert.match(histRes.items[0].text, /health=unknown, running=true, total_requests=7/);
      assert.equal(histRes.items[0].text.includes("health=ok"), false);
    },
  );

  // Only /health valid (/status returns empty 204) -> confirmed proxy
  await withLoopbackServer(
    (req, res) => {
      if (req.url === "/health") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ status: "healthy", timestamp: "2026-12-26T12:00:00Z" }));
        return;
      }
      res.statusCode = 204;
      res.end();
    },
    async (port) => {
      const probe = await probeCcLocalProxy("127.0.0.1", port);
      assert.equal(probe.portReachable, true);
      assert.equal(probe.reachable, true);
      assert.equal(probe.reason, null);
      assert.deepEqual(probe.health, { status: "healthy", timestamp: "2026-12-26T12:00:00Z" });
      assert.equal(probe.status, null);
    },
  );

  // 5g. CC Switch v4.0.64 schema v32 + managedApps scope + disabledFeatures routing gate
  const ccV32Dir = path.join(tmpHome, "cc-switch-v32");
  fs.mkdirSync(ccV32Dir, { recursive: true });
  const v32SecretCanaries = [
    "CANARY_V32_PROVIDER_KEY_801",
    "CANARY_V32_PROVIDER_META_802",
    "CANARY_V32_PROVIDER_NOTES_803",
    "CANARY_V32_MCP_CONFIG_804",
    "CANARY_V32_BACKUP_CONFIG_805",
    "CANARY_V32_WEBDAV_PASS_806",
    "CANARY_V32_S3_SECRET_807",
    "CANARY_V32_MANAGED_APP_SECRET_808",
    "CANARY_V32_DISABLED_FEAT_SECRET_809",
  ];
  const v32Requests = [];
  await withLoopbackServer(
    (req, res) => {
      v32Requests.push({ method: req.method, url: req.url });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "ok", timestamp: "2026-12-27T12:00:00Z" }));
    },
    async (v32Port) => {
      const v32DbPath = path.join(ccV32Dir, "cc-switch.db");
      const v32Db = new DatabaseSync(v32DbPath);
      v32Db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA user_version = 32;
        CREATE TABLE providers (
          id TEXT NOT NULL,
          app_type TEXT NOT NULL,
          name TEXT NOT NULL,
          settings_config TEXT NOT NULL,
          category TEXT,
          meta TEXT NOT NULL DEFAULT '{}',
          notes TEXT,
          is_current BOOLEAN NOT NULL DEFAULT 0,
          in_failover_queue BOOLEAN NOT NULL DEFAULT 0,
          PRIMARY KEY (id, app_type)
        );
        CREATE TABLE proxy_config (
          app_type TEXT PRIMARY KEY,
          proxy_enabled INTEGER NOT NULL DEFAULT 0,
          listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
          listen_port INTEGER NOT NULL DEFAULT 15721,
          enabled INTEGER NOT NULL DEFAULT 0,
          auto_failover_enabled INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE provider_health (
          provider_id TEXT NOT NULL,
          app_type TEXT NOT NULL,
          is_healthy INTEGER NOT NULL DEFAULT 1,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          last_success_at TEXT,
          last_failure_at TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (provider_id, app_type)
        );
        CREATE TABLE mcp_servers (
          id TEXT PRIMARY KEY,
          server_config TEXT NOT NULL,
          enabled_stepcode INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE prompts (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          enabled_stepcode INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE proxy_live_backup (app_type TEXT PRIMARY KEY, original_config TEXT NOT NULL);

        INSERT INTO providers VALUES (
          'prov_claude', 'claude', 'Anthropic V32',
          '{"env":{"ANTHROPIC_AUTH_TOKEN":"${v32SecretCanaries[0]}"}}',
          'official', '{"token":"${v32SecretCanaries[1]}"}', '${v32SecretCanaries[2]}', 1, 1
        );
        INSERT INTO providers VALUES (
          'prov_codex', 'codex', 'OpenAI Unmanaged',
          '{"api_key":"${v32SecretCanaries[0]}"}',
          'third_party', '{}', NULL, 1, 0
        );
        INSERT INTO providers VALUES (
          'prov_step', 'stepcode', 'Step Code Direct',
          '{"api_key":"${v32SecretCanaries[0]}"}',
          'official', '{}', NULL, 1, 0
        );
        INSERT INTO proxy_config VALUES ('claude', 1, '127.0.0.1', ${v32Port}, 1, 1);
        INSERT INTO proxy_config VALUES ('codex', 1, '192.168.1.99', 15721, 1, 0);
        INSERT INTO provider_health VALUES ('prov_claude', 'claude', 1, 0, '2026-12-27T11:50:00Z', NULL, '2026-12-27T11:55:00Z');
        INSERT INTO mcp_servers VALUES ('mcp_step', '{"env":{"TOKEN":"${v32SecretCanaries[3]}"}}', 1);
        INSERT INTO prompts VALUES ('prompt_v32', 'Audit');
        INSERT INTO skills VALUES ('skill_step', 'Step Code Skill', 1);
        INSERT INTO proxy_live_backup VALUES ('claude', '{"apiKey":"${v32SecretCanaries[4]}"}');
      `);
      v32Db.close();

      fs.writeFileSync(
        path.join(ccV32Dir, "settings.json"),
        JSON.stringify({
          visibleApps: { claude: true, codex: true, stepcode: true },
          managedApps: ["claude", "stepcode", "claude", v32SecretCanaries[7], "bad app!", 42, null],
          disabledFeatures: ["routing", "stack", "routing", v32SecretCanaries[8], "INVALID_UPPER", {}],
          enableLocalProxy: true,
          enableStackMode: false,
          minimizeToTrayOnClose: true,
          silentStartup: false,
          language: "en",
          webdavSync: { password: v32SecretCanaries[5] },
          s3Sync: { secretAccessKey: v32SecretCanaries[6] },
        }),
      );

      const beforeStat = fs.statSync(v32DbPath);
      const beforeSha = crypto.createHash("sha256").update(fs.readFileSync(v32DbPath)).digest("hex");

      const [v32Init, v32Probe, v32Disc, v32HistOverview, v32HistClaude, v32HistCodex] =
        await callAdapter(
          path.join(rootDir, "plugins/cc-switch"),
          { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: ccV32Dir },
          [
            ["initialize", { protocolVersion: "1.0" }],
            ["agenthub/probe", {}],
            ["agenthub/discover", {}],
            ["agenthub/history", { sessionId: "ccswitch_overview" }],
            ["agenthub/history", { sessionId: "ccswitch_app_claude" }],
            ["agenthub/history", { sessionId: "ccswitch_app_codex" }],
          ],
        );

      const afterStat = fs.statSync(v32DbPath);
      const afterSha = crypto.createHash("sha256").update(fs.readFileSync(v32DbPath)).digest("hex");
      assert.equal(afterSha, beforeSha, "v32 cc-switch.db SHA-256 must not change");
      assert.equal(afterStat.size, beforeStat.size, "v32 cc-switch.db size must not change");
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "v32 cc-switch.db mtime must not change");

      assert.equal(v32Init.agentInfo.version, "1.0.1");
      assert.equal(v32Probe.available, true);
      assert.equal(v32Probe.version, "schema-v32");
      assert.equal(v32Probe.diagnostics.schema_version, 32);
      assert.equal(v32Probe.diagnostics.proxy_reachable, false);
      assert.deepEqual(v32Probe.diagnostics.settings.managedApps, ["claude", "stepcode"]);
      assert.deepEqual(v32Probe.diagnostics.settings.disabledFeatures, ["routing", "stack"]);
      assert.deepEqual(v32Probe.diagnostics.counts, {
        mcp_servers: 1,
        prompts: 1,
        skills: 1,
        proxy_live_backup: 1,
      });

      // Routing disabled must skip loopback HTTP probes without opening any connection
      assert.equal(v32Requests.length, 0, "No loopback HTTP requests should be sent when routing is disabled");
      const routingSkippedProbe = v32Probe.diagnostics.proxy_probes.find(
        (p) => p.host === "127.0.0.1" && p.port === v32Port,
      );
      assert.equal(routingSkippedProbe?.skipped, true);
      assert.equal(routingSkippedProbe?.reason, "routing_disabled");
      const nonLoopbackV32Probe = v32Probe.diagnostics.proxy_probes.find(
        (p) => p.host === "192.168.1.99",
      );
      assert.equal(nonLoopbackV32Probe?.skipped, true);
      assert.equal(nonLoopbackV32Probe?.reason, "non_loopback_address_rejected");

      // Discover sessions: routing disabled instead of proxy offline, and unmanaged note for codex
      const overviewSession = v32Disc.sessions.find((s) => s.id === "ccswitch_overview");
      const claudeSession = v32Disc.sessions.find((s) => s.id === "ccswitch_app_claude");
      const codexSession = v32Disc.sessions.find((s) => s.id === "ccswitch_app_codex");
      assert.match(overviewSession.title, /routing disabled/);
      assert.equal(overviewSession.title.includes("proxy offline"), false);
      assert.equal(claudeSession.title.includes("(unmanaged)"), false);
      assert.match(codexSession.title, /\(unmanaged\)/);

      // Diagnostic reports: schema v32, routing disabled, managedApps, unmanaged scope notes
      const overviewText = v32HistOverview.items[0].text;
      assert.match(overviewText, /schema v32/);
      assert.match(overviewText, /Managed Apps: claude, stepcode \(2 managed\)/);
      assert.match(overviewText, /Disabled Features: routing, stack/);
      assert.match(overviewText, /Proxy Status: routing disabled/);
      assert.equal(overviewText.includes("proxy offline"), false);
      assert.match(overviewText, /skipped \(routing_disabled\)/);
      assert.match(overviewText, /\[codex\] OpenAI Unmanaged .*unmanaged/);

      const claudeText = v32HistClaude.items[0].text;
      assert.equal(claudeText.includes("outside managedApps"), false);

      const codexText = v32HistCodex.items[0].text;
      assert.match(codexText, /App Scope: codex is outside managedApps \(unmanaged\)/);
      assert.match(codexText, /Proxy Status: routing disabled/);

      const serializedV32 = JSON.stringify([
        v32Init,
        v32Probe,
        v32Disc,
        v32HistOverview,
        v32HistClaude,
        v32HistCodex,
      ]);
      for (const canary of v32SecretCanaries) {
        assert.equal(
          serializedV32.includes(canary),
          false,
          `Secret canary leaked in v32 CC Switch RPC output: ${canary}`,
        );
      }

      // Edge case: empty managedApps array reports zero managed apps cleanly without crashing
      const emptyScopeDir = path.join(tmpHome, "cc-switch-empty-scope");
      fs.mkdirSync(emptyScopeDir, { recursive: true });
      fs.copyFileSync(v32DbPath, path.join(emptyScopeDir, "cc-switch.db"));
      fs.writeFileSync(
        path.join(emptyScopeDir, "settings.json"),
        JSON.stringify({
          managedApps: [],
          disabledFeatures: ["routing"],
          enableLocalProxy: false,
        }),
      );
      const [emptyProbe, emptyDisc, emptyHist] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: emptyScopeDir },
        [
          ["agenthub/probe", {}],
          ["agenthub/discover", {}],
          ["agenthub/history", { sessionId: "ccswitch_overview" }],
        ],
      );
      assert.equal(emptyProbe.available, true);
      assert.deepEqual(emptyProbe.diagnostics.settings.managedApps, []);
      assert.equal(emptyDisc.sessions.length, 4);
      assert.ok(
        emptyDisc.sessions
          .filter((s) => s.id.startsWith("ccswitch_app_"))
          .every((s) => s.title.includes("(unmanaged)")),
      );
      assert.match(emptyHist.items[0].text, /Managed Apps: none \(0 managed\)/);
      assert.equal(v32Requests.length, 0, "Empty scope with routing disabled must not probe proxy");

      // Edge case: non-array managedApps/disabledFeatures fall back cleanly and 64-item cap is enforced
      const capDir = path.join(tmpHome, "cc-switch-settings-cap");
      fs.mkdirSync(capDir, { recursive: true });
      const eightyApps = Array.from({ length: 80 }, (_, idx) => `app_${idx}`);
      fs.writeFileSync(
        path.join(capDir, "settings.json"),
        JSON.stringify({
          managedApps: eightyApps,
          disabledFeatures: "routing",
          enableLocalProxy: false,
        }),
      );
      const [capProbe] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: capDir },
        [["agenthub/probe", {}]],
      );
      assert.equal(capProbe.diagnostics.settings.managedApps.length, 64);
      assert.equal("disabledFeatures" in capProbe.diagnostics.settings, false);
      fs.copyFileSync(v32DbPath, path.join(capDir, "cc-switch.db"));
      fs.writeFileSync(
        path.join(capDir, "settings.json"),
        JSON.stringify({ disabledFeatures: [...eightyApps, "routing"], enableLocalProxy: true }),
      );
      const [lateRouting] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: capDir },
        [["agenthub/probe", {}]],
      );
      assert.equal(lateRouting.diagnostics.settings.disabledFeatures.length, 64);
      assert.ok(lateRouting.diagnostics.settings.disabledFeatures.includes("routing"));
      assert.equal(v32Requests.length, 0);

      // Non-array managedApps falls back to treating all apps as managed and keeps proxy probing active
      const fallbackDir = path.join(tmpHome, "cc-switch-non-array-fallback");
      fs.mkdirSync(fallbackDir, { recursive: true });
      fs.copyFileSync(v32DbPath, path.join(fallbackDir, "cc-switch.db"));
      fs.writeFileSync(
        path.join(fallbackDir, "settings.json"),
        JSON.stringify({
          managedApps: "claude",
          disabledFeatures: { routing: true },
          enableLocalProxy: true,
        }),
      );
      const [fbProbe, fbDisc] = await callAdapter(
        path.join(rootDir, "plugins/cc-switch"),
        { HOME: tmpHome, USERPROFILE: tmpHome, CC_SWITCH_CONFIG_DIR: fallbackDir },
        [
          ["agenthub/probe", {}],
          ["agenthub/discover", {}],
        ],
      );
      assert.equal("managedApps" in fbProbe.diagnostics.settings, false);
      assert.equal("disabledFeatures" in fbProbe.diagnostics.settings, false);
      assert.equal(fbProbe.diagnostics.proxy_reachable, true);
      assert.ok(v32Requests.length > 0, "Non-array disabledFeatures must not skip proxy probes");
      assert.ok(
        fbDisc.sessions
          .filter((s) => s.id.startsWith("ccswitch_app_"))
          .every((s) => !s.title.includes("(unmanaged)")),
      );
    },
  );
  console.log("PASS: cc_switch read-only tool plugin fixture tests");
}
