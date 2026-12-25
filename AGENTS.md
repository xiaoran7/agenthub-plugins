# Repository Guidelines (AGENTS.md)

## Overview

`agenthub-plugins` is the zero-dependency official ACP plugin registry and runtime adapter repository for AgentHub. Do not add a `package.json` or third-party dependencies.

## Runtime Requirement

- **Node.js 24** (or newer) is required for local validation and matches `.github/workflows/ci.yml` (`node:sqlite` is used by the ZCode adapter and validation fixtures).

## Local Validation Commands

Run the exact commands executed by CI (`.github/workflows/ci.yml`) before committing or opening a pull request:

```bash
node scripts/validate-plugins.mjs
node scripts/build-registry.mjs
git diff --exit-code registry.json
```

### Updating Plugins

Whenever you add or modify files under `plugins/`:

1. Regenerate `registry.json` so SHA-256 digests and byte lengths stay in sync:
   ```bash
   node scripts/build-registry.mjs
   ```
2. Run the full validation suite (registry schema, SHA-256 digests, byte lengths, ACP adapter fixtures, and Windows `.cmd` shim resolution):
   ```bash
   node scripts/validate-plugins.mjs
   ```
3. Verify `registry.json` is deterministic and cleanly committed:
   ```bash
   git diff --exit-code registry.json
   ```

## Guardrails

- Do not weaken or skip assertions in `scripts/validate-plugins.mjs` or `scripts/build-registry.mjs`.
- Keep files UTF-8 encoded with LF (`\n`) line endings.
