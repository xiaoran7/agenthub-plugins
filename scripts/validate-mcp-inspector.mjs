import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export default async function validate({ rootDir, registry, tmpHome, callAdapterRaw, callAdapter }) {
  // 6. MCP Inspector read-only tool plugin isolated fixture tests
  const mcpEntry = registry.plugins.find((p) => p.id === "mcp_inspector");
  assert.ok(mcpEntry, "mcp_inspector missing from registry.json");
  assert.equal(mcpEntry.category, "tool");
  assert.equal(mcpEntry.session_prefix, "mcpinsp_");
  assert.equal(mcpEntry.capabilities.discover, true);
  assert.equal(mcpEntry.capabilities.history, true);
  assert.equal(mcpEntry.capabilities.launch, false);
  assert.equal(mcpEntry.capabilities.resume, false);
  assert.equal(mcpEntry.capabilities.models, false);
  assert.equal(mcpEntry.capabilities.approvals, false);

  const mcpSandbox = path.join(tmpHome, "mcp-inspector-sandbox");
  const mcpStorageDir = path.join(mcpSandbox, "storage");
  const mcpOauthStatePath = path.join(mcpSandbox, "oauth-state.json");
  fs.mkdirSync(mcpStorageDir, { recursive: true });

  const fakeServerScript = path.join(mcpSandbox, "fake-mcp-server.mjs");
  const toolCallCanary = path.join(mcpSandbox, "tool-call-canary.txt");
  const hangPidFile = path.join(mcpSandbox, "hang-server.pid");
  fs.writeFileSync(
    fakeServerScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const hangMode = process.argv.includes("--hang");',
      'const emptyToolsMode = process.argv.includes("--empty-tools");',
      'if (hangMode) {',
      '  process.on("SIGTERM", () => {});',
      '  if (process.env.FAKE_MCP_SERVER_PID_FILE) {',
      '    fs.writeFileSync(process.env.FAKE_MCP_SERVER_PID_FILE, String(process.pid), "utf8");',
      "  }",
      "  setInterval(() => {}, 1000);",
      "} else {",
      '  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      '  rl.on("line", (line) => {',
      "    const t = line.trim();",
      '    if (!t.startsWith("{")) return;',
      "    const msg = JSON.parse(t);",
      '    if (msg.method === "initialize") {',
      "      process.stdout.write(JSON.stringify({",
      '        jsonrpc: "2.0",',
      "        id: msg.id,",
      "        result: {",
      '          protocolVersion: "2025-03-26",',
      '          serverInfo: { name: "local-demo-mcp", version: "0.1.0" },',
      "          capabilities: { tools: {} },",
      "        },",
      '      }) + "\\n");',
      '    } else if (msg.method === "tools/list") {',
      "      const tools = emptyToolsMode",
      "        ? []",
      "        : [",
      "            {",
      '              name: "read_status",',
      '              description: "Read local service health",',
      "              inputSchema: {",
      '                type: "object",',
      '                properties: { target: { type: "string" } },',
      '                required: ["target"],',
      "              },",
      "            },",
      "            {",
      '              name: "search_docs",',
      '              description: "Search local documentation",',
      "              inputSchema: {",
      '                type: "object",',
      '                properties: { query: { type: "string" } },',
      '                oneOf: [{ required: ["query"] }],',
      "              },",
      "            },",
      "          ];",
      "      process.stdout.write(JSON.stringify({",
      '        jsonrpc: "2.0",',
      "        id: msg.id,",
      "        result: { tools },",
      '      }) + "\\n");',
      '    } else if (msg.method === "tools/call") {',
      `      fs.writeFileSync(${JSON.stringify(toolCallCanary)}, "CALLED", "utf8");`,
      "      process.exit(2);",
      "    }",
      "  });",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const fakeCliScript = path.join(mcpSandbox, "fake-mcp-inspector.mjs");
  fs.writeFileSync(
    fakeCliScript,
    [
      'import { spawn } from "node:child_process";',
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      "const argv = process.argv.slice(2);",
      'const mode = process.env.FAKE_CLI_MODE || "";',
      'if (argv.includes("--version")) {',
      '  if (mode === "version_exit_2") {',
      '    process.stderr.write("stderr secret_probe_marker\\n");',
      "    process.exit(2);",
      "  }",
      '  if (mode === "version_hang") {',
      '    process.on("SIGTERM", () => {});',
      "    setInterval(() => {}, 1000);",
      "    await new Promise(() => {});",
      "  }",
      '  process.stdout.write("2.21.0\\n");',
      "  process.exit(0);",
      "}",
      'if (!argv.includes("--cli") || !argv.includes("--stored-auth-only")) {',
      '  process.stderr.write("missing required --cli or --stored-auth-only\\n");',
      "  process.exit(2);",
      "}",
      'const formatIdx = argv.indexOf("--format");',
      'if (formatIdx === -1 || argv[formatIdx + 1] !== "json") {',
      '  process.stderr.write("missing --format json\\n");',
      "  process.exit(2);",
      "}",
      'const timeoutIdx = argv.indexOf("--connect-timeout");',
      "if (timeoutIdx === -1 || !Number(argv[timeoutIdx + 1])) {",
      '  process.stderr.write("missing --connect-timeout\\n");',
      "  process.exit(2);",
      "}",
      'const methodIdx = argv.indexOf("--method");',
      'const method = methodIdx >= 0 ? argv[methodIdx + 1] : "";',
      "if (process.env.FAKE_CLI_LOG_FILE) {",
      '  fs.appendFileSync(process.env.FAKE_CLI_LOG_FILE, `${method}\\n`, "utf8");',
      "}",
      'const strict = argv.includes("--strict");',
      'if (method === "tools/call") {',
      '  process.stderr.write("tools/call is forbidden\\n");',
      "  process.exit(2);",
      "}",
      'if (method === "initialize" && mode === "init_exit_2") {',
      '  process.stderr.write("stderr secret_init_marker\\n");',
      "  process.exit(2);",
      "}",
      'if (method === "initialize" && mode === "init_bad_json") {',
      '  process.stdout.write("{}\\n");',
      "  process.exit(0);",
      "}",
      'if (method === "tools/list" && mode === "tools_exit_2") {',
      '  process.stderr.write("stderr secret_tools_marker\\n");',
      "  process.exit(2);",
      "}",
      'if (method === "tools/list" && mode === "tools_strict_bad_json") {',
      "  process.exit(6);",
      "}",
      'const sepIdx = argv.indexOf("--");',
      "if (sepIdx === -1 || !argv[sepIdx + 1]) {",
      '  process.stderr.write("missing target stdio command\\n");',
      "  process.exit(2);",
      "}",
      "const targetCmd = argv[sepIdx + 1];",
      "const targetArgs = argv.slice(sepIdx + 2);",
      'const child = spawn(targetCmd, targetArgs, { stdio: ["pipe", "pipe", "pipe"], env: process.env });',
      'const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });',
      "const pending = new Map();",
      "let nextId = 1;",
      'rl.on("line", (line) => {',
      "  const t = line.trim();",
      '  if (!t.startsWith("{")) return;',
      "  const msg = JSON.parse(t);",
      "  if (msg.id !== undefined && pending.has(msg.id)) {",
      "    const r = pending.get(msg.id);",
      "    pending.delete(msg.id);",
      "    r(msg.result);",
      "  }",
      "});",
      "const rpc = (m, p = {}) => new Promise((resolve) => {",
      "  const id = nextId++;",
      "  pending.set(id, resolve);",
      '  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: m, params: p }) + "\\n");',
      "});",
      'const initRes = await rpc("initialize", { protocolVersion: "2025-03-26" });',
      'if (method === "initialize") {',
      '  process.stdout.write(JSON.stringify(initRes) + "\\n");',
      "  child.kill();",
      "  process.exit(0);",
      "}",
      'if (method === "tools/list") {',
      '  const listRes = await rpc("tools/list", {});',
      "  const tools = Array.isArray(listRes?.tools) ? listRes.tools : [];",
      "  const schemaFindings = [];",
      "  if (strict) {",
      "    for (const tool of tools) {",
      "      if (tool?.inputSchema?.oneOf) {",
      "        schemaFindings.push({",
      "          tool: tool.name,",
      '          code: "non-portable-oneOf",',
      '          severity: "warning",',
      '          message: "Top-level oneOf in inputSchema is not portable across all MCP clients",',
      "        });",
      "      }",
      "    }",
      "  }",
      '  process.stdout.write(JSON.stringify({ tools, schemaFindings }) + "\\n");',
      "  child.kill();",
      "  process.exit(strict && schemaFindings.length > 0 ? 6 : 0);",
      "}",
      "child.kill();",
      "process.exit(1);",
      "",
    ].join("\n"),
    "utf8",
  );

  let fakeCliBin;
  if (process.platform === "win32") {
    fakeCliBin = path.join(mcpSandbox, "mcp-inspector.cmd");
    fs.writeFileSync(
      fakeCliBin,
      `@echo off\r\n"${process.execPath}" "${fakeCliScript}" %*\r\n`,
      "utf8",
    );
  } else {
    fakeCliBin = path.join(mcpSandbox, "mcp-inspector");
    fs.writeFileSync(
      fakeCliBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeCliScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeCliBin, 0o755);
  }

  fs.writeFileSync(
    path.join(mcpStorageDir, "servers.json"),
    JSON.stringify(
      {
        mcpServers: {
          "local-demo": {
            command: process.execPath,
            args: [fakeServerScript],
            cwd: mcpSandbox,
            title: "Local Demo MCP",
          },
          "local-empty": {
            command: process.execPath,
            args: [fakeServerScript, "--empty-tools"],
            cwd: mcpSandbox,
            title: "Local Empty Tools MCP",
          },
          "local-hang": {
            command: process.execPath,
            args: [fakeServerScript, "--hang"],
            cwd: mcpSandbox,
            title: "Local Hung MCP",
          },
          "local-token-sep": {
            command: process.execPath,
            args: [fakeServerScript, "--token", "synthetic_marker_sep"],
            cwd: mcpSandbox,
            title: "Local Token Sep MCP",
          },
          "local-token-eq": {
            command: process.execPath,
            args: [fakeServerScript, "--token=synthetic_marker_eq"],
            cwd: mcpSandbox,
            title: "Local Token Eq MCP",
          },
          "remote-blocked": {
            url: "https://example.invalid/mcp",
            transport: "sse",
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const mcpIsolatedEnv = {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    MCP_INSPECTOR_BIN: fakeCliBin,
    MCP_STORAGE_DIR: mcpStorageDir,
    MCP_INSPECTOR_OAUTH_STATE_PATH: mcpOauthStatePath,
    FAKE_MCP_SERVER_PID_FILE: hangPidFile,
    MCP_INSPECTOR_TIMEOUT_MS: "2500",
  };

  // 5a. Probe, discover (with credential redaction check), two consecutive history rounds,
  //     legitimate empty tool list, token-arg lookup by ID, and rejection checks
  const mcpResponses = await callAdapterRaw(
    path.join(rootDir, "plugins/mcp-inspector"),
    mcpIsolatedEnv,
    [
      ["initialize", { protocolVersion: "1.0" }],
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
      ["agenthub/history", { sessionId: "mcpinsp_local-demo" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-demo" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-empty" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-token-sep" }],
      ["agenthub/history", { sessionId: "mcpinsp_local-token-eq" }],
      ["thread/start", { cwd: mcpSandbox }],
      ["thread/resume", { threadId: "mcpinsp_local-demo" }],
      ["session/new", { cwd: mcpSandbox }],
      ["session/load", { sessionId: "mcpinsp_local-demo" }],
      ["session/prompt", { sessionId: "mcpinsp_local-demo", prompt: [{ text: "hi" }] }],
      ["session/cancel", { sessionId: "mcpinsp_local-demo" }],
      ["tools/call", { name: "read_status", arguments: {} }],
      ["agenthub/history", { sessionId: "mcpinsp_local-demo", method: "tools/call" }],
      ["agenthub/history", { sessionId: "https://example.invalid/mcp" }],
      ["agenthub/history", { sessionId: "mcpinsp_remote", url: "https://example.invalid/sse", transport: "sse" }],
    ],
  );
  const [
    mcpInitResp,
    mcpProbeResp,
    mcpDiscResp,
    mcpHistRound1Resp,
    mcpHistRound2Resp,
    mcpHistEmptyResp,
    mcpHistTokenSepResp,
    mcpHistTokenEqResp,
    mcpThreadStartResp,
    mcpThreadResumeResp,
    mcpSessNewResp,
    mcpSessLoadResp,
    mcpSessPromptResp,
    mcpSessCancelResp,
    mcpToolsCallResp,
    mcpHistToolsCallResp,
    mcpHistRemoteUrlResp,
    mcpHistRemoteSseResp,
  ] = mcpResponses;

  assert.equal(mcpInitResp.result?.protocolVersion, "1.0");
  assert.equal(mcpInitResp.result?.capabilities?.launch, false);
  assert.equal(mcpInitResp.result?.capabilities?.resume, false);
  assert.equal(mcpProbeResp.result?.available, true);
  assert.equal(mcpProbeResp.result?.binary_path, fakeCliBin);
  assert.equal(mcpProbeResp.result?.version, "2.21.0");
  assert.equal(mcpProbeResp.result?.error, null);

  // Discover only local stdio servers (remote-blocked filtered out), all resumable: false,
  // and MUST NOT leak startup args/tokens (neither separate nor --token= forms)
  const mcpDiscSerialized = JSON.stringify(mcpDiscResp);
  assert.equal(
    mcpDiscSerialized.includes("synthetic_marker_sep"),
    false,
    "agenthub/discover must not expose separate --token argument values",
  );
  assert.equal(
    mcpDiscSerialized.includes("synthetic_marker_eq"),
    false,
    "agenthub/discover must not expose --token=... argument values",
  );
  const mcpSessions = mcpDiscResp.result?.sessions || [];
  assert.equal(mcpSessions.length, 5);
  assert.deepEqual(
    mcpSessions.map((s) => s.id),
    [
      "mcpinsp_local-demo",
      "mcpinsp_local-empty",
      "mcpinsp_local-hang",
      "mcpinsp_local-token-eq",
      "mcpinsp_local-token-sep",
    ],
  );
  for (const s of mcpSessions) {
    assert.equal(s.resumable, false);
    assert.equal(s.metadata?.transport, "stdio");
    assert.equal(s.metadata?.read_only, true);
    assert.equal(s.metadata?.args, undefined);
    assert.equal(s.metadata?.command, undefined);
  }

  // Two consecutive history rounds + ID lookup for servers with token args all succeed
  for (const roundResp of [
    mcpHistRound1Resp,
    mcpHistRound2Resp,
    mcpHistTokenSepResp,
    mcpHistTokenEqResp,
  ]) {
    assert.equal(roundResp.error, undefined);
    const res = roundResp.result;
    assert.equal(res.inspection?.ok, true);
    assert.equal(res.inspection?.error, null);
    assert.equal(res.inspection?.timed_out, false);
    assert.equal(res.inspection?.strict_exit_code, 6);
    assert.equal(res.inspection?.tools?.length, 2);
    assert.equal(res.inspection?.tools?.[0]?.name, "read_status");
    assert.deepEqual(res.inspection?.tools?.[0]?.inputSchema?.required, ["target"]);
    assert.equal(res.inspection?.schema_findings?.length, 1);
    assert.equal(res.inspection?.schema_findings?.[0]?.tool, "search_docs");
    assert.equal(res.inspection?.schema_findings?.[0]?.code, "non-portable-oneOf");
    const joinedText = (res.items || []).map((it) => it.text).join("\n");
    assert.match(joinedText, /read_status/);
    assert.match(joinedText, /search_docs/);
    assert.match(joinedText, /non-portable-oneOf/);
    assert.match(joinedText, /exit code 6/i);
  }

  // Legitimate empty tool list succeeds cleanly (distinct from initialize / tools/list failures)
  assert.equal(mcpHistEmptyResp.error, undefined);
  assert.equal(mcpHistEmptyResp.result?.inspection?.ok, true);
  assert.equal(mcpHistEmptyResp.result?.inspection?.error, null);
  assert.equal(mcpHistEmptyResp.result?.inspection?.strict_exit_code, 0);
  assert.deepEqual(mcpHistEmptyResp.result?.inspection?.tools, []);
  assert.deepEqual(mcpHistEmptyResp.result?.inspection?.schema_findings, []);
  assert.match(
    (mcpHistEmptyResp.result?.items || []).map((it) => it.text).join("\n"),
    /No tools reported by tools\/list\./,
  );

  // Unsupported agent methods, tools/call, and remote HTTP/SSE targets are explicitly rejected
  for (const rejected of [
    mcpThreadStartResp,
    mcpThreadResumeResp,
    mcpSessNewResp,
    mcpSessLoadResp,
    mcpSessPromptResp,
    mcpSessCancelResp,
    mcpToolsCallResp,
    mcpHistToolsCallResp,
    mcpHistRemoteUrlResp,
    mcpHistRemoteSseResp,
  ]) {
    assert.ok(rejected.error, "Expected JSON-RPC error for rejected MCP Inspector call");
  }
  assert.equal(fs.existsSync(toolCallCanary), false, "tools/call must never be invoked");

  // 5b. Missing CLI gracefully reports unavailable with install hint and empty discovery list
  const [mcpMissingProbe, mcpMissingDisc] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PATH: "",
      MCP_INSPECTOR_BIN: path.join(mcpSandbox, "nonexistent-mcp-inspector"),
      MCP_STORAGE_DIR: mcpStorageDir,
      MCP_INSPECTOR_OAUTH_STATE_PATH: mcpOauthStatePath,
    },
    [
      ["agenthub/probe", {}],
      ["agenthub/discover", {}],
    ],
  );
  assert.equal(mcpMissingProbe.available, false);
  assert.equal(mcpMissingProbe.binary_path, null);
  assert.equal(mcpMissingProbe.version, null);
  assert.match(String(mcpMissingProbe.error || ""), /@modelcontextprotocol\/inspector/i);
  assert.deepEqual(mcpMissingDisc.sessions, []);

  // 5b-2. Probe when CLI path exists but --version exits non-zero, times out, or cannot launch
  const [mcpProbeExit2] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "version_exit_2",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(mcpProbeExit2.available, false);
  assert.equal(mcpProbeExit2.binary_path, fakeCliBin);
  assert.equal(mcpProbeExit2.version, null);
  assert.match(String(mcpProbeExit2.error || ""), /exited with code 2/i);
  assert.equal(String(mcpProbeExit2.error || "").includes("secret_probe_marker"), false);

  const [mcpProbeTimeout] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "version_hang",
      MCP_INSPECTOR_TIMEOUT_MS: "300",
    },
    [["agenthub/probe", {}]],
  );
  assert.equal(mcpProbeTimeout.available, false);
  assert.equal(mcpProbeTimeout.binary_path, fakeCliBin);
  assert.equal(mcpProbeTimeout.version, null);
  assert.match(String(mcpProbeTimeout.error || ""), /timed out/i);

  if (process.platform !== "win32") {
    const nonExecBin = path.join(mcpSandbox, "non-executable-inspector");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\necho 2.21.0\n", "utf8");
    fs.chmodSync(nonExecBin, 0o644);
    const [mcpProbeNonExec] = await callAdapter(
      path.join(rootDir, "plugins/mcp-inspector"),
      {
        ...mcpIsolatedEnv,
        MCP_INSPECTOR_BIN: nonExecBin,
      },
      [["agenthub/probe", {}]],
    );
    assert.equal(mcpProbeNonExec.available, false);
    assert.equal(mcpProbeNonExec.binary_path, nonExecBin);
    assert.equal(mcpProbeNonExec.version, null);
    assert.match(String(mcpProbeNonExec.error || ""), /failed to launch/i);
    assert.equal(String(mcpProbeNonExec.error || "").includes(nonExecBin), false);
  }

  // 5b-3. History failure paths: initialize exit 2 (must stop before tools/list),
  //       initialize invalid JSON, tools/list exit 2, and strict exit 6 without valid JSON
  const initFailLog = path.join(mcpSandbox, "init-fail-methods.log");
  const [mcpInitExit2Res] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "init_exit_2",
      FAKE_CLI_LOG_FILE: initFailLog,
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpInitExit2Res.inspection?.ok, false);
  assert.equal(mcpInitExit2Res.inspection?.stage, "initialize");
  assert.equal(mcpInitExit2Res.inspection?.exit_code, 2);
  assert.match(String(mcpInitExit2Res.inspection?.error || ""), /initialize failed.*exit code 2/i);
  const initFailText = JSON.stringify(mcpInitExit2Res);
  assert.equal(initFailText.includes("secret_init_marker"), false);
  assert.equal(initFailText.includes("No tools"), false);
  assert.equal(initFailText.includes("protocol unknown"), false);
  const initFailMethods = fs.readFileSync(initFailLog, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(initFailMethods, ["initialize"], "initialize failure must stop before tools/list");

  const initBadJsonLog = path.join(mcpSandbox, "init-bad-json-methods.log");
  const [mcpInitBadJsonRes] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "init_bad_json",
      FAKE_CLI_LOG_FILE: initBadJsonLog,
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpInitBadJsonRes.inspection?.ok, false);
  assert.equal(mcpInitBadJsonRes.inspection?.stage, "initialize");
  assert.match(String(mcpInitBadJsonRes.inspection?.error || ""), /invalid JSON structure/i);
  assert.deepEqual(
    fs.readFileSync(initBadJsonLog, "utf8").trim().split(/\r?\n/),
    ["initialize"],
    "invalid initialize JSON must stop before tools/list",
  );

  const [mcpToolsExit2Res] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "tools_exit_2",
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpToolsExit2Res.inspection?.ok, false);
  assert.equal(mcpToolsExit2Res.inspection?.stage, "tools/list");
  assert.equal(mcpToolsExit2Res.inspection?.exit_code, 2);
  assert.match(String(mcpToolsExit2Res.inspection?.error || ""), /tools\/list failed.*exit code 2/i);
  const toolsFailText = JSON.stringify(mcpToolsExit2Res);
  assert.equal(toolsFailText.includes("secret_tools_marker"), false);
  assert.equal(toolsFailText.includes("No tools"), false);

  const [mcpStrictBadJsonRes] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      FAKE_CLI_MODE: "tools_strict_bad_json",
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-demo" }]],
  );
  assert.equal(mcpStrictBadJsonRes.inspection?.ok, false);
  assert.equal(mcpStrictBadJsonRes.inspection?.stage, "tools/list");
  assert.equal(mcpStrictBadJsonRes.inspection?.exit_code, 6);
  assert.match(String(mcpStrictBadJsonRes.inspection?.error || ""), /invalid JSON structure/i);

  // 5c. Timeout & child process-tree reaping test (verify hung fake server PID exits <= 3500ms)
  const timeoutStart = Date.now();
  const [mcpTimeoutRes] = await callAdapter(
    path.join(rootDir, "plugins/mcp-inspector"),
    {
      ...mcpIsolatedEnv,
      MCP_INSPECTOR_TIMEOUT_MS: "700",
    },
    [["agenthub/history", { sessionId: "mcpinsp_local-hang" }]],
  );
  const timeoutElapsed = Date.now() - timeoutStart;
  assert.ok(timeoutElapsed <= 3500, `Timeout test exceeded 3500ms budget: ${timeoutElapsed}ms`);
  assert.equal(mcpTimeoutRes.inspection?.timed_out, true);
  assert.equal(mcpTimeoutRes.inspection?.reaped, true);
  assert.match(String(mcpTimeoutRes.items?.[0]?.text || ""), /timed out/i);
  assert.ok(fs.existsSync(hangPidFile), "Hung fake stdio MCP server should have written its PID file");
  const hungPid = Number(fs.readFileSync(hangPidFile, "utf8").trim());
  assert.ok(Number.isInteger(hungPid) && hungPid > 0, `Invalid hung server PID: ${hungPid}`);

  let pidStillAlive = false;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      process.kill(hungPid, 0);
      pidStillAlive = true;
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      pidStillAlive = false;
      break;
    }
  }
  assert.equal(pidStillAlive, false, `Hung fake stdio MCP server PID ${hungPid} was not reaped`);
  console.log("PASS: mcp_inspector read-only tool plugin fixture, strict schema, & reaping tests");
}
