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
  env: process.env,
});

let closing = false;
function killChildTree() {
  if (closing || child.exitCode !== null || !child.pid) return;
  closing = true;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } else {
      child.kill("SIGTERM");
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
  process.stderr.write(`acp-proxy: failed to spawn ${command}: ${err.message}\n`);
  process.exit(1);
});

child.on("close", (code) => {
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
  setTimeout(killChildTree, 1500).unref?.();
});

process.on("SIGINT", killChildTree);
process.on("SIGTERM", killChildTree);
