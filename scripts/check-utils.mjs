import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";

export const EXCLUDED_DIRS = new Set([".git", "node_modules"]);
export const MAX_BUFFER = 50 * 1024 * 1024;

export function parseArgs(argv) {
  let staged = false;
  let root = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--staged") {
      staged = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--root requires a directory path");
      }
      root = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { staged, root };
}

export function isExcludedPath(relPath) {
  const parts = relPath.replace(/\\/g, "/").split("/");
  return parts.some((part) => EXCLUDED_DIRS.has(part));
}

export function isRegularFile(fullPath) {
  if (!existsSync(fullPath)) {
    return false;
  }
  const stat = lstatSync(fullPath);
  return !stat.isSymbolicLink() && stat.isFile();
}

export function walkDirectory(rootDir, fileFilter = null) {
  const results = [];

  function walk(currentDir, relPrefix) {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) {
          walk(path.join(currentDir, entry.name), relPath);
        }
      } else if (entry.isFile() && (!fileFilter || fileFilter(relPath))) {
        results.push(relPath);
      }
    }
  }

  walk(rootDir, "");
  return results;
}

export function collectFiles(rootDir, useGit, fileFilter = null) {
  if (useGit) {
    try {
      const output = execFileSync(
        "git",
        ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        { cwd: rootDir, maxBuffer: MAX_BUFFER },
      );
      return output
        .toString("utf8")
        .split("\0")
        .filter(
          (relPath) =>
            relPath.length > 0 &&
            !isExcludedPath(relPath) &&
            (!fileFilter || fileFilter(relPath)),
        )
        .filter((relPath) => isRegularFile(path.join(rootDir, relPath)))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      // Fall back to directory walk when git metadata is unavailable.
    }
  }
  return walkDirectory(rootDir, fileFilter);
}

export function collectStagedFiles(rootDir, fileFilter = null) {
  const output = execFileSync(
    "git",
    ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"],
    { cwd: rootDir, maxBuffer: MAX_BUFFER },
  );
  return output
    .toString("utf8")
    .split("\0")
    .filter(
      (relPath) =>
        relPath.length > 0 &&
        !isExcludedPath(relPath) &&
        (!fileFilter || fileFilter(relPath)),
    )
    .sort((a, b) => a.localeCompare(b));
}

export function readStagedFile(rootDir, relPath) {
  return execFileSync("git", ["show", `:${relPath}`], {
    cwd: rootDir,
    maxBuffer: MAX_BUFFER,
  });
}
