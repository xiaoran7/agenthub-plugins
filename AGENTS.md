# Repository Guidelines (AGENTS.md)

## Overview

`agenthub-plugins` is the zero-dependency official ACP plugin registry and runtime adapter repository for AgentHub. Do not add a `package.json` or third-party dependencies.

## Runtime Requirement

- **Node.js 24** (or newer) is required for local validation and matches `.github/workflows/ci.yml` (`node:sqlite` is used by the ZCode adapter and validation fixtures).

## Pre-commit Hook Setup

Enable the repository's zero-dependency Git pre-commit hook once per local clone:

```bash
git config core.hooksPath .githooks
```

On every non-empty commit, `.githooks/pre-commit` validates staged `.mjs` syntax (`scripts/check-syntax.mjs --staged`) and staged UTF-8/LF hygiene (`scripts/check-hygiene.mjs --staged`). Whenever staged changes touch `plugins/`, `scripts/`, or `registry.json`, it also runs `scripts/check-plugin-manifests.mjs`, `scripts/validate-plugins.mjs`, and verifies `registry.json` freshness against the staged tree.

## Local Validation Commands

Run the exact commands executed by CI (`.github/workflows/ci.yml`) before committing or opening a pull request:

```bash
node scripts/check-syntax.mjs
node scripts/check-hygiene.mjs
node scripts/test-adapter-contract.mjs --dir examples/minimal-acp
node scripts/check-plugin-manifests.mjs
node scripts/validate-plugins.mjs
node scripts/build-registry.mjs
git diff --exit-code registry.json
```

To audit a single unregistered plugin directory or run the audit script's isolated self-test suite:

```bash
node scripts/check-plugin-manifests.mjs --dir plugins/zcode
node scripts/check-plugin-manifests.mjs --self-test
```

### Updating Plugins

Whenever you add or modify files under `plugins/`:

1. Regenerate `registry.json` so SHA-256 digests and byte lengths stay in sync:
   ```bash
   node scripts/build-registry.mjs
   ```
2. Run the manifest/RPC contract audit and full validation suite (Runner security/identifier parity, cross-plugin collision checks, registry schema, SHA-256 digests, byte lengths, ACP adapter fixtures, and Windows `.cmd` shim resolution):
   ```bash
   node scripts/check-plugin-manifests.mjs
   node scripts/validate-plugins.mjs
   ```
3. Verify `registry.json` is deterministic and cleanly committed:
   ```bash
   git diff --exit-code registry.json
   ```

## Guardrails

- Do not weaken or skip assertions in `scripts/validate-plugins.mjs` or `scripts/build-registry.mjs`.
- Keep files UTF-8 encoded with LF (`\n`) line endings.
