import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginsDir = path.join(rootDir, "plugins");
const registryPath = path.join(rootDir, "registry.json");

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (entry.isFile() && !/^readme/i.test(entry.name)) {
      out.push(path.relative(base, full).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

const entries = [];
for (const dirEntry of fs.readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!dirEntry.isDirectory()) continue;
  const pluginDir = path.join(pluginsDir, dirEntry.name);
  const manifestPath = path.join(pluginDir, "plugin.json");
  if (!fs.existsSync(manifestPath)) continue;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schema_version !== 1) {
    throw new Error(`Unsupported schema_version in ${manifestPath}`);
  }
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(manifest.id || "")) {
    throw new Error(`Invalid plugin id ${manifest.id} in ${manifestPath}`);
  }
  const relFiles = walkFiles(pluginDir);
  const files = relFiles.map((relPath) => {
    const abs = path.join(pluginDir, relPath);
    const bytes = fs.readFileSync(abs);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    return {
      path: relPath,
      url: `plugins/${dirEntry.name}/${relPath}`,
      sha256,
      size: bytes.length,
    };
  });
  entries.push({
    id: manifest.id,
    name: manifest.name,
    display_name: manifest.display_name || manifest.name,
    version: manifest.version,
    category: manifest.category || "agent",
    description: manifest.description || "",
    author: manifest.author || "Tanner",
    license: manifest.license || "MIT",
    homepage: manifest.homepage || null,
    min_runner_version: manifest.min_runner_version || "2.8.0",
    session_prefix: manifest.session_prefix || `${manifest.id}_`,
    ...(Array.isArray(manifest.session_prefixes)
      ? { session_prefixes: manifest.session_prefixes }
      : {}),
    icon: manifest.icon || null,
    aliases: Array.isArray(manifest.aliases) ? manifest.aliases : [],
    capabilities: manifest.capabilities || {},
    runtime: manifest.runtime || { protocol: "acp" },
    files,
  });
}

const registry = {
  schema_version: 1,
  name: "AgentHub Official Plugins",
  generated_at: "2026-11-20T00:00:00.000Z",
  plugins: entries,
};

fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + "\n", "utf8");
console.log(`Built registry.json with ${entries.length} plugins: ${entries.map((e) => e.id).join(", ")}`);
