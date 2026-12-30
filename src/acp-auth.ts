import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import * as kernelSdk from "@baocode/kernel-sdk";
import { findExecutable, parseCliArgs } from "@baocode/kernel-sdk";
import {
  authFileUnderHome,
  normalizePlatform,
  realUserHomeDir,
  type HostLike,
} from "./accounts.ts";

interface SdkSubprocessLike {
  pid: number;
  stdin?: {
    write(chunk: string | Uint8Array): unknown;
    flush?: () => unknown;
    end?: () => unknown;
  } | number | null;
  stdout?: ReadableStream<Uint8Array> | number | null;
  stderr?: ReadableStream<Uint8Array> | number | null;
  exited: Promise<number>;
  kill?: (signal?: number | NodeJS.Signals) => void;
}

interface SdkProcessApi {
  resolveSpawnCommand?: (
    executable: string,
    args: string[],
    opts?: { env?: Record<string, string | undefined>; platform?: string },
  ) => { command: string; args: string[] };
  spawnProcessTree?: (
    cmd: string[],
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      stdin?: "pipe" | "ignore";
      stdout?: "pipe" | "ignore";
      stderr?: "pipe" | "ignore";
      windowsHide?: boolean;
    },
  ) => SdkSubprocessLike;
  terminateProcessTree?: (
    proc: SdkSubprocessLike,
    opts?: { graceMs?: number; force?: boolean; closeStdin?: () => unknown },
  ) => Promise<boolean>;
  killProcessTreeBestEffort?: (
    proc: SdkSubprocessLike,
    opts?: { signal?: NodeJS.Signals; graceMs?: number },
  ) => void;
}

const sdkProcessApi = kernelSdk as unknown as SdkProcessApi;

interface ManagedChildProcess {
  writeStdin(text: string): void;
  onStdout(cb: (chunk: string) => void): void;
  onStderr(cb: (chunk: string) => void): void;
  onError(cb: (err: Error) => void): void;
  onClose(cb: (code: number | null) => void): void;
  terminate(): void;
}

function cleanEnvRecord(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

async function pumpTextStream(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  onChunk: (text: string) => void,
): Promise<void> {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const text = decoder.decode(value, { stream: true });
        if (text) onChunk(text);
      }
    }
    const tail = decoder.decode();
    if (tail) onChunk(tail);
  } catch {
    // stream closed during termination
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function spawnManagedCli(
  executable: string,
  args: string[],
  opts: {
    env: Record<string, string | undefined>;
    stdin: "pipe" | "ignore";
    stderr: "pipe" | "ignore";
  },
): ManagedChildProcess {
  const stdoutListeners: Array<(chunk: string) => void> = [];
  const stderrListeners: Array<(chunk: string) => void> = [];
  const errorListeners: Array<(err: Error) => void> = [];
  const closeListeners: Array<(code: number | null) => void> = [];

  if (
    typeof sdkProcessApi.spawnProcessTree === "function" &&
    typeof sdkProcessApi.resolveSpawnCommand === "function"
  ) {
    const cleanEnv = cleanEnvRecord(opts.env);
    let proc: SdkSubprocessLike | null = null;
    try {
      const spec = sdkProcessApi.resolveSpawnCommand(executable, args, {
        env: cleanEnv,
      });
      proc = sdkProcessApi.spawnProcessTree([spec.command, ...spec.args], {
        env: cleanEnv,
        stdin: opts.stdin,
        stdout: "pipe",
        stderr: opts.stderr,
        windowsHide: true,
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      queueMicrotask(() => {
        for (const cb of errorListeners) cb(error);
      });
      return {
        writeStdin() {},
        onStdout(cb) {
          stdoutListeners.push(cb);
        },
        onStderr(cb) {
          stderrListeners.push(cb);
        },
        onError(cb) {
          errorListeners.push(cb);
        },
        onClose(cb) {
          closeListeners.push(cb);
        },
        terminate() {},
      };
    }

    const activeProc = proc;
    let closed = false;
    const stdoutDone = pumpTextStream(activeProc.stdout, (chunk) => {
      for (const cb of stdoutListeners) cb(chunk);
    });
    const stderrDone =
      opts.stderr === "pipe"
        ? pumpTextStream(activeProc.stderr, (chunk) => {
            for (const cb of stderrListeners) cb(chunk);
          })
        : Promise.resolve();

    activeProc.exited
      .then(async (code) => {
        await Promise.allSettled([stdoutDone, stderrDone]);
        if (closed) return;
        closed = true;
        for (const cb of closeListeners) cb(typeof code === "number" ? code : null);
      })
      .catch(() => {
        if (closed) return;
        closed = true;
        for (const cb of closeListeners) cb(null);
      });

    let terminating = false;
    return {
      writeStdin(text) {
        const stdin = activeProc.stdin;
        if (!stdin || typeof stdin === "number") return;
        try {
          stdin.write(text);
          stdin.flush?.();
        } catch {
          // ignore write failure if process exited
        }
      },
      onStdout(cb) {
        stdoutListeners.push(cb);
      },
      onStderr(cb) {
        stderrListeners.push(cb);
      },
      onError(cb) {
        errorListeners.push(cb);
      },
      onClose(cb) {
        closeListeners.push(cb);
      },
      terminate() {
        if (terminating) return;
        terminating = true;
        if (typeof sdkProcessApi.terminateProcessTree === "function") {
          void sdkProcessApi.terminateProcessTree(activeProc, {
            graceMs: 1200,
          });
        } else if (typeof sdkProcessApi.killProcessTreeBestEffort === "function") {
          sdkProcessApi.killProcessTreeBestEffort(activeProc, {
            signal: "SIGTERM",
            graceMs: 1200,
          });
        } else {
          try {
            activeProc.kill?.("SIGTERM");
          } catch {
            // ignore
          }
        }
      },
    };
  }

  // Fallback for older BaoCode hosts without SDK process-tree primitives
  const useShell =
    process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
  const child = spawn(executable, args, {
    stdio: [opts.stdin, "pipe", opts.stderr],
    shell: useShell,
    windowsHide: true,
    env: opts.env as NodeJS.ProcessEnv,
  });

  child.stdout?.on("data", (d) => {
    const chunk = d.toString();
    for (const cb of stdoutListeners) cb(chunk);
  });
  child.stderr?.on("data", (d) => {
    const chunk = d.toString();
    for (const cb of stderrListeners) cb(chunk);
  });
  child.on("error", (err) => {
    for (const cb of errorListeners) cb(err);
  });
  child.on("close", (code) => {
    for (const cb of closeListeners) cb(code);
  });

  let terminating = false;
  return {
    writeStdin(text) {
      try {
        child.stdin?.write(text);
      } catch {
        // ignore write failure if process exited
      }
    },
    onStdout(cb) {
      stdoutListeners.push(cb);
    },
    onStderr(cb) {
      stderrListeners.push(cb);
    },
    onError(cb) {
      errorListeners.push(cb);
    },
    onClose(cb) {
      closeListeners.push(cb);
    },
    terminate() {
      if (terminating || child.exitCode !== null || !child.pid) return;
      terminating = true;
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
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
    },
  };
}

export interface KernelOptionShape {
  id: string;
  label: string;
  description?: string;
}

export interface ProbeModel {
  id: string;
  label: string;
  name: string;
  description?: string;
}

export interface ProbeResult {
  authenticated: boolean;
  version: string | null;
  executable: string | null;
  modelCount: number;
  models: ProbeModel[];
  effortsByModel: Record<string, KernelOptionShape[]>;
  contextsByModel: Record<string, KernelOptionShape[]>;
  error: string | null;
}

const cachedEffortsByModel = new Map<string, KernelOptionShape[]>();
const cachedContextsByModel = new Map<string, KernelOptionShape[]>();

function mapToRecord(
  map: Map<string, KernelOptionShape[]>,
): Record<string, KernelOptionShape[]> {
  const out: Record<string, KernelOptionShape[]> = {};
  for (const [k, v] of map.entries()) {
    out[k] = v;
  }
  return out;
}

function extractSelectOptions(opt: Record<string, unknown>): KernelOptionShape[] {
  const rawChoices = Array.isArray(opt.options) ? opt.options : [];
  return rawChoices
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === "object",
    )
    .map((rec) => {
      const optValue =
        typeof rec.value === "string"
          ? rec.value
          : typeof rec.id === "string"
            ? rec.id
            : "";
      if (!optValue) return null;
      const label =
        typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim()
          : typeof rec.label === "string" && rec.label.trim()
            ? rec.label.trim()
            : optValue;
      const description =
        typeof rec.description === "string" && rec.description.trim()
          ? rec.description.trim()
          : undefined;
      return {
        id: optValue,
        label,
        ...(description ? { description } : {}),
      };
    })
    .filter((x): x is KernelOptionShape => x !== null);
}

export function extractSettingsFromConfigOptions(raw: unknown): {
  modelId: string | null;
  effortOptions: KernelOptionShape[];
  effortSelected: string | null;
  contextOptions: KernelOptionShape[];
  contextSelected: string | null;
  sawContext: boolean;
} {
  let modelId: string | null = null;
  let effortOptions: KernelOptionShape[] = [];
  let effortSelected: string | null = null;
  let contextOptions: KernelOptionShape[] = [];
  let contextSelected: string | null = null;
  let sawContext = false;

  if (!Array.isArray(raw)) {
    return {
      modelId,
      effortOptions,
      effortSelected,
      contextOptions,
      contextSelected,
      sawContext,
    };
  }
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const opt = item as Record<string, unknown>;
    const id = typeof opt.id === "string" ? opt.id : "";
    const lowerId = id.toLowerCase();
    const category =
      typeof opt.category === "string" ? opt.category.toLowerCase() : "";
    const selectedRaw = opt.currentValue ?? opt.value;
    const selected =
      typeof selectedRaw === "string" && selectedRaw.trim()
        ? selectedRaw.trim()
        : null;

    if (id === "model" || category === "model" || lowerId.endsWith("_model")) {
      modelId = selected;
    } else if (
      category === "thought_level" ||
      category === "reasoning_effort" ||
      category === "effort" ||
      lowerId.includes("thought") ||
      lowerId.includes("effort") ||
      lowerId.includes("reasoning")
    ) {
      effortOptions = extractSelectOptions(opt);
      effortSelected = selected;
    } else if (
      category === "context_window" ||
      lowerId === "context_window" ||
      lowerId === "contextsize"
    ) {
      sawContext = true;
      contextOptions = extractSelectOptions(opt);
      contextSelected = selected;
    }
  }
  return {
    modelId,
    effortOptions,
    effortSelected,
    contextOptions,
    contextSelected,
    sawContext,
  };
}

const CREDITS_MULTIPLIER_RE = /(?:^|\s)([xX]\d+(?:\.\d+)?|\d+(?:\.\d+)?[xX])\b/;
const CREDITS_ONLY_RE =
  /^\s*(?:[xX]\d+(?:\.\d+)?|\d+(?:\.\d+)?[xX])(?:\s*credits?)?\s*$/i;

export function creditsMultiplier(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const match = CREDITS_MULTIPLIER_RE.exec(raw);
  if (!match) return null;
  const token = match[1];
  return `x${/^[xX]/.test(token) ? token.slice(1) : token.slice(0, -1)}`;
}

export function modelNameWithMultiplier(
  name: string,
  creditsRaw?: string | null,
): string {
  const multiplier = creditsMultiplier(creditsRaw);
  return multiplier && !name.includes(multiplier)
    ? `${name} · ${multiplier}`
    : name;
}

function isCreditsOnlyDescription(raw?: string | null): boolean {
  return typeof raw === "string" && CREDITS_ONLY_RE.test(raw);
}

/**
 * Enrich ACP model option names with their credit multipliers and parse
 * CodeBuddy's `context_window` option into BaoCode's `contextSize` state.
 */
export function parseModelConfigOptions(raw: unknown): Record<string, unknown> {
  if (!Array.isArray(raw)) return {};
  const patch: Record<string, unknown> = {};
  let sawFullSnapshot = false;
  let sawContextWindow = false;

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const opt = item as Record<string, unknown>;
    const id = typeof opt.id === "string" ? opt.id : "";
    const lowerId = id.toLowerCase();
    const category =
      typeof opt.category === "string" ? opt.category.toLowerCase() : "";

    if (id === "model" || category === "model" || lowerId.endsWith("_model")) {
      sawFullSnapshot = true;
      const flat: Record<string, unknown>[] = [];
      for (const entry of Array.isArray(opt.options) ? opt.options : []) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        if (Array.isArray(rec.options)) {
          const group = rec.group ?? rec.id ?? "group";
          for (const sub of rec.options) {
            if (sub && typeof sub === "object") {
              flat.push({ ...(sub as Record<string, unknown>), group });
            }
          }
        } else {
          flat.push(rec);
        }
      }
      const options = flat.map((rec) => {
        const value = typeof rec.value === "string" ? rec.value : undefined;
        const name =
          (typeof rec.name === "string" ? rec.name : undefined) ?? value ?? "";
        const meta =
          rec._meta && typeof rec._meta === "object"
            ? (rec._meta as Record<string, unknown>)
            : null;
        const description =
          typeof rec.description === "string" ? rec.description : undefined;
        const creditsRaw =
          (typeof meta?.credits === "string" ? meta.credits : null) ?? description;
        const out: Record<string, unknown> = {
          ...rec,
          name: modelNameWithMultiplier(name, creditsRaw),
        };
        if (isCreditsOnlyDescription(description)) {
          delete out.description;
        }
        return out;
      });
      const selected = opt.currentValue ?? opt.value;
      patch.model = {
        ...(typeof selected === "string" ? { selected } : {}),
        options,
      };
      continue;
    }

    if (
      category === "context_window" ||
      lowerId === "context_window" ||
      lowerId === "contextsize"
    ) {
      sawContextWindow = true;
      const options = extractSelectOptions(opt);
      const selectedRaw = opt.currentValue ?? opt.value;
      const selected =
        typeof selectedRaw === "string" && selectedRaw.trim()
          ? selectedRaw.trim()
          : null;
      patch.contextSize = {
        options,
        selected,
        ...(cachedContextsByModel.size > 0
          ? { optionsByModel: mapToRecord(cachedContextsByModel) }
          : {}),
      };
      if (selected && /^\d+$/.test(selected)) {
        const parsed = Number(selected);
        if (Number.isFinite(parsed) && parsed > 0) {
          patch.contextWindow = parsed;
        }
      }
      continue;
    }

    if (
      category === "thought_level" ||
      category === "reasoning_effort" ||
      category === "effort" ||
      lowerId.includes("thought") ||
      lowerId.includes("effort") ||
      lowerId.includes("reasoning")
    ) {
      sawFullSnapshot = true;
      const options = extractSelectOptions(opt);
      const selectedRaw = opt.currentValue ?? opt.value;
      const selected =
        typeof selectedRaw === "string" && selectedRaw.trim()
          ? selectedRaw.trim()
          : null;
      patch.effort = {
        options,
        selected,
        ...(cachedEffortsByModel.size > 0
          ? { optionsByModel: mapToRecord(cachedEffortsByModel) }
          : {}),
      };
      continue;
    }

    if (category === "mode" || lowerId === "mode") {
      sawFullSnapshot = true;
    }
  }

  const parsedModelId =
    patch.model &&
    typeof patch.model === "object" &&
    typeof (patch.model as { selected?: unknown }).selected === "string"
      ? (patch.model as { selected: string }).selected
      : null;
  if (parsedModelId) {
    if (patch.effort && typeof patch.effort === "object") {
      const eOpts = (patch.effort as { options?: KernelOptionShape[] }).options;
      if (Array.isArray(eOpts) && eOpts.length > 0) {
        cachedEffortsByModel.set(parsedModelId, eOpts);
        (patch.effort as Record<string, unknown>).optionsByModel = mapToRecord(
          cachedEffortsByModel,
        );
      }
    }
    if (sawContextWindow && patch.contextSize && typeof patch.contextSize === "object") {
      const cOpts = (patch.contextSize as { options?: KernelOptionShape[] }).options;
      if (Array.isArray(cOpts) && cOpts.length > 0) {
        cachedContextsByModel.set(parsedModelId, cOpts);
        (patch.contextSize as Record<string, unknown>).optionsByModel = mapToRecord(
          cachedContextsByModel,
        );
      }
    } else if (sawFullSnapshot && !sawContextWindow) {
      cachedContextsByModel.set(parsedModelId, []);
    }
  }

  if (sawFullSnapshot && !sawContextWindow) {
    patch.contextSize = {
      options: [],
      selected: null,
      ...(cachedContextsByModel.size > 0
        ? { optionsByModel: mapToRecord(cachedContextsByModel) }
        : {}),
    };
  }

  return patch;
}

const LATEST_RELEASE_URL =
  "https://acc-1258344699.cos.accelerate.myqcloud.com/@tencent-ai/codebuddy-code/releases/latest";
const NATIVE_INSTALL_PS1_URL = "https://www.codebuddy.cn/cli/install.ps1";
const NATIVE_INSTALL_SH_URL = "https://www.codebuddy.cn/cli/install.sh";

export function nativeInstallCommand(platform?: string): string {
  return normalizePlatform(platform) === "win32"
    ? `irm ${NATIVE_INSTALL_PS1_URL} | iex`
    : `curl -fsSL ${NATIVE_INSTALL_SH_URL} | bash`;
}

export function extractSemver(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const m = raw
    .trim()
    .match(/(?:^|[^\d.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=$|[^0-9A-Za-z.-])/);
  return m ? m[1] : null;
}

export function isNewerSemver(
  current: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  const cur = extractSemver(current);
  const lat = extractSemver(latest);
  if (!cur || !lat || cur === lat) return false;
  const splitVer = (v: string) => {
    const dash = v.indexOf("-");
    const core = (dash >= 0 ? v.slice(0, dash) : v)
      .split(".")
      .map((n) => Number.parseInt(n, 10));
    const pre = dash >= 0 ? v.slice(dash + 1) : "";
    return { core, pre };
  };
  const a = splitVer(cur);
  const b = splitVer(lat);
  for (let i = 0; i < 3; i++) {
    const diff = (b.core[i] ?? 0) - (a.core[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  if (!a.pre && !b.pre) return false;
  if (a.pre && !b.pre) return true;
  if (!a.pre && b.pre) return false;
  return b.pre.localeCompare(a.pre, undefined, { numeric: true }) > 0;
}

export async function fetchLatestCliVersion(
  signal?: AbortSignal,
): Promise<string> {
  const timeoutSignal = AbortSignal.timeout(12000);
  const combined = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const res = await fetch(LATEST_RELEASE_URL, {
    method: "GET",
    signal: combined,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const text = (await res.text()).trim();
  const ver = extractSemver(text);
  if (!ver) {
    throw new Error(`Invalid version response: "${text.slice(0, 80)}"`);
  }
  return ver;
}

export function resolveExecutable(host: HostLike): string | null {
  const configuredPath =
    typeof host.config.binaryPath === "string"
      ? host.config.binaryPath.trim()
      : undefined;
  const platform = normalizePlatform(host.platform);
  const home = realUserHomeDir(host);
  const extraDirs =
    platform === "win32"
      ? [path.join(home, "AppData", "Local", "codebuddy", "bin")]
      : [
          path.join(home, ".local", "bin"),
          path.join(home, ".codebuddy", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ];
  return findExecutable("codebuddy", {
    configuredPath: configuredPath || undefined,
    alternates: ["codebuddy-code", "cbc"],
    env: host.env,
    extraDirs,
  });
}

function runManagedCommand(
  command: string,
  args: string[],
  opts: {
    env: Record<string, string | undefined>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const timeoutMs = opts.timeoutMs ?? 180000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const proc = spawnManagedCli(command, args, {
      env: opts.env,
      stdin: "ignore",
      stderr: "pipe",
    });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = () => {
      proc.terminate();
      finish(() => reject(new Error("Cancelled.")));
    };
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      proc.terminate();
      finish(() => reject(new Error("Command timed out.")));
    }, timeoutMs);

    proc.onStdout((chunk) => {
      stdout = (stdout + chunk).slice(-16000);
    });
    proc.onStderr((chunk) => {
      stderr = (stderr + chunk).slice(-16000);
    });
    proc.onError((err) => {
      finish(() => reject(err));
    });
    proc.onClose((code) => {
      finish(() => resolve({ code, stdout, stderr }));
    });
  });
}

export interface CliUpdateExecResult {
  ok: boolean;
  updated: boolean;
  version: string | null;
  error: string | null;
}

export async function runCliNativeInstall(
  host: HostLike,
  signal?: AbortSignal,
): Promise<CliUpdateExecResult> {
  const platform = normalizePlatform(host.platform);
  const cmd = platform === "win32" ? "powershell.exe" : "bash";
  const args =
    platform === "win32"
      ? [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `irm ${NATIVE_INSTALL_PS1_URL} | iex`,
        ]
      : ["-c", `curl -fsSL ${NATIVE_INSTALL_SH_URL} | bash`];
  const { code, stdout, stderr } = await runManagedCommand(cmd, args, {
    env: host.env,
    signal,
    timeoutMs: 180000,
  });
  const combined = `${stderr}\n${stdout}`.trim();
  if (code !== 0) {
    return {
      ok: false,
      updated: false,
      version: null,
      error: combined.split(/\r?\n/).slice(-3).join(" ").trim() || `Exit code ${code}`,
    };
  }
  const exe = resolveExecutable(host);
  const version = exe ? await readCliVersion(exe, host.env) : null;
  return {
    ok: Boolean(exe),
    updated: Boolean(exe),
    version,
    error: exe ? null : "Installer completed but codebuddy binary was not found.",
  };
}

export async function runCliSelfUpdate(
  host: HostLike,
  executable: string,
  signal?: AbortSignal,
): Promise<CliUpdateExecResult> {
  const { code, stdout, stderr } = await runManagedCommand(
    executable,
    ["update"],
    {
      env: host.env,
      signal,
      timeoutMs: 180000,
    },
  );
  let parsedJson: {
    success?: boolean;
    version?: string;
    updated?: boolean;
    error?: string;
  } | null = null;
  const jsonMatch = stdout.match(/\{[\s\S]*\}\s*$/);
  if (jsonMatch) {
    try {
      parsedJson = JSON.parse(jsonMatch[0]) as typeof parsedJson;
    } catch {
      parsedJson = null;
    }
  }
  const combined = `${stderr}\n${stdout}`.trim();
  if (code !== 0 || parsedJson?.success === false) {
    const errText =
      parsedJson?.error ||
      combined.split(/\r?\n/).slice(-3).join(" ").trim() ||
      `Exit code ${code}`;
    return {
      ok: false,
      updated: false,
      version: null,
      error: errText,
    };
  }
  const freshExe = resolveExecutable(host) ?? executable;
  const version =
    extractSemver(parsedJson?.version) ??
    (await readCliVersion(freshExe, host.env));
  return {
    ok: true,
    updated: parsedJson?.updated !== false,
    version,
    error: null,
  };
}

function extraArgsFromConfig(host: HostLike): string[] {
  return parseCliArgs(
    typeof host.config.extraArgs === "string" ? host.config.extraArgs : undefined,
  );
}

function buildChildEnv(
  baseEnv: Record<string, string | undefined>,
  envPatch: Record<string, string>,
  unsetKeys: string[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of unsetKeys) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(envPatch)) {
    env[key] = value;
  }
  return env;
}

export async function readCliVersion(
  executable: string,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let out = "";
    const proc = spawnManagedCli(executable, ["--version"], {
      env,
      stdin: "ignore",
      stderr: "ignore",
    });
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      proc.terminate();
      finish(null);
    }, 5000);
    proc.onStdout((d) => {
      out += d;
    });
    proc.onError(() => finish(null));
    proc.onClose((code) => {
      if (code !== 0) return finish(null);
      const line = out.trim().split(/\r?\n/)[0]?.trim();
      finish(line || null);
    });
  });
}

export async function probeCodeBuddySession(
  host: HostLike,
  opts: {
    envPatch: Record<string, string>;
    unsetKeys: string[];
    cwd?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    probePerModelSettings?: boolean;
  },
): Promise<ProbeResult> {
  const executable = resolveExecutable(host);
  if (!executable) {
    return {
      authenticated: false,
      version: null,
      executable: null,
      modelCount: 0,
      models: [],
      effortsByModel: {},
      contextsByModel: {},
      error: "codebuddy CLI was not found.",
    };
  }

  const version = await readCliVersion(executable, host.env);
  const args = ["--acp", ...extraArgsFromConfig(host)];
  const timeoutMs =
    opts.timeoutMs ?? (opts.probePerModelSettings ? 35000 : 15000);

  return new Promise((resolve) => {
    let settled = false;
    let sessionId: string | null = null;
    let discoveredModels: ProbeModel[] = [];
    let nextModelIdx = 0;
    const effortsByModel: Record<string, KernelOptionShape[]> = {};
    const contextsByModel: Record<string, KernelOptionShape[]> = {};

    const proc = spawnManagedCli(executable, args, {
      env: buildChildEnv(host.env, opts.envPatch, opts.unsetKeys),
      stdin: "pipe",
      stderr: "pipe",
    });

    const finish = (res: ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      proc.terminate();
      resolve(res);
    };

    const onAbort = () =>
      finish({
        authenticated: false,
        version,
        executable,
        modelCount: 0,
        models: [],
        effortsByModel: {},
        contextsByModel: {},
        error: "Cancelled.",
      });

    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (discoveredModels.length > 0 && opts.probePerModelSettings) {
        return finish({
          authenticated: true,
          version,
          executable,
          modelCount: discoveredModels.length,
          models: discoveredModels,
          effortsByModel,
          contextsByModel,
          error: null,
        });
      }
      finish({
        authenticated: false,
        version,
        executable,
        modelCount: 0,
        models: [],
        effortsByModel: {},
        contextsByModel: {},
        error: "Timed out waiting for CodeBuddy ACP.",
      });
    }, timeoutMs);

    const send = (payload: unknown) => {
      proc.writeStdin(`${JSON.stringify(payload)}\n`);
    };

    const finishWithModels = () => {
      for (const [k, v] of Object.entries(effortsByModel)) {
        cachedEffortsByModel.set(k, v);
      }
      for (const [k, v] of Object.entries(contextsByModel)) {
        cachedContextsByModel.set(k, v);
      }
      return finish({
        authenticated: true,
        version,
        executable,
        modelCount: discoveredModels.length,
        models: discoveredModels,
        effortsByModel,
        contextsByModel,
        error: null,
      });
    };

    const probeNextModel = () => {
      if (!sessionId || nextModelIdx >= discoveredModels.length) {
        return finishWithModels();
      }
      const target = discoveredModels[nextModelIdx++];
      send({
        jsonrpc: "2.0",
        id: 100 + nextModelIdx,
        method: "session/set_config_option",
        params: { sessionId, configId: "model", value: target.id },
      });
    };

    let buf = "";
    let stderrTail = "";
    proc.onStderr((d) => {
      stderrTail = (stderrTail + d).slice(-800);
    });

    proc.onStdout((d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            const errMsg =
              typeof (msg.error as { message?: unknown }).message === "string"
                ? (msg.error as { message: string }).message
                : "ACP initialize failed.";
            return finish({
              authenticated: false,
              version,
              executable,
              modelCount: 0,
              models: [],
              effortsByModel: {},
              contextsByModel: {},
              error: errMsg,
            });
          }
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "session/new",
            params: { cwd: opts.cwd || process.cwd(), mcpServers: [] },
          });
        } else if (msg.id === 2) {
          if (msg.error) {
            const errObj = msg.error as { code?: number; message?: string };
            return finish({
              authenticated: false,
              version,
              executable,
              modelCount: 0,
              models: [],
              effortsByModel: {},
              contextsByModel: {},
              error: errObj.message || "Authentication required",
            });
          }
          const result = (msg.result ?? {}) as {
            sessionId?: string;
            configOptions?: unknown;
            models?: {
              availableModels?: Array<{
                modelId?: string;
                name?: string;
                description?: string;
                _meta?: { credits?: string };
              }>;
            };
          };
          sessionId =
            typeof result.sessionId === "string" ? result.sessionId : null;
          const rawModels = result.models?.availableModels ?? [];
          discoveredModels = rawModels
            .filter((m) => typeof m.modelId === "string" && m.modelId.trim())
            .map((m) => {
              const name = (m.name || m.modelId!).trim();
              const creditsRaw = m._meta?.credits ?? m.description;
              const description = isCreditsOnlyDescription(m.description)
                ? undefined
                : m.description;
              return {
                id: m.modelId!.trim(),
                label: modelNameWithMultiplier(name, creditsRaw),
                name,
                ...(description ? { description } : {}),
              };
            });
          if (opts.probePerModelSettings && sessionId && discoveredModels.length > 0) {
            probeNextModel();
            return;
          }
          return finishWithModels();
        } else if (typeof msg.id === "number" && msg.id >= 100) {
          const idx = msg.id - 101;
          const target = discoveredModels[idx];
          if (target && !msg.error) {
            const res = (msg.result ?? {}) as { configOptions?: unknown };
            const parsed = extractSettingsFromConfigOptions(res.configOptions);
            if (parsed.effortOptions.length > 0) {
              effortsByModel[target.id] = parsed.effortOptions;
            }
            contextsByModel[target.id] = parsed.sawContext
              ? parsed.contextOptions
              : [];
          }
          probeNextModel();
        }
      }
    });

    proc.onError((err) => {
      finish({
        authenticated: false,
        version,
        executable,
        modelCount: 0,
        models: [],
        effortsByModel: {},
        contextsByModel: {},
        error: err.message,
      });
    });

    proc.onClose(() => {
      finish({
        authenticated: false,
        version,
        executable,
        modelCount: 0,
        models: [],
        effortsByModel: {},
        contextsByModel: {},
        error: stderrTail.trim() || "CodeBuddy ACP process exited unexpectedly.",
      });
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "baocode-codebuddy-code", version: "0.10.0" },
      },
    });
  });
}

export async function signInCodeBuddyOAuth(
  host: HostLike & { openUrl?: (url: string) => Promise<void> | void },
  opts: {
    stagingHome: string;
    methodId: "external" | "internal" | "iOA" | "selfhosted";
    environment?: string;
    signal: AbortSignal;
    timeoutMs?: number;
  },
): Promise<void> {
  const executable = resolveExecutable(host);
  if (!executable) {
    throw new Error("codebuddy CLI was not found.");
  }

  const stagingConfig = path.join(opts.stagingHome, ".codebuddy");
  mkdirSync(stagingConfig, { recursive: true });

  const envPatch: Record<string, string> = {
    HOME: opts.stagingHome,
    USERPROFILE: opts.stagingHome,
    CODEBUDDY_CONFIG_DIR: stagingConfig,
  };
  if (normalizePlatform(host.platform) === "linux") {
    envPatch.XDG_DATA_HOME = path.join(opts.stagingHome, ".local", "share");
  }
  if (opts.environment) {
    envPatch.CODEBUDDY_INTERNET_ENVIRONMENT = opts.environment;
  }

  const args = ["--acp", ...extraArgsFromConfig(host)];
  const timeoutMs = opts.timeoutMs ?? 180000;

  return new Promise((resolve, reject) => {
    let settled = false;
    let openedUrl = false;
    const proc = spawnManagedCli(executable, args, {
      env: buildChildEnv(host.env, envPatch, [
        "CODEBUDDY_API_KEY",
        "CODEBUDDY_AUTH_TOKEN",
      ]),
      stdin: "pipe",
      stderr: "pipe",
    });

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      proc.terminate();
      fn();
    };

    const onAbort = () => settle(() => reject(new Error("Cancelled.")));
    if (opts.signal.aborted) {
      onAbort();
      return;
    }
    opts.signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      settle(() => reject(new Error("Sign-in timed out.")));
    }, timeoutMs);

    const send = (payload: unknown) => {
      proc.writeStdin(`${JSON.stringify(payload)}\n`);
    };

    let buf = "";
    let stderrTail = "";
    proc.onStderr((d) => {
      stderrTail = (stderrTail + d).slice(-800);
    });

    proc.onStdout((d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.method === "_codebuddy.ai/authUrl") {
          const authUrl = (msg.params as { authUrl?: unknown } | undefined)
            ?.authUrl;
          if (typeof authUrl === "string" && authUrl.trim() && !openedUrl) {
            openedUrl = true;
            // codebuddy --acp calls UrlUtils.openUrl() itself right after emitting
            // _codebuddy.ai/authUrl, so calling host.openUrl() here would open a duplicate tab.
            host.log?.(
              "info",
              "CodeBuddy CLI opened the sign-in page in your browser.",
            );
          }
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            const errMsg =
              (msg.error as { message?: string }).message ||
              "ACP initialize failed.";
            return settle(() => reject(new Error(errMsg)));
          }
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "authenticate",
            params: { methodId: opts.methodId },
          });
        } else if (msg.id === 2) {
          if (msg.error) {
            const errMsg =
              (msg.error as { message?: string }).message || "Sign-in failed.";
            return settle(() => reject(new Error(errMsg)));
          }
          const authPath = authFileUnderHome(
            opts.stagingHome,
            host.platform || process.platform,
          );
          if (!existsSync(authPath)) {
            return settle(() =>
              reject(
                new Error(
                  "Sign-in completed but no credential file was written.",
                ),
              ),
            );
          }
          return settle(() => resolve());
        }
      }
    });

    proc.onError((err) => settle(() => reject(err)));
    proc.onClose(() => {
      const authPath = authFileUnderHome(
        opts.stagingHome,
        host.platform || process.platform,
      );
      if (existsSync(authPath)) {
        settle(() => resolve());
      } else {
        settle(() =>
          reject(
            new Error(stderrTail.trim() || "CodeBuddy sign-in exited early."),
          ),
        );
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "baocode-codebuddy-code", version: "0.10.0" },
      },
    });
  });
}
