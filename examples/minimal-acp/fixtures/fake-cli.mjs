#!/usr/bin/env node
// Isolated fake CLI fixture for local contract testing.
// Makes no network calls and requires no credentials.

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("minimal-fake-cli 0.1.0\n");
  process.exit(0);
}

let promptText = "";
let delayMs = Number(
  process.env.AGENTHUB_TEST_CLI_DELAY_MS || process.env.MINIMAL_CLI_DELAY_MS || "0",
);
if (!Number.isFinite(delayMs) || delayMs < 0) {
  delayMs = 0;
}

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--prompt" && i + 1 < args.length) {
    promptText = args[i + 1];
    i += 1;
  } else if (args[i] === "--delay-ms" && i + 1 < args.length) {
    const parsed = Number(args[i + 1]);
    if (Number.isFinite(parsed) && parsed >= 0) {
      delayMs = parsed;
    }
    i += 1;
  }
}

let timer = null;

function handleSignal() {
  if (timer) {
    clearTimeout(timer);
  }
  process.exit(143);
}

process.on("SIGTERM", handleSignal);
process.on("SIGINT", handleSignal);

process.stdout.write(JSON.stringify({ type: "chunk", text: `Started: ${promptText || "(empty)"}` }) + "\n");

if (delayMs > 0) {
  timer = setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "chunk", text: `Completed: ${promptText || "(empty)"}` }) + "\n");
    process.exit(0);
  }, delayMs);
} else {
  process.stdout.write(JSON.stringify({ type: "chunk", text: `Completed: ${promptText || "(empty)"}` }) + "\n");
  process.exit(0);
}
