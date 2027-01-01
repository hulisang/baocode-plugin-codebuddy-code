import { spawn } from "node:child_process";
import process from "node:process";

const [, , command, ...args] = process.argv;
if (!command) {
  process.stderr.write("acp-proxy: missing target command\n");
  process.exit(2);
}

const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
const child = spawn(command, args, {
  stdio: ["pipe", "pipe", "pipe"],
  shell: useShell,
  windowsHide: true,
  env: process.env,
});

let closing = false;
let stdinEndTimer = null;
let forceKillTimer = null;

function clearTimers() {
  if (stdinEndTimer) {
    clearTimeout(stdinEndTimer);
    stdinEndTimer = null;
  }
  if (forceKillTimer) {
    clearTimeout(forceKillTimer);
    forceKillTimer = null;
  }
}

function isChildAlive() {
  return child.exitCode === null && child.signalCode === null && Boolean(child.pid);
}

function killChild() {
  if (closing || !isChildAlive()) return;
  closing = true;
  try {
    if (process.platform === "win32") {
      // Terminate via the child's OS process handle (never PID-based taskkill,
      // avoiding PID-reuse hazards; BaoCode's Job Object reaps descendants).
      child.kill();
    } else {
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        if (isChildAlive()) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 1500);
      forceKillTimer.unref?.();
    }
  } catch {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);

child.on("error", (err) => {
  clearTimers();
  process.stderr.write(`acp-proxy: failed to spawn ${command}: ${err.message}\n`);
  process.exit(1);
});

child.on("close", (code) => {
  clearTimers();
  process.exit(typeof code === "number" ? code : 0);
});

function rewriteLine(line) {
  if (
    !line.includes("session/set_config_option") ||
    (!line.includes("contextSize") && !line.includes('"context"'))
  ) {
    return line;
  }
  try {
    const msg = JSON.parse(line);
    if (
      msg &&
      typeof msg === "object" &&
      msg.method === "session/set_config_option" &&
      msg.params &&
      typeof msg.params === "object" &&
      (msg.params.configId === "contextSize" ||
        msg.params.configId === "context")
    ) {
      msg.params.configId = "context_window";
      return JSON.stringify(msg);
    }
  } catch {
    // pass malformed lines through untouched
  }
  return line;
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let nl;
  while ((nl = stdinBuf.indexOf("\n")) !== -1) {
    const line = stdinBuf.slice(0, nl);
    stdinBuf = stdinBuf.slice(nl + 1);
    const hasCr = line.endsWith("\r");
    const clean = hasCr ? line.slice(0, -1) : line;
    const out = rewriteLine(clean);
    try {
      child.stdin.write(`${out}${hasCr ? "\r\n" : "\n"}`);
    } catch {
      // child closed
    }
  }
});

process.stdin.on("end", () => {
  if (stdinBuf.length > 0) {
    const out = rewriteLine(stdinBuf);
    stdinBuf = "";
    try {
      child.stdin.write(out);
    } catch {
      // child closed
    }
  }
  try {
    child.stdin.end();
  } catch {
    // ignore
  }
  stdinEndTimer = setTimeout(killChild, 1500);
  stdinEndTimer.unref?.();
});

process.on("SIGINT", killChild);
process.on("SIGTERM", killChild);
