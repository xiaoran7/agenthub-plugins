import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compareCodePoints,
  DEFAULT_MIN_RUNNER_VERSION,
  MAX_PLUGIN_FILE_BYTES,
  MAX_PLUGIN_FILES,
  MAX_PLUGIN_TOTAL_BYTES,
  MAX_REGISTRY_BYTES,
  validatePluginManifest,
  validateRegistryEntry,
} from "./registry-contract.mjs";

const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function walkFiles(dir, base = dir) {
  const out = [];
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => compareCodePoints(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink is not allowed inside plugin directory: ${full}`);
    }
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (entry.isFile() && !/^readme/i.test(entry.name)) {
      out.push(path.relative(base, full).replace(/\\/g, "/"));
    }
  }
  return out.sort(compareCodePoints);
}

export function buildRegistry(options = {}) {
  const opts = typeof options === "string" ? { rootDir: options } : options;
  const resolvedRootDir = opts.rootDir
    ? path.resolve(opts.rootDir)
    : opts.pluginsDir
      ? path.dirname(path.resolve(opts.pluginsDir))
      : defaultRootDir;
  const resolvedPluginsDir = opts.pluginsDir
    ? path.resolve(opts.pluginsDir)
    : path.join(resolvedRootDir, "plugins");
  const resolvedRegistryPath = opts.registryPath
    ? path.resolve(opts.registryPath)
    : path.join(resolvedRootDir, "registry.json");
  const write = opts.write ?? false;
  const limits = opts.limits ?? {};
  const maxPluginFiles = limits.maxPluginFiles ?? MAX_PLUGIN_FILES;
  const maxPluginFileBytes = limits.maxPluginFileBytes ?? MAX_PLUGIN_FILE_BYTES;
  const maxPluginTotalBytes = limits.maxPluginTotalBytes ?? MAX_PLUGIN_TOTAL_BYTES;
  const maxRegistryBytes = limits.maxRegistryBytes ?? MAX_REGISTRY_BYTES;

  const entries = [];
  const seenIds = new Map();
  const seenIdOrAlias = new Map();
  const seenPrefixes = new Map();
  const dirEntries = fs
    .readdirSync(resolvedPluginsDir, { withFileTypes: true })
    .sort((a, b) => compareCodePoints(a.name, b.name));

  for (const dirEntry of dirEntries) {
    const pluginDir = path.join(resolvedPluginsDir, dirEntry.name);
    if (dirEntry.isSymbolicLink()) {
      throw new Error(`Symlink is not allowed at plugin folder level: ${pluginDir}`);
    }
    if (!dirEntry.isDirectory()) continue;

    const manifestPath = path.join(pluginDir, "plugin.json");
    if (!fs.existsSync(manifestPath)) continue;
    if (fs.lstatSync(manifestPath).isSymbolicLink()) {
      throw new Error(`Symlink is not allowed for manifest: ${manifestPath}`);
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const normalized = validatePluginManifest(manifest, { pluginDir, manifestPath });

    const idLower = manifest.id.trim().toLowerCase();
    if (seenIds.has(idLower)) {
      throw new Error(
        `Duplicate plugin id "${manifest.id}" in ${manifestPath} (already declared in ${seenIds.get(idLower)})`,
      );
    }
    seenIds.set(idLower, manifestPath);

    const existingIdOrAlias = seenIdOrAlias.get(idLower);
    if (existingIdOrAlias && existingIdOrAlias.manifestPath !== manifestPath) {
      throw new Error(
        `Plugin id "${manifest.id}" in ${manifestPath} collides with ${existingIdOrAlias.kind} "${existingIdOrAlias.raw}" in ${existingIdOrAlias.manifestPath}`,
      );
    }
    seenIdOrAlias.set(idLower, { manifestPath, kind: "plugin id", raw: manifest.id });

    const relFiles = walkFiles(pluginDir);
    if (relFiles.length > maxPluginFiles) {
      throw new Error(
        `Plugin "${manifest.id}" has ${relFiles.length} files, exceeding MAX_PLUGIN_FILES (${maxPluginFiles})`,
      );
    }

    const seenLowerPaths = new Set();
    let totalBytes = 0;
    const files = relFiles.map((relPath) => {
      const lowerPath = relPath.toLowerCase();
      if (seenLowerPaths.has(lowerPath)) {
        throw new Error(
          `Case-insensitive file path collision in plugin "${manifest.id}": "${relPath}"`,
        );
      }
      seenLowerPaths.add(lowerPath);

      const abs = path.join(pluginDir, relPath);
      const bytes = fs.readFileSync(abs);
      if (bytes.length > maxPluginFileBytes) {
        throw new Error(
          `File "${relPath}" in plugin "${manifest.id}" is ${bytes.length} bytes, exceeding MAX_PLUGIN_FILE_BYTES (${maxPluginFileBytes})`,
        );
      }
      totalBytes += bytes.length;
      if (totalBytes > maxPluginTotalBytes) {
        throw new Error(
          `Total size of plugin "${manifest.id}" (${totalBytes} bytes) exceeds MAX_PLUGIN_TOTAL_BYTES (${maxPluginTotalBytes})`,
        );
      }
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      return {
        path: relPath,
        url: `plugins/${dirEntry.name}/${relPath}`,
        sha256,
        size: bytes.length,
      };
    });

    const entry = {
      id: manifest.id,
      name: manifest.name,
      display_name: manifest.display_name || manifest.name,
      version: manifest.version,
      category: normalized.category,
      description: manifest.description || "",
      author: manifest.author || "Tanner",
      license: manifest.license || "MIT",
      homepage: manifest.homepage || null,
      min_runner_version: manifest.min_runner_version || DEFAULT_MIN_RUNNER_VERSION,
      session_prefix: manifest.session_prefix || `${manifest.id}_`,
      ...(Array.isArray(manifest.session_prefixes)
        ? { session_prefixes: manifest.session_prefixes }
        : {}),
      icon: manifest.icon || null,
      aliases: Array.isArray(manifest.aliases) ? manifest.aliases : [],
      capabilities: manifest.capabilities || {},
      runtime: manifest.runtime || { protocol: "acp" },
      files,
    };

    validateRegistryEntry(entry, { pluginDir, limits });

    for (const alias of entry.aliases) {
      const trimmedAlias = alias.trim();
      const aliasLower = trimmedAlias.toLowerCase();
      const prev = seenIdOrAlias.get(aliasLower);
      if (prev && prev.manifestPath !== manifestPath) {
        throw new Error(
          `Duplicate alias "${trimmedAlias}" in ${manifestPath} (collides with ${prev.kind} "${prev.raw}" in ${prev.manifestPath})`,
        );
      }
      if (!prev) {
        seenIdOrAlias.set(aliasLower, { manifestPath, kind: "alias", raw: trimmedAlias });
      }
    }

    const effectivePrefixes = new Map();
    const registerLocalPrefix = (rawPrefix) => {
      const trimmed = rawPrefix.trim();
      const lower = trimmed.toLowerCase();
      if (!effectivePrefixes.has(lower)) {
        effectivePrefixes.set(lower, trimmed);
      }
    };
    registerLocalPrefix(entry.session_prefix);
    if (Array.isArray(entry.session_prefixes)) {
      for (const prefix of entry.session_prefixes) {
        registerLocalPrefix(prefix);
      }
    }
    for (const [prefixLower, rawPrefix] of effectivePrefixes) {
      const prev = seenPrefixes.get(prefixLower);
      if (prev) {
        throw new Error(
          `Duplicate session prefix "${rawPrefix}" in ${manifestPath} (collides with "${prev.raw}" in ${prev.manifestPath})`,
        );
      }
      seenPrefixes.set(prefixLower, { manifestPath, raw: rawPrefix });
    }

    entries.push(entry);
  }

  const registry = {
    schema_version: 1,
    name: "AgentHub Official Plugins",
    generated_at: "2026-11-20T00:00:00.000Z",
    plugins: entries,
  };

  const serialized = JSON.stringify(registry, null, 2) + "\n";
  const serializedBytes = Buffer.byteLength(serialized, "utf8");
  if (serializedBytes > maxRegistryBytes) {
    throw new Error(
      `Serialized registry.json is ${serializedBytes} bytes, exceeding MAX_REGISTRY_BYTES (${maxRegistryBytes})`,
    );
  }

  if (write) {
    fs.writeFileSync(resolvedRegistryPath, serialized, "utf8");
  }

  return {
    registry,
    serialized,
    registryPath: resolvedRegistryPath,
  };
}

function parseArgs(argv) {
  let check = false;
  let rootDir = defaultRootDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--root requires a directory path");
      }
      rootDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { check, rootDir };
}

function main() {
  const { check, rootDir } = parseArgs(process.argv.slice(2));
  const result = buildRegistry({ rootDir, write: !check });

  if (check) {
    if (!fs.existsSync(result.registryPath)) {
      console.error(`registry.json not found at ${result.registryPath}`);
      process.exit(1);
    }
    const onDisk = fs.readFileSync(result.registryPath, "utf8");
    if (onDisk !== result.serialized) {
      console.error(
        `registry.json is out of date at ${result.registryPath}. Run "node scripts/build-registry.mjs" to regenerate.`,
      );
      process.exit(1);
    }
    console.log(
      `OK: registry.json is up to date with ${result.registry.plugins.length} plugins: ${result.registry.plugins.map((e) => e.id).join(", ")}`,
    );
    return;
  }

  console.log(
    `Built registry.json with ${result.registry.plugins.length} plugins: ${result.registry.plugins.map((e) => e.id).join(", ")}`,
  );
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main();
}
