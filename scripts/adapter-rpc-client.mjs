import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export function startAdapterSession(pluginDir, envOverrides = {}, options = {}) {
  const {
    command = process.execPath,
    args: customArgs,
    cwd = pluginDir,
    env: explicitEnv,
    defaultTimeoutMs = 15000,
    suppressStderrInError = false,
    onNonJsonLine,
    onRawMessage,
    onRequest: initialOnRequest,
    onNotification: initialOnNotification,
    onExit,
    onError,
  } = options;

  let runtimeArgs = customArgs;
  if (!runtimeArgs) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    runtimeArgs = manifest.runtime.args;
  }

  const child = spawn(command, runtimeArgs, {
    cwd,
    env: explicitEnv ?? { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const decoder = new StringDecoder("utf8");
  let stdoutBuf = "";
  const pending = new Map();
  const notifications = [];
  const notificationHandlers = [];
  const incomingRequests = [];
  const requestHandlers = [];
  if (typeof initialOnRequest === "function") requestHandlers.push(initialOnRequest);
  if (typeof initialOnNotification === "function") notificationHandlers.push(initialOnNotification);

  const stderr = Buffer.alloc(4096);
  const getStderr = () => stderr.subarray(0, stderrBytes).toString("utf8");
  let stderrBytes = 0;
  let exited = false;
  let exitError = null;
  let nextId = 1;

  child.stderr.on("data", (chunk) => {
    if (stderrBytes < stderr.length) chunk.copy(stderr, stderrBytes);
    stderrBytes += chunk.length;
  });

  const rejectAllPending = (err) => {
    for (const [, p] of pending.entries()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  };

  const handleLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const t = line.trim();
    if (!t) return;
    if (!t.startsWith("{")) {
      if (typeof onNonJsonLine === "function") onNonJsonLine(t);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(t);
    } catch {
      if (typeof onNonJsonLine === "function") onNonJsonLine(t);
      return;
    }
    if (typeof onRawMessage === "function") onRawMessage(msg);
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method === undefined) {
      const key = String(msg.id);
      const p = pending.get(key);
      if (p) {
        pending.delete(key);
        if (p.timer) clearTimeout(p.timer);
        p.resolve(msg);
      }
      return;
    }
    if (hasId && typeof msg.method === "string") {
      incomingRequests.push(msg);
      for (const handler of [...requestHandlers]) {
        handler(msg);
      }
      return;
    }
    if (typeof msg.method === "string") {
      notifications.push(msg);
      for (const handler of [...notificationHandlers]) {
        handler(msg);
      }
    }
  };

  child.stdout.on("data", (chunk) => {
    stdoutBuf += decoder.write(chunk);
    let idx = stdoutBuf.indexOf("\n");
    while (idx !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      handleLine(line);
      idx = stdoutBuf.indexOf("\n");
    }
  });

  child.stdout.on("end", () => {
    stdoutBuf += decoder.end();
    if (stdoutBuf.length > 0) {
      const remainder = stdoutBuf;
      stdoutBuf = "";
      handleLine(remainder);
    }
  });

  child.on("error", (err) => {
    exited = true;
    exitError = new Error(`Adapter spawn failed: ${err.message}`);
    rejectAllPending(exitError);
    if (typeof onError === "function") onError(err);
  });

  child.stdin.on("error", (err) => {
    if (err.code !== "EPIPE") rejectAllPending(err);
  });

  child.on("close", (code, signal) => {
    if (exited) return;
    exited = true;
    const adapterStderr = getStderr();
    const detail = suppressStderrInError
      ? stderrBytes > 0
        ? `, stderr=${stderrBytes} bytes suppressed`
        : ""
      : `: ${adapterStderr.trim()}`;
    exitError = new Error(
      suppressStderrInError
        ? `Adapter exited unexpectedly (code=${code}, signal=${signal}${detail})`
        : `Adapter exited unexpectedly (code=${code}, signal=${signal})${detail}`,
    );
    rejectAllPending(exitError);
    if (typeof onExit === "function") onExit(code, signal, adapterStderr);
  });

  const registerPending = (id, method, timeoutMs, resolve, reject) => {
    const key = String(id);
    const effectiveTimeout = timeoutMs > 0 ? timeoutMs : 0;
    let timer = null;
    if (effectiveTimeout > 0) {
      timer = setTimeout(() => {
        pending.delete(key);
        const stderrNote =
          !suppressStderrInError && getStderr().trim()
            ? ` (stderr: ${getStderr().trim()})`
            : "";
        reject(new Error(`RPC "${method}" timed out after ${effectiveTimeout}ms${stderrNote}`));
      }, effectiveTimeout);
    }
    pending.set(key, { resolve, reject, timer });
    return key;
  };

  const rpcRaw = (method, params = {}, timeoutMs = defaultTimeoutMs) => {
    if (exited) {
      return Promise.reject(
        exitError ?? new Error(`Adapter already exited before calling ${method}`),
      );
    }
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const key = registerPending(id, method, timeoutMs, resolve, reject);
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        const entry = pending.get(key);
        if (entry?.timer) clearTimeout(entry.timer);
        pending.delete(key);
        reject(err);
      }
    });
  };

  const rpc = async (method, params = {}, timeoutMs = defaultTimeoutMs) => {
    const msg = await rpcRaw(method, params, timeoutMs);
    if (msg.error) throw new Error(msg.error.message);
    return msg.result;
  };

  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  const respond = (id, result) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  };

  const respondRaw = (id, payload) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n");
  };

  const writeBatch = (items) => {
    const promises = [];
    const lines = [];
    const addedKeys = [];
    for (const item of items) {
      if (item.request) {
        if (exited) {
          promises.push(
            Promise.reject(
              exitError ?? new Error(`Adapter already exited before calling ${item.method}`),
            ),
          );
          continue;
        }
        const id = nextId++;
        const timeoutMs = item.timeoutMs ?? defaultTimeoutMs;
        promises.push(
          new Promise((resolve, reject) => {
            const key = registerPending(id, item.method, timeoutMs, resolve, reject);
            addedKeys.push(key);
          }),
        );
        lines.push(
          JSON.stringify({ jsonrpc: "2.0", id, method: item.method, params: item.params ?? {} }),
        );
      } else {
        lines.push(
          JSON.stringify({ jsonrpc: "2.0", method: item.method, params: item.params ?? {} }),
        );
      }
    }
    if (lines.length > 0) {
      try {
        child.stdin.write(lines.join("\n") + "\n");
      } catch (err) {
        for (const key of addedKeys) {
          const entry = pending.get(key);
          if (entry) {
            if (entry.timer) clearTimeout(entry.timer);
            pending.delete(key);
            entry.reject(err);
          }
        }
      }
    }
    return promises;
  };

  const onRequest = (fn) => {
    requestHandlers.push(fn);
    return () => {
      const idx = requestHandlers.indexOf(fn);
      if (idx >= 0) requestHandlers.splice(idx, 1);
    };
  };

  const onNotification = (fn) => {
    notificationHandlers.push(fn);
    return () => {
      const idx = notificationHandlers.indexOf(fn);
      if (idx >= 0) notificationHandlers.splice(idx, 1);
    };
  };

  const waitFor = (messages, subscribe, kind) => (predicate, timeoutMs = 5000) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`Timed out waiting for adapter ${kind}`));
      }, timeoutMs);
      const unsubscribe = subscribe((msg) => {
        if (predicate(msg)) {
          clearTimeout(timer);
          unsubscribe();
          resolve(msg);
        }
      });
    });
  };

  const close = () => {
    if (exited || child.stdin.writableEnded) return;
    child.stdin.end();
    const force = setTimeout(() => child.kill("SIGKILL"), 1000);
    force.unref();
    child.once("close", () => clearTimeout(force));
  };

  const closeGracefully = (timeoutMs = 4000) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null || exited) {
        resolve(child.exitCode);
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve(-1);
      }, timeoutMs);
      timer.unref();
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      if (!child.stdin.writableEnded) {
        child.stdin.end();
      }
    });

  return {
    child,
    rpc,
    rpcRaw,
    notify,
    respond,
    respondRaw,
    writeBatch,
    onRequest,
    onNotification,
    waitForNotification: waitFor(notifications, onNotification, "notification"),
    waitForRequest: waitFor(incomingRequests, onRequest, "request"),
    notifications,
    incomingRequests,
    getStderr,
    close,
    closeGracefully,
  };
}

export async function callAdapterRaw(pluginDir, envOverrides, requests, options = {}) {
  const session = startAdapterSession(pluginDir, envOverrides, options);
  try {
    const results = [];
    for (const [method, params] of requests) {
      results.push(await session.rpcRaw(method, params));
    }
    return results;
  } finally {
    session.close();
  }
}

export async function callAdapter(pluginDir, envOverrides, requests, options = {}) {
  const responses = await callAdapterRaw(pluginDir, envOverrides, requests, options);
  return responses.map((msg) => {
    if (msg.error) throw new Error(msg.error.message);
    return msg.result;
  });
}
