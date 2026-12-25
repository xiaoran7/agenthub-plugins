import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";

const EXCLUDED_DIRS = new Set([".git", "node_modules"]);
const MJS_EXTENSION = ".mjs";
const MAX_BUFFER = 50 * 1024 * 1024;

function parseArgs(argv) {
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

function isExcludedPath(relPath) {
  const parts = relPath.replace(/\\/g, "/").split("/");
  return parts.some((part) => EXCLUDED_DIRS.has(part));
}

function isMjsFile(relPath) {
  return path.extname(relPath).toLowerCase() === MJS_EXTENSION;
}

function isRegularFile(fullPath) {
  if (!existsSync(fullPath)) {
    return false;
  }
  const stat = lstatSync(fullPath);
  return !stat.isSymbolicLink() && stat.isFile();
}

function walkDirectory(rootDir) {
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
      } else if (entry.isFile() && isMjsFile(entry.name)) {
        results.push(relPath);
      }
    }
  }

  walk(rootDir, "");
  return results;
}

function collectMjsFiles(rootDir, useGit) {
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
        .filter((relPath) => relPath.length > 0 && !isExcludedPath(relPath) && isMjsFile(relPath))
        .filter((relPath) => isRegularFile(path.join(rootDir, relPath)))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      // Fall back to directory walk when git metadata is unavailable.
    }
  }
  return walkDirectory(rootDir);
}

function collectStagedMjsFiles(rootDir) {
  const output = execFileSync(
    "git",
    ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"],
    { cwd: rootDir, maxBuffer: MAX_BUFFER },
  );
  return output
    .toString("utf8")
    .split("\0")
    .filter((relPath) => relPath.length > 0 && !isExcludedPath(relPath) && isMjsFile(relPath))
    .sort((a, b) => a.localeCompare(b));
}

function checkWorkingTreeFile(rootDir, relPath) {
  const fullPath = path.join(rootDir, relPath);
  const result = spawnSync(process.execPath, ["--check", fullPath], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    return detail || `Syntax check failed with exit code ${result.status}`;
  }
  return null;
}

function checkStagedFile(rootDir, relPath) {
  const stagedBytes = execFileSync("git", ["show", `:${relPath}`], {
    cwd: rootDir,
    maxBuffer: MAX_BUFFER,
  });
  const result = spawnSync(process.execPath, ["--check", "--input-type=module"], {
    cwd: rootDir,
    input: stagedBytes,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    return detail || `Syntax check failed with exit code ${result.status}`;
  }
  return null;
}

function main() {
  const { staged, root } = parseArgs(process.argv.slice(2));
  const rootDir = root ?? process.cwd();
  const files = staged
    ? collectStagedMjsFiles(rootDir)
    : collectMjsFiles(rootDir, root === null);

  if (files.length === 0) {
    if (!staged) {
      console.error("check-syntax: no .mjs files found");
      process.exit(1);
    }
    return;
  }

  let failed = 0;
  for (const relPath of files) {
    const error = staged
      ? checkStagedFile(rootDir, relPath)
      : checkWorkingTreeFile(rootDir, relPath);
    if (error) {
      failed += 1;
      console.error(`Syntax error in ${relPath}:\n${error}`);
    }
  }

  if (failed > 0) {
    console.error(`check-syntax: ${failed} of ${files.length} file(s) failed`);
    process.exit(1);
  }

  console.log(`check-syntax: checked ${files.length} file(s) OK`);
}

main();
