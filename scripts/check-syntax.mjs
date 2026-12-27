import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  collectFiles,
  collectStagedFiles,
  parseArgs,
  readStagedFile,
} from "./check-utils.mjs";

const MJS_EXTENSION = ".mjs";

function isMjsFile(relPath) {
  return path.extname(relPath).toLowerCase() === MJS_EXTENSION;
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
  const stagedBytes = readStagedFile(rootDir, relPath);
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
    ? collectStagedFiles(rootDir, isMjsFile)
    : collectFiles(rootDir, root === null, isMjsFile);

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
