import { readFileSync } from "node:fs";
import path from "node:path";
import {
  collectFiles,
  collectStagedFiles,
  parseArgs,
  readStagedFile,
} from "./check-utils.mjs";

const BINARY_EXTENSIONS = new Set([
  ".7z",
  ".a",
  ".class",
  ".db",
  ".dll",
  ".dylib",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".jar",
  ".jpeg",
  ".jpg",
  ".lib",
  ".mp3",
  ".o",
  ".obj",
  ".ogg",
  ".otf",
  ".pdf",
  ".png",
  ".so",
  ".sqlite",
  ".tar",
  ".ttf",
  ".wav",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function isBinaryFile(relPath) {
  return BINARY_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

function checkContent(relPath, bytes) {
  const issues = [];
  let text;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    issues.push(`${relPath}: invalid UTF-8 encoding`);
    return issues;
  }

  if (text.includes("\r")) {
    const crlfLine = text.split("\n").findIndex((line) => line.includes("\r")) + 1;
    issues.push(`${relPath}:${crlfLine}: non-LF line ending (CR/CRLF) is not allowed`);
  }

  return issues;
}

function main() {
  const { staged, root } = parseArgs(process.argv.slice(2));
  const rootDir = root ?? process.cwd();
  const files = staged
    ? collectStagedFiles(rootDir)
    : collectFiles(rootDir, root === null);

  let checked = 0;
  const allIssues = [];

  for (const relPath of files) {
    if (isBinaryFile(relPath)) {
      continue;
    }
    const bytes = staged
      ? readStagedFile(rootDir, relPath)
      : readFileSync(path.join(rootDir, relPath));
    checked += 1;
    allIssues.push(...checkContent(relPath, bytes));
  }

  if (!staged && checked === 0) {
    console.error("check-hygiene: no non-binary files found");
    process.exit(1);
  }

  if (allIssues.length > 0) {
    for (const issue of allIssues) {
      console.error(`hygiene: ${issue}`);
    }
    console.error(`check-hygiene: found ${allIssues.length} issue(s) across ${checked} file(s)`);
    process.exit(1);
  }

  console.log(`check-hygiene: checked ${checked} file(s) OK`);
}

main();
