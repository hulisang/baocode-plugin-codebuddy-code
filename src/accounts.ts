import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

export const CODEBUDDY_ACCOUNTS_MANIFEST = Object.freeze({
  strategies: ["manual", "fill-first", "round-robin", "most-remaining"] as const,
  defaultStrategy: "manual",
  canToggle: true,
  canActivate: true,
  canRename: true,
  canReorder: true,
  supportsConcurrent: true,
});

export type CodeBuddyEnvironment =
  | ""
  | "internal"
  | "ioa"
  | "cloudhosted"
  | "selfhosted";

export const VALID_ENVIRONMENTS = new Set<string>([
  "internal",
  "ioa",
  "cloudhosted",
  "selfhosted",
]);

const SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const AUTH_FILE_NAME = "Tencent-Cloud.coding-copilot.info";

export interface LocalizedText {
  en: string;
  zh: string;
}

export function t(en: string, zh: string): LocalizedText {
  return { en, zh };
}

const BALANCE_STRATEGIES: Record<
  string,
  { id: string; label: LocalizedText; description: LocalizedText }
> = {
  manual: {
    id: "manual",
    label: t("Manual", "手动选择"),
    description: t(
      "Always use the currently selected account for new conversations.",
      "新对话始终使用当前选中的账号。",
    ),
  },
  "fill-first": {
    id: "fill-first",
    label: t("Fill first", "优先消耗当前"),
    description: t(
      "Use the first enabled healthy account in order before moving to the next.",
      "按顺序优先使用第一个可用账号，异常时再顺延到下一个。",
    ),
  },
  "round-robin": {
    id: "round-robin",
    label: t("Round robin", "轮询分配"),
    description: t(
      "Assign each new conversation to the next enabled account in order.",
      "按顺序将每个新对话轮询分配给下一个可用账号。",
    ),
  },
  "most-remaining": {
    id: "most-remaining",
    label: t("Most remaining", "剩余额度最多"),
    description: t(
      "Pick the enabled account with the highest remaining credits for each new conversation.",
      "为每个新对话优先选择当前剩余 Credits 最多的可用账号。",
    ),
  },
};

export function buildBalanceOptions() {
  return CODEBUDDY_ACCOUNTS_MANIFEST.strategies.map(
    (id) => BALANCE_STRATEGIES[id],
  );
}

export interface CodeBuddyAuthMetadata {
  uid: string | null;
  uin: string | null;
  nickname: string | null;
  type: string | null;
  accountType: string | null;
  idp: string | null;
  domain: string | null;
  phoneMasked: string | null;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  fingerprint: string;
}

export interface CustomProviderConfig {
  url: string;
  vendor: string;
  models: string[];
  maxInputTokens: number;
  maxOutputTokens: number;
  supportsToolCall: boolean;
  supportsImages: boolean;
  supportsReasoning: boolean;
}

export const VALID_REASONING_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffort = (typeof VALID_REASONING_EFFORTS)[number];

const VALID_REASONING_EFFORT_SET = new Set<string>(VALID_REASONING_EFFORTS);

export interface CustomModelEntry {
  id: string;
  name?: string;
  vendor?: string;
  url?: string;
  apiKey?: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  contextWindow?: {
    supportedLengths?: number[];
    [key: string]: unknown;
  };
  reasoning?: {
    supportedEfforts?: string[];
    defaultEffort?: string;
    [key: string]: unknown;
  };
  supportsToolCall?: boolean;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  [key: string]: unknown;
}

export interface CustomModelSummary {
  id: string;
  name: string;
  vendor: string;
  url: string;
  host: string;
  apiKeyMasked: string | null;
  maxInputTokens: number | null;
  maxOutputTokens: number | null;
  contextLengths: number[];
  supportedEfforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
  supportsToolCall: boolean;
  supportsImages: boolean;
  supportsReasoning: boolean;
}

interface LegacyCustomSlot {
  id: string;
  label: string;
  hasApiKey: boolean;
  customProvider: CustomProviderConfig;
}

export interface AccountSlot {
  id: string;
  kind: "oauth" | "apiKey";
  source: "browser" | "apiKey";
  label: string;
  email: string | null;
  plan: string | null;
  environment: CodeBuddyEnvironment;
  domain: string | null;
  hasApiKey: boolean;
  hasAuthToken: boolean;
  expiresAt: number | null;
  fingerprint: string | null;
  quotaGroups: Array<{
    name: string;
    description: string | null;
    buckets: Array<{
      id: string;
      window: string;
      name: string;
      remainingFraction: number;
      resetTime: string | null;
    }>;
  }>;
  quotaUpdatedAt: number | null;
  remainingCredits: number | null;
  limitedUntil: number | null;
  checkinActive: boolean | null;
  checkinDate: string | null;
  checkinTodayDone: boolean | null;
  travelAvailable: boolean | null;
  travelHasBuddy: boolean | null;
  travelBuddyName: string | null;
  travelState: "idle" | "traveling" | "arrived" | null;
  travelLocationName: string | null;
  travelArriveAt: number | null;
  travelRewardType: "credit" | "energy" | null;
  travelRewardAmount: number | null;
  travelDate: string | null;
  travelDailyLimitReached: boolean | null;
  enabled: boolean;
  error: string | null;
  status: "ready" | "limited" | "signedOut" | "error";
  createdAt: number;
  updatedAt: number;
}

interface AccountsFileState {
  version: 1;
  activeAccountId: string | null;
  balanceStrategy: string;
  roundRobinCursor: number;
  accounts: AccountSlot[];
}

export interface HostLike {
  config: Record<string, unknown>;
  secrets: Record<string, string | undefined>;
  env: Record<string, string | undefined>;
  dataDir?: string;
  pluginDataDir?: string;
  platform?: string;
  locale?: string;
  log?: (level: string, message: string, data?: unknown) => void;
  getSecret?: (key: string) => Promise<string | null | undefined>;
  setSecret?: (key: string, value: string) => Promise<void>;
  deleteSecret?: (key: string) => Promise<void>;
}

export function secretKeyForApiKey(accountId: string): string {
  return `acct:${accountId}:apiKey`;
}

export function secretKeyForAuthToken(accountId: string): string {
  return `acct:${accountId}:authToken`;
}

export function normalizeEnvironment(raw: unknown): CodeBuddyEnvironment {
  if (typeof raw !== "string") return "";
  const v = raw.trim();
  return VALID_ENVIRONMENTS.has(v) ? (v as CodeBuddyEnvironment) : "";
}

export function normalizePlatform(
  platform?: string,
): "win32" | "darwin" | "linux" {
  const p = (platform ?? process.platform).toLowerCase();
  if (p === "win32" || p === "windows") return "win32";
  if (p === "darwin" || p === "macos") return "darwin";
  return "linux";
}

export function maskIdentifier(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.includes("@")) {
    const at = trimmed.indexOf("@");
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at);
    if (local.length <= 2) return `${local[0] ?? "*"}***${domain}`;
    return `${local.slice(0, 2)}***${local.slice(-1)}${domain}`;
  }
  if (trimmed.length <= 4) return `${trimmed[0] ?? "*"}***`;
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

export function authFileRelPath(platform = process.platform): string[] {
  const p = normalizePlatform(platform);
  if (p === "win32") {
    return [
      "AppData",
      "Local",
      "CodeBuddyExtension",
      "Data",
      "Public",
      "auth",
      AUTH_FILE_NAME,
    ];
  }
  if (p === "darwin") {
    return [
      "Library",
      "Application Support",
      "CodeBuddyExtension",
      "Data",
      "Public",
      "auth",
      AUTH_FILE_NAME,
    ];
  }
  return [
    ".local",
    "share",
    "CodeBuddyExtension",
    "Data",
    "Public",
    "auth",
    AUTH_FILE_NAME,
  ];
}

export function authFileUnderHome(
  homeDir: string,
  platform = process.platform,
): string {
  return path.join(homeDir, ...authFileRelPath(platform));
}

export function inferEnvironmentFromDomain(
  domain: string | null,
): CodeBuddyEnvironment {
  if (!domain) return "";
  const d = domain.toLowerCase();
  if (
    d.includes("codebuddy.cn") ||
    d.includes("workbuddy.cn") ||
    d.includes("copilot.tencent.com") ||
    d.includes("cloud.tencent.com")
  ) {
    return "internal";
  }
  if (d.includes("ioa") || d.includes("woa.com")) {
    return "ioa";
  }
  return "";
}

function sha256Prefix(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function decodeJwtPayload(
  jwt: string,
): Record<string, unknown> | null {
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseAuthMetadata(
  filePath: string,
): CodeBuddyAuthMetadata | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const acct =
      parsed.account && typeof parsed.account === "object"
        ? (parsed.account as Record<string, unknown>)
        : {};
    const auth =
      parsed.auth && typeof parsed.auth === "object"
        ? (parsed.auth as Record<string, unknown>)
        : {};

    const str = (v: unknown): string | null =>
      typeof v === "string" && v.trim() ? v.trim() : null;
    const num = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;

    const accessToken = str(auth.accessToken);
    const claims = accessToken ? decodeJwtPayload(accessToken) : null;
    let jwtHost: string | null = null;
    if (claims && typeof claims.iss === "string") {
      try {
        jwtHost = new URL(claims.iss).host;
      } catch {
        jwtHost = null;
      }
    }

    const uid =
      str(acct.uid) ?? str(acct.uniqueUserId) ?? (claims ? str(claims.sub) : null);
    const uin = str(acct.uin);
    const nickname =
      str(acct.nickname) ??
      (claims
        ? str(claims.name) ?? str(claims.nickname) ?? str(claims.preferred_username)
        : null);
    const type = str(acct.type);
    const accountType = str(acct.accountType);
    const idp = str(acct.idp);
    const domain = str(auth.domain) ?? jwtHost;

    const rawPhone = str(acct.phoneNumber);
    const jwtPhone = claims
      ? [
          claims.phone_number,
          claims.phoneNumber,
          claims.mobile,
          claims.preferred_username,
        ]
          .map((v) => (typeof v === "string" ? v.trim() : ""))
          .find((v) => /^\+?\d{7,15}$/.test(v)) ?? null
      : null;
    const phoneDisplay =
      rawPhone && rawPhone.includes("*")
        ? jwtPhone
          ? maskIdentifier(jwtPhone)
          : rawPhone
        : rawPhone
          ? maskIdentifier(rawPhone)
          : jwtPhone
            ? maskIdentifier(jwtPhone)
            : null;

    const expiresAt =
      num(auth.expiresAt) ??
      (claims && typeof claims.exp === "number" && Number.isFinite(claims.exp)
        ? claims.exp * 1000
        : null);

    if (!accessToken && !uid) return null;

    const fingerprintSource = uid
      ? `uid:${domain ?? ""}:${uid}`
      : `tok:${accessToken ?? ""}`;

    return {
      uid,
      uin,
      nickname,
      type,
      accountType,
      idp,
      domain,
      phoneMasked: phoneDisplay,
      expiresAt,
      refreshExpiresAt: num(auth.refreshExpiresAt),
      fingerprint: sha256Prefix(fingerprintSource),
    };
  } catch {
    return null;
  }
}

function writePrivateJson(targetPath: string, payload: unknown): void {
  const isWin = process.platform === "win32";
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  try {
    const fd = openSync(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      isWin ? 0o666 : 0o600,
    );
    try {
      if (!isWin) chmodSync(tempPath, 0o600);
      let offset = 0;
      while (offset < bytes.byteLength) {
        offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
      }
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function copyPrivateFile(src: string, dst: string): void {
  mkdirSync(path.dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  if (process.platform !== "win32") {
    try {
      chmodSync(dst, 0o600);
    } catch {
      // ignore chmod failures on filesystems that don't support it
    }
  }
}

function formatOAuthLabel(meta: CodeBuddyAuthMetadata, index: number): string {
  if (meta.nickname) return meta.nickname;
  if (meta.phoneMasked) return meta.phoneMasked;
  if (meta.uid) return maskIdentifier(meta.uid);
  return `CodeBuddy ${index}`;
}

function formatOAuthDisplayAccount(meta: CodeBuddyAuthMetadata): string | null {
  if (meta.phoneMasked) return meta.phoneMasked;
  if (meta.uid) return maskIdentifier(meta.uid);
  return null;
}

function isZhLocale(locale?: string): boolean {
  return (locale ?? "").toLowerCase().startsWith("zh");
}

export function formatEditionLabel(
  environment: CodeBuddyEnvironment,
  domain: string | null,
  locale?: string,
): string | null {
  const zh = isZhLocale(locale);
  const env = environment || inferEnvironmentFromDomain(domain);
  if (env === "internal") return zh ? "国内版" : "China";
  if (env === "ioa") return "iOA";
  if (env === "cloudhosted") return zh ? "专有云" : "Dedicated";
  if (env === "selfhosted") return zh ? "私有化" : "Self-hosted";
  if (domain) {
    const d = domain.toLowerCase();
    if (
      d.includes("codebuddy.ai") ||
      d.includes("workbuddy.ai") ||
      d.includes("workbuddy.cc")
    ) {
      return zh ? "国际版" : "International";
    }
    return domain;
  }
  return null;
}

function formatOAuthPlan(
  meta: CodeBuddyAuthMetadata,
  locale?: string,
  environment?: CodeBuddyEnvironment,
): string | null {
  const parts: string[] = [];
  const edition = formatEditionLabel(environment ?? "", meta.domain, locale);
  if (edition) parts.push(edition);
  if (meta.idp) parts.push(meta.idp);
  else if (meta.accountType) parts.push(meta.accountType);
  return parts.length > 0 ? parts.join(" · ") : "OAuth";
}

export function localDateStamp(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatCheckinBadgeSuffix(
  slot: AccountSlot,
  locale?: string,
): string | null {
  if (slot.kind !== "oauth") return null;
  if (slot.checkinActive !== true) return null;
  const zh = isZhLocale(locale);
  const today = localDateStamp();
  if (slot.checkinDate === today && slot.checkinTodayDone === true) {
    return zh ? "已签" : "Checked in";
  }
  return zh ? "待签" : "Check-in";
}

function formatTravelBadgeSuffix(
  slot: AccountSlot,
  locale?: string,
): string | null {
  if (slot.kind !== "oauth") return null;
  if (slot.travelAvailable === false || slot.travelHasBuddy === false) {
    return null;
  }
  const zh = isZhLocale(locale);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    slot.travelState === "arrived" ||
    (slot.travelState === "traveling" &&
      typeof slot.travelArriveAt === "number" &&
      slot.travelArriveAt > 0 &&
      nowSec >= slot.travelArriveAt)
  ) {
    return zh ? "待领猫奖" : "Travel claim";
  }
  return null;
}

export function normalizeCustomProviderUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid custom provider URL: "${trimmed}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Custom provider URL must start with http:// or https://.");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath.endsWith("/chat/completions")) {
    parsed.pathname = cleanPath;
  } else if (!cleanPath || cleanPath === "") {
    parsed.pathname = "/v1/chat/completions";
  } else if (/\/v\d+$/.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/chat/completions`;
  } else {
    parsed.pathname = cleanPath;
  }
  return parsed.toString();
}

export function parseCustomModelList(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw.map((v) => (typeof v === "string" ? v : ""))
    : typeof raw === "string"
      ? raw.split(/[,;\r\n]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function hostFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

export function realUserHomeDir(host?: Partial<HostLike>): string {
  const platform = normalizePlatform(host?.platform);
  if (platform === "win32") {
    return (
      host?.env?.USERPROFILE?.trim() ||
      host?.env?.HOME?.trim() ||
      process.env.USERPROFILE?.trim() ||
      homedir()
    );
  }
  return host?.env?.HOME?.trim() || process.env.HOME?.trim() || homedir();
}

export function realUserModelsPath(host?: Partial<HostLike>): string {
  return path.join(realUserHomeDir(host), ".codebuddy", "models.json");
}

function readModelsFileRaw(filePath: string): {
  exists: boolean;
  root: Record<string, unknown>;
  models: CustomModelEntry[];
} {
  if (!existsSync(filePath)) {
    return { exists: false, root: {}, models: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, root: {}, models: [] };
    }
    const root = parsed as Record<string, unknown>;
    const models = Array.isArray(root.models)
      ? root.models.filter(
          (m): m is CustomModelEntry =>
            Boolean(m) &&
            typeof m === "object" &&
            !Array.isArray(m) &&
            typeof (m as Record<string, unknown>).id === "string" &&
            Boolean(((m as Record<string, unknown>).id as string).trim()),
        )
      : [];
    return { exists: true, root, models };
  } catch {
    return { exists: true, root: {}, models: [] };
  }
}

function writeModelsFileWithoutFilter(
  filePath: string,
  root: Record<string, unknown>,
  models: CustomModelEntry[],
): void {
  const next: Record<string, unknown> = { ...root, models };
  // Never keep `availableModels` because CodeBuddy CLI uses it as an allowlist
  // that hides all built-in official models when custom models are present.
  delete next.availableModels;
  writePrivateJson(filePath, next);
}

export function parseTokenCount(raw: string): number | null {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!m) return null;
  const base = Number(m[1]);
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = (m[2] ?? "").toLowerCase();
  const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const value = Math.round(base * mult);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function formatTokenLabel(value: number): string {
  if (value >= 1_000_000 && value % 1_000_000 === 0) {
    return `${value / 1_000_000}M`;
  }
  if (value >= 1_000 && value % 1_000 === 0) {
    return `${value / 1_000}K`;
  }
  return String(value);
}

export function parseContextWindowSpec(raw: string): {
  maxInputTokens: number;
  supportedLengths: number[] | null;
} {
  const parts = raw
    .split(/[,;/\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(
      "Please enter at least one token size (e.g. 200K or 128K, 200K, 400K).",
    );
  }
  const values: number[] = [];
  for (const part of parts) {
    const n = parseTokenCount(part);
    if (n === null) {
      throw new Error(
        `Invalid token count "${part}". Use numbers like 128000, 200K, or 1M.`,
      );
    }
    values.push(n);
  }
  const uniqueSorted = Array.from(new Set(values)).sort((a, b) => a - b);
  return {
    maxInputTokens: uniqueSorted[uniqueSorted.length - 1],
    supportedLengths: uniqueSorted.length >= 2 ? uniqueSorted : null,
  };
}

export function normalizeReasoningEffort(raw: unknown): ReasoningEffort | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return VALID_REASONING_EFFORT_SET.has(clean)
    ? (clean as ReasoningEffort)
    : null;
}

export function parseReasoningEffortsSpec(raw: string): ReasoningEffort[] {
  const parts = raw
    .split(/[,;/\s]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const seen = new Set<ReasoningEffort>();
  for (const part of parts) {
    if (!VALID_REASONING_EFFORT_SET.has(part)) {
      throw new Error(
        `Invalid reasoning effort "${part}". Allowed values: ${VALID_REASONING_EFFORTS.join(", ")}.`,
      );
    }
    seen.add(part as ReasoningEffort);
  }
  return VALID_REASONING_EFFORTS.filter((e) => seen.has(e));
}

function applyReasoningPatch(
  entry: CustomModelEntry,
  supportedEfforts?: ReasoningEffort[] | null,
  defaultEffort?: ReasoningEffort | null,
): void {
  if (supportedEfforts === undefined && defaultEffort === undefined) return;
  const nextReasoning: Record<string, unknown> =
    entry.reasoning &&
    typeof entry.reasoning === "object" &&
    !Array.isArray(entry.reasoning)
      ? { ...entry.reasoning }
      : {};
  if (supportedEfforts !== undefined) {
    if (supportedEfforts && supportedEfforts.length > 0) {
      nextReasoning.supportedEfforts = supportedEfforts;
    } else {
      delete nextReasoning.supportedEfforts;
    }
  }
  if (defaultEffort !== undefined) {
    if (defaultEffort) {
      nextReasoning.defaultEffort = defaultEffort;
    } else {
      delete nextReasoning.defaultEffort;
    }
  }
  const effList = Array.isArray(nextReasoning.supportedEfforts)
    ? nextReasoning.supportedEfforts
    : [];
  if (
    typeof nextReasoning.defaultEffort === "string" &&
    effList.length > 0 &&
    !effList.includes(nextReasoning.defaultEffort)
  ) {
    throw new Error(
      `Default reasoning effort "${nextReasoning.defaultEffort}" must be included in supportedEfforts (${effList.join(", ")}).`,
    );
  }
  if (Object.keys(nextReasoning).length > 0) {
    entry.reasoning = nextReasoning as CustomModelEntry["reasoning"];
  } else {
    delete entry.reasoning;
  }
}

export function listUserCustomModels(
  host?: Partial<HostLike>,
): CustomModelSummary[] {
  const { models } = readModelsFileRaw(realUserModelsPath(host));
  return models.map((m) => {
    const id = m.id.trim();
    const url = typeof m.url === "string" ? m.url.trim() : "";
    const rawKey = typeof m.apiKey === "string" ? m.apiKey.trim() : "";
    const maxInputTokens =
      typeof m.maxInputTokens === "number" &&
      Number.isFinite(m.maxInputTokens) &&
      m.maxInputTokens > 0
        ? Math.round(m.maxInputTokens)
        : null;
    const maxOutputTokens =
      typeof m.maxOutputTokens === "number" &&
      Number.isFinite(m.maxOutputTokens) &&
      m.maxOutputTokens > 0
        ? Math.round(m.maxOutputTokens)
        : null;
    const rawLengths = Array.isArray(m.contextWindow?.supportedLengths)
      ? m.contextWindow.supportedLengths
      : [];
    const contextLengths = Array.from(
      new Set(
        rawLengths.filter(
          (n): n is number =>
            typeof n === "number" &&
            Number.isSafeInteger(n) &&
            n > 0 &&
            (maxInputTokens === null || n <= maxInputTokens),
        ),
      ),
    ).sort((a, b) => a - b);
    const rawEfforts = Array.isArray(m.reasoning?.supportedEfforts)
      ? m.reasoning.supportedEfforts
      : [];
    const effortSet = new Set<ReasoningEffort>();
    for (const rawEff of rawEfforts) {
      const normalized = normalizeReasoningEffort(rawEff);
      if (normalized) effortSet.add(normalized);
    }
    const supportedEfforts = VALID_REASONING_EFFORTS.filter((e) =>
      effortSet.has(e),
    );
    const defaultEffort = normalizeReasoningEffort(m.reasoning?.defaultEffort);
    return {
      id,
      name:
        typeof m.name === "string" && m.name.trim() ? m.name.trim() : id,
      vendor:
        typeof m.vendor === "string" && m.vendor.trim()
          ? m.vendor.trim()
          : url
            ? hostFromUrl(url)
            : "custom",
      url,
      host: url ? hostFromUrl(url) : "",
      apiKeyMasked: rawKey ? maskIdentifier(rawKey) : null,
      maxInputTokens,
      maxOutputTokens,
      contextLengths,
      supportedEfforts,
      defaultEffort,
      supportsToolCall: m.supportsToolCall !== false,
      supportsImages: m.supportsImages !== false,
      supportsReasoning: m.supportsReasoning !== false,
    };
  });
}

export function updateCustomModelInUserFile(
  host: HostLike,
  modelId: string,
  patch: {
    name?: string;
    vendor?: string;
    url?: string;
    apiKey?: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    supportedLengths?: number[] | null;
    supportedEfforts?: ReasoningEffort[] | null;
    defaultEffort?: ReasoningEffort | null;
    supportsToolCall?: boolean;
    supportsImages?: boolean;
    supportsReasoning?: boolean;
  },
): { path: string; updated: CustomModelEntry | null } {
  const target = modelId.trim();
  const filePath = realUserModelsPath(host);
  const { exists, root, models } = readModelsFileRaw(filePath);
  if (!exists) {
    return { path: filePath, updated: null };
  }
  const idx = models.findIndex((m) => m.id.trim() === target);
  if (idx < 0) {
    return { path: filePath, updated: null };
  }
  const current = { ...models[idx] };
  if (typeof patch.name === "string" && patch.name.trim()) {
    current.name = patch.name.trim();
  }
  if (typeof patch.vendor === "string" && patch.vendor.trim()) {
    current.vendor = patch.vendor.trim();
  }
  if (typeof patch.url === "string" && patch.url.trim()) {
    current.url = normalizeCustomProviderUrl(patch.url);
  }
  if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
    current.apiKey = patch.apiKey.trim();
  }
  if (
    typeof patch.maxInputTokens === "number" &&
    Number.isSafeInteger(patch.maxInputTokens) &&
    patch.maxInputTokens > 0
  ) {
    current.maxInputTokens = patch.maxInputTokens;
  }
  if (
    typeof patch.maxOutputTokens === "number" &&
    Number.isSafeInteger(patch.maxOutputTokens) &&
    patch.maxOutputTokens > 0
  ) {
    current.maxOutputTokens = patch.maxOutputTokens;
  }
  if (patch.supportedLengths !== undefined) {
    if (patch.supportedLengths && patch.supportedLengths.length >= 2) {
      const sorted = Array.from(new Set(patch.supportedLengths))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
        .sort((a, b) => a - b);
      if (sorted.length >= 2) {
        current.contextWindow = {
          ...(current.contextWindow && typeof current.contextWindow === "object"
            ? current.contextWindow
            : {}),
          supportedLengths: sorted,
        };
        const maxLen = sorted[sorted.length - 1];
        if (!current.maxInputTokens || current.maxInputTokens < maxLen) {
          current.maxInputTokens = maxLen;
        }
      } else {
        delete current.contextWindow;
      }
    } else {
      delete current.contextWindow;
    }
  }
  if (typeof patch.supportsToolCall === "boolean") {
    current.supportsToolCall = patch.supportsToolCall;
  }
  if (typeof patch.supportsImages === "boolean") {
    current.supportsImages = patch.supportsImages;
  }
  if (typeof patch.supportsReasoning === "boolean") {
    current.supportsReasoning = patch.supportsReasoning;
  }
  applyReasoningPatch(current, patch.supportedEfforts, patch.defaultEffort);
  const nextModels = [...models];
  nextModels[idx] = current;
  writeModelsFileWithoutFilter(filePath, root, nextModels);
  accountStoreFor(host).syncSharedModelsToOAuthSlots(host);
  return { path: filePath, updated: current };
}

export function upsertCustomModelsInUserFile(
  host: HostLike,
  params: {
    url: string;
    apiKey: string;
    models: string | string[];
    vendor?: string | null;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    supportedLengths?: number[] | null;
    supportedEfforts?: ReasoningEffort[] | null;
    defaultEffort?: ReasoningEffort | null;
    supportsToolCall?: boolean;
    supportsImages?: boolean;
    supportsReasoning?: boolean;
  },
): { path: string; added: string[]; updated: string[] } {
  const url = normalizeCustomProviderUrl(params.url);
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new Error("Please provide an API key for the custom provider.");
  }
  const modelIds = parseCustomModelList(params.models);
  if (modelIds.length === 0) {
    throw new Error("Please provide at least one model ID.");
  }
  const vendor = params.vendor?.trim() || hostFromUrl(url);
  const sortedLengths = Array.isArray(params.supportedLengths)
    ? Array.from(new Set(params.supportedLengths))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
        .sort((a, b) => a - b)
    : [];
  const rawMaxInput =
    typeof params.maxInputTokens === "number" && params.maxInputTokens > 0
      ? Math.round(params.maxInputTokens)
      : undefined;
  const maxInputTokens =
    sortedLengths.length >= 2
      ? Math.max(rawMaxInput ?? 0, sortedLengths[sortedLengths.length - 1])
      : rawMaxInput;
  const maxOutputTokens =
    typeof params.maxOutputTokens === "number" && params.maxOutputTokens > 0
      ? Math.round(params.maxOutputTokens)
      : undefined;
  const supportsToolCall = params.supportsToolCall !== false;
  const supportsImages = params.supportsImages !== false;
  const supportsReasoning = params.supportsReasoning !== false;

  const filePath = realUserModelsPath(host);
  const { root, models } = readModelsFileRaw(filePath);
  const nextModels = [...models];
  const added: string[] = [];
  const updated: string[] = [];

  for (const id of modelIds) {
    const entry: CustomModelEntry = {
      id,
      name: id,
      vendor,
      url,
      apiKey,
      ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(sortedLengths.length >= 2
        ? { contextWindow: { supportedLengths: sortedLengths } }
        : {}),
      supportsToolCall,
      supportsImages,
      supportsReasoning,
    };
    const idx = nextModels.findIndex((m) => m.id.trim() === id);
    if (idx >= 0) {
      const merged: CustomModelEntry = { ...nextModels[idx], ...entry };
      if (params.supportedLengths === null) {
        delete merged.contextWindow;
      }
      applyReasoningPatch(merged, params.supportedEfforts, params.defaultEffort);
      nextModels[idx] = merged;
      updated.push(id);
    } else {
      applyReasoningPatch(entry, params.supportedEfforts, params.defaultEffort);
      nextModels.push(entry);
      added.push(id);
    }
  }

  writeModelsFileWithoutFilter(filePath, root, nextModels);
  accountStoreFor(host).syncSharedModelsToOAuthSlots(host);
  return { path: filePath, added, updated };
}

export function removeCustomModelFromUserFile(
  host: HostLike,
  modelId: string,
): { path: string; removed: boolean; remaining: number } {
  const target = modelId.trim();
  const filePath = realUserModelsPath(host);
  const { exists, root, models } = readModelsFileRaw(filePath);
  if (!exists) {
    return { path: filePath, removed: false, remaining: 0 };
  }
  const nextModels = models.filter((m) => m.id.trim() !== target);
  if (nextModels.length === models.length) {
    return { path: filePath, removed: false, remaining: models.length };
  }
  const otherKeys = Object.keys(root).filter(
    (k) => k !== "models" && k !== "availableModels",
  );
  if (nextModels.length === 0 && otherKeys.length === 0) {
    try {
      unlinkSync(filePath);
    } catch {
      writeModelsFileWithoutFilter(filePath, root, []);
    }
  } else {
    writeModelsFileWithoutFilter(filePath, root, nextModels);
  }
  accountStoreFor(host).syncSharedModelsToOAuthSlots(host);
  return { path: filePath, removed: true, remaining: nextModels.length };
}

function sanitizeCustomProvider(raw: unknown): CustomProviderConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const urlRaw = typeof rec.url === "string" ? rec.url.trim() : "";
  if (!urlRaw) return null;
  const models = parseCustomModelList(rec.models);
  if (models.length === 0) return null;
  const vendor =
    typeof rec.vendor === "string" && rec.vendor.trim()
      ? rec.vendor.trim()
      : hostFromUrl(urlRaw);
  const posInt = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0
      ? Math.round(v)
      : fallback;
  return {
    url: urlRaw,
    vendor,
    models,
    maxInputTokens: posInt(rec.maxInputTokens, 128000),
    maxOutputTokens: posInt(rec.maxOutputTokens, 8192),
    supportsToolCall: rec.supportsToolCall !== false,
    supportsImages: rec.supportsImages !== false,
    supportsReasoning: rec.supportsReasoning !== false,
  };
}

function formatSlotPlanDisplay(slot: AccountSlot, locale?: string): string | null {
  if (slot.kind === "apiKey") {
    const edition = formatEditionLabel(slot.environment, null, locale);
    return edition ? `API Key · ${edition}` : "API Key";
  }
  const edition = formatEditionLabel(slot.environment, slot.domain, locale);
  const checkinSuffix = formatCheckinBadgeSuffix(slot, locale);
  const travelSuffix = formatTravelBadgeSuffix(slot, locale);
  let base: string | null;
  if (edition) {
    const parts = (slot.plan ?? "").split(" · ").filter(Boolean);
    const suffix = parts
      .slice(1)
      .filter(
        (p) =>
          ![
            "已签",
            "待签",
            "Checked in",
            "Check-in",
            "待领猫奖",
            "Travel claim",
          ].includes(p),
      );
    base = suffix.length > 0 ? [edition, ...suffix].join(" · ") : edition;
  } else {
    base = slot.plan;
  }
  const extras = [checkinSuffix, travelSuffix].filter(Boolean);
  if (extras.length > 0) {
    return base ? `${base} · ${extras.join(" · ")}` : extras.join(" · ");
  }
  return base;
}

export class CodeBuddyAccountStore {
  readonly root: string;
  readonly platform: string;
  locale: string;
  quotaDetailsExpanded = false;
  private loaded = false;
  private stickySessions = new Map<string, string>();
  private legacyCustomSlots: LegacyCustomSlot[] = [];
  private state: AccountsFileState = {
    version: 1,
    activeAccountId: null,
    balanceStrategy: CODEBUDDY_ACCOUNTS_MANIFEST.defaultStrategy,
    roundRobinCursor: 0,
    accounts: [],
  };

  constructor(root: string, platform = process.platform, locale = "zh") {
    this.root = root;
    this.platform = normalizePlatform(platform);
    this.locale = locale;
  }

  get indexFile(): string {
    return path.join(this.root, "accounts.json");
  }

  get unauthenticatedHomeDir(): string {
    return path.join(this.root, "unauthenticated-home");
  }

  slotDir(accountId: string): string {
    if (!SAFE_ACCOUNT_ID.test(accountId)) {
      throw new Error(`Invalid CodeBuddy account id: "${accountId}"`);
    }
    return path.join(this.root, "accounts", accountId);
  }

  slotHomeDir(accountId: string): string {
    return path.join(this.slotDir(accountId), "home");
  }

  slotConfigDir(accountId: string): string {
    return path.join(this.slotHomeDir(accountId), ".codebuddy");
  }

  slotModelsFile(accountId: string): string {
    return path.join(this.slotConfigDir(accountId), "models.json");
  }

  slotCustomConfigDir(accountId: string): string {
    return path.join(this.slotDir(accountId), "config");
  }

  slotCustomModelsFile(accountId: string): string {
    return path.join(this.slotCustomConfigDir(accountId), "models.json");
  }

  syncSharedModelsToSlot(host: Partial<HostLike>, accountId: string): void {
    const slot = this.find(accountId);
    if (!slot || slot.kind !== "oauth") return;
    const srcPath = realUserModelsPath(host);
    const dstPath = this.slotModelsFile(accountId);
    const { exists, root, models } = readModelsFileRaw(srcPath);
    if (!exists || models.length === 0) {
      try {
        if (existsSync(dstPath)) unlinkSync(dstPath);
      } catch {
        // ignore cleanup errors
      }
      return;
    }
    writeModelsFileWithoutFilter(dstPath, root, models);
  }

  syncSharedModelsToOAuthSlots(host: Partial<HostLike>): void {
    this.ensureLoaded();
    for (const slot of this.state.accounts) {
      if (slot.kind === "oauth") {
        this.syncSharedModelsToSlot(host, slot.id);
      }
    }
  }

  async migrateLegacyCustomSlots(host: HostLike): Promise<number> {
    this.ensureLoaded();
    if (this.legacyCustomSlots.length === 0) return 0;
    const pending = [...this.legacyCustomSlots];
    const userModelsPath = realUserModelsPath(host);
    const { root, models } = readModelsFileRaw(userModelsPath);
    const nextModels = [...models];
    let migrated = 0;

    for (const legacy of pending) {
      let apiKey =
        legacy.hasApiKey && host.getSecret
          ? ((await host.getSecret(secretKeyForApiKey(legacy.id)))?.trim() ?? "")
          : "";
      if (!apiKey) {
        const legacyFile = this.slotCustomModelsFile(legacy.id);
        const raw = readModelsFileRaw(legacyFile);
        const hit = raw.models.find(
          (m) => typeof m.apiKey === "string" && m.apiKey.trim(),
        );
        if (hit && typeof hit.apiKey === "string") {
          apiKey = hit.apiKey.trim();
        }
      }
      const cfg = legacy.customProvider;
      for (const id of cfg.models) {
        const cleanId = id.trim();
        if (!cleanId) continue;
        if (nextModels.some((m) => m.id.trim() === cleanId)) continue;
        nextModels.push({
          id: cleanId,
          name: cleanId,
          vendor: cfg.vendor,
          url: cfg.url,
          ...(apiKey ? { apiKey } : {}),
          maxInputTokens: cfg.maxInputTokens,
          maxOutputTokens: cfg.maxOutputTokens,
          supportsToolCall: cfg.supportsToolCall,
          supportsImages: cfg.supportsImages,
          supportsReasoning: cfg.supportsReasoning,
        });
      }
      migrated++;
    }

    if (nextModels.length > 0) {
      writeModelsFileWithoutFilter(userModelsPath, root, nextModels);
    }

    for (const legacy of pending) {
      try {
        rmSync(this.slotDir(legacy.id), { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
      if (host.deleteSecret && legacy.hasApiKey) {
        await host.deleteSecret(secretKeyForApiKey(legacy.id)).catch(() => {});
      }
    }

    this.legacyCustomSlots = [];
    this.syncSharedModelsToOAuthSlots(host);
    this.persist();
    return migrated;
  }

  slotAuthFile(accountId: string): string {
    return authFileUnderHome(this.slotHomeDir(accountId), this.platform);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!existsSync(this.indexFile)) return;
      const raw = JSON.parse(
        readFileSync(this.indexFile, "utf8"),
      ) as Partial<AccountsFileState>;
      const accounts: AccountSlot[] = [];
      if (Array.isArray(raw.accounts)) {
        for (const item of raw.accounts) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Partial<AccountSlot> & {
            customProvider?: unknown;
          };
          const id = typeof rec.id === "string" ? rec.id.trim() : "";
          if (!SAFE_ACCOUNT_ID.test(id)) continue;
          if ((rec.kind as string) === "custom") {
            const legacyCfg = sanitizeCustomProvider(rec.customProvider);
            if (legacyCfg) {
              this.legacyCustomSlots.push({
                id,
                label:
                  typeof rec.label === "string" && rec.label.trim()
                    ? rec.label.trim()
                    : legacyCfg.vendor,
                hasApiKey: rec.hasApiKey === true,
                customProvider: legacyCfg,
              });
            }
            continue;
          }
          const kind: "oauth" | "apiKey" =
            rec.kind === "apiKey" ? "apiKey" : "oauth";
          const source: "browser" | "apiKey" =
            kind === "apiKey" ? "apiKey" : "browser";
          const status =
            rec.status === "ready" ||
            rec.status === "limited" ||
            rec.status === "signedOut" ||
            rec.status === "error"
              ? rec.status
              : "ready";
          accounts.push({
            id,
            kind,
            source,
            label:
              typeof rec.label === "string" && rec.label.trim()
                ? rec.label.trim()
                : id,
            email:
              typeof rec.email === "string" && rec.email.trim()
                ? rec.email.trim()
                : null,
            plan:
              typeof rec.plan === "string" && rec.plan.trim()
                ? rec.plan.trim()
                : null,
            environment: normalizeEnvironment(rec.environment),
            domain:
              typeof rec.domain === "string" && rec.domain.trim()
                ? rec.domain.trim()
                : null,
            hasApiKey: rec.hasApiKey === true,
            hasAuthToken: rec.hasAuthToken === true,
            expiresAt:
              typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)
                ? rec.expiresAt
                : null,
            fingerprint:
              typeof rec.fingerprint === "string" && rec.fingerprint.trim()
                ? rec.fingerprint.trim()
                : null,
            quotaGroups: Array.isArray(rec.quotaGroups) ? rec.quotaGroups : [],
            quotaUpdatedAt:
              typeof rec.quotaUpdatedAt === "number" &&
              Number.isFinite(rec.quotaUpdatedAt)
                ? rec.quotaUpdatedAt
                : null,
            remainingCredits:
              typeof rec.remainingCredits === "number" &&
              Number.isFinite(rec.remainingCredits)
                ? rec.remainingCredits
                : null,
            limitedUntil:
              typeof rec.limitedUntil === "number" &&
              Number.isFinite(rec.limitedUntil)
                ? rec.limitedUntil
                : null,
            checkinActive:
              typeof rec.checkinActive === "boolean"
                ? rec.checkinActive
                : null,
            checkinDate:
              typeof rec.checkinDate === "string" && rec.checkinDate.trim()
                ? rec.checkinDate.trim()
                : null,
            checkinTodayDone:
              typeof rec.checkinTodayDone === "boolean"
                ? rec.checkinTodayDone
                : null,
            travelAvailable:
              typeof rec.travelAvailable === "boolean"
                ? rec.travelAvailable
                : null,
            travelHasBuddy:
              typeof rec.travelHasBuddy === "boolean"
                ? rec.travelHasBuddy
                : null,
            travelBuddyName:
              typeof rec.travelBuddyName === "string" &&
              rec.travelBuddyName.trim()
                ? rec.travelBuddyName.trim()
                : null,
            travelState:
              rec.travelState === "idle" ||
              rec.travelState === "traveling" ||
              rec.travelState === "arrived"
                ? rec.travelState
                : null,
            travelLocationName:
              typeof rec.travelLocationName === "string" &&
              rec.travelLocationName.trim()
                ? rec.travelLocationName.trim()
                : null,
            travelArriveAt:
              typeof rec.travelArriveAt === "number" &&
              Number.isFinite(rec.travelArriveAt) &&
              rec.travelArriveAt > 0
                ? rec.travelArriveAt
                : null,
            travelRewardType:
              rec.travelRewardType === "credit" ||
              rec.travelRewardType === "energy"
                ? rec.travelRewardType
                : null,
            travelRewardAmount:
              typeof rec.travelRewardAmount === "number" &&
              Number.isFinite(rec.travelRewardAmount)
                ? rec.travelRewardAmount
                : null,
            travelDate:
              typeof rec.travelDate === "string" && rec.travelDate.trim()
                ? rec.travelDate.trim()
                : null,
            travelDailyLimitReached:
              typeof rec.travelDailyLimitReached === "boolean"
                ? rec.travelDailyLimitReached
                : null,
            enabled: rec.enabled !== false,
            error:
              typeof rec.error === "string" && rec.error.trim()
                ? rec.error.trim()
                : null,
            status,
            createdAt:
              typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
            updatedAt:
              typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
          });
        }
      }
      const rawActive =
        typeof raw.activeAccountId === "string" && raw.activeAccountId.trim()
          ? raw.activeAccountId.trim()
          : null;
      const activeAccountId =
        rawActive && accounts.some((a) => a.id === rawActive)
          ? rawActive
          : (accounts[0]?.id ?? null);
      const strategy =
        typeof raw.balanceStrategy === "string" &&
        Object.prototype.hasOwnProperty.call(
          BALANCE_STRATEGIES,
          raw.balanceStrategy.trim(),
        )
          ? raw.balanceStrategy.trim()
          : CODEBUDDY_ACCOUNTS_MANIFEST.defaultStrategy;
      this.state = {
        version: 1,
        activeAccountId,
        balanceStrategy: strategy,
        roundRobinCursor:
          typeof raw.roundRobinCursor === "number" &&
          Number.isInteger(raw.roundRobinCursor) &&
          raw.roundRobinCursor >= 0
            ? raw.roundRobinCursor
            : 0,
        accounts,
      };
    } catch {
      // start with clean state if file is unreadable
    }
  }

  private persist(): void {
    writePrivateJson(this.indexFile, this.state);
  }

  get accounts(): AccountSlot[] {
    this.ensureLoaded();
    return this.state.accounts;
  }

  get activeAccountId(): string | null {
    this.ensureLoaded();
    return this.state.activeAccountId;
  }

  get balanceStrategy(): string {
    this.ensureLoaded();
    return this.state.balanceStrategy;
  }

  find(accountId: string): AccountSlot | undefined {
    this.ensureLoaded();
    return this.state.accounts.find((a) => a.id === accountId);
  }

  private isSlotSelectable(slot: AccountSlot, nowMs: number): boolean {
    if (!slot.enabled) return false;
    if (slot.status === "signedOut") return false;
    if (
      typeof slot.limitedUntil === "number" &&
      Number.isFinite(slot.limitedUntil) &&
      slot.limitedUntil > nowMs
    ) {
      return false;
    }
    return true;
  }

  private normalizeStickyKey(sessionId?: string | null): string | null {
    const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!trimmed) return null;
    // BaoCode >= 2.0.21 appends `#<gen>` to instanceId across release/recreate.
    const normalized = trimmed.replace(/#\d+$/, "");
    return normalized || trimmed;
  }

  private rememberSticky(sessionId: string, accountId: string): void {
    const key = this.normalizeStickyKey(sessionId);
    if (!key) return;
    this.stickySessions.delete(key);
    this.stickySessions.set(key, accountId);
    if (this.stickySessions.size > 1000) {
      const oldest = this.stickySessions.keys().next().value;
      if (oldest !== undefined) this.stickySessions.delete(oldest);
    }
  }

  forgetStickyAccount(accountId: string): void {
    for (const [sid, bound] of this.stickySessions) {
      if (bound === accountId) this.stickySessions.delete(sid);
    }
  }

  resetStickySessions(): void {
    this.stickySessions.clear();
  }

  selectAccountForHost(opts?: {
    sessionId?: string;
    strategy?: string;
    exclude?: string[];
    activeAccountId?: string | null;
    nowMs?: number;
  }): { accountId: string | null; strategy: string; reason?: string } {
    this.ensureLoaded();
    const nowMs = opts?.nowMs ?? Date.now();
    const excluded = new Set(opts?.exclude ?? []);
    const strategy =
      (opts?.strategy?.trim() || this.state.balanceStrategy || "manual").trim();
    const activeId = opts?.activeAccountId ?? this.state.activeAccountId;

    const available = this.state.accounts.filter(
      (a) => !excluded.has(a.id) && this.isSlotSelectable(a, nowMs),
    );
    if (available.length === 0) {
      return { accountId: null, strategy, reason: "no_available_account" };
    }

    if (strategy === "manual") {
      const active = activeId
        ? available.find((a) => a.id === activeId)
        : undefined;
      if (active) return { accountId: active.id, strategy };
      const fallbackActive = activeId
        ? this.state.accounts.find(
            (a) =>
              a.id === activeId &&
              !excluded.has(a.id) &&
              a.enabled &&
              a.status !== "signedOut",
          )
        : undefined;
      if (fallbackActive) return { accountId: fallbackActive.id, strategy };
      return { accountId: available[0].id, strategy };
    }

    if (strategy === "fill-first") {
      const ready = available.find((a) => a.status === "ready");
      return { accountId: (ready ?? available[0]).id, strategy };
    }

    const stickyKey = this.normalizeStickyKey(opts?.sessionId);
    if (stickyKey) {
      const kept = this.stickySessions.get(stickyKey);
      if (kept) {
        const hit = available.find((a) => a.id === kept);
        if (hit) {
          return { accountId: hit.id, strategy, reason: "sticky" };
        }
      }
    }

    const readyPool = available.filter((a) => a.status === "ready");
    const pool = readyPool.length > 0 ? readyPool : available;

    let picked: AccountSlot;
    if (strategy === "most-remaining") {
      picked = [...pool].sort((a, b) => {
        const ra = a.remainingCredits ?? -1;
        const rb = b.remainingCredits ?? -1;
        return rb - ra;
      })[0];
    } else {
      // round-robin
      const idx = this.state.roundRobinCursor % pool.length;
      this.state.roundRobinCursor = (idx + 1) % pool.length;
      this.persist();
      picked = pool[idx];
    }

    if (stickyKey && picked) {
      this.rememberSticky(stickyKey, picked.id);
    }
    return { accountId: picked?.id ?? null, strategy };
  }

  selectAccount(
    explicitAccountId?: string | null,
    advance = false,
    sessionId?: string | null,
  ): AccountSlot | null {
    this.ensureLoaded();
    if (explicitAccountId && explicitAccountId.trim()) {
      const explicit = this.find(explicitAccountId.trim());
      if (explicit) return explicit;
    }
    const strategy = this.state.balanceStrategy;
    const enabled = this.state.accounts.filter((a) => a.enabled);
    if (strategy === "manual" || !advance) {
      const active = this.state.activeAccountId
        ? this.find(this.state.activeAccountId)
        : undefined;
      if (active) return active;
      return enabled[0] ?? this.state.accounts[0] ?? null;
    }
    const picked = this.selectAccountForHost({
      strategy,
      sessionId: sessionId ?? undefined,
    });
    return picked.accountId ? (this.find(picked.accountId) ?? null) : null;
  }

  private uniqueId(prefix: string, seed: string): string {
    const base = `${prefix}_${sha256Prefix(seed).slice(0, 12)}`;
    let id = base;
    let n = 2;
    while (this.state.accounts.some((a) => a.id === id)) {
      id = `${base}_${n++}`;
    }
    return id;
  }

  upsertOAuthFromStaging(
    stagingHome: string,
    opts?: {
      label?: string | null;
      makeActive?: boolean;
      environment?: CodeBuddyEnvironment;
    },
  ): AccountSlot {
    this.ensureLoaded();
    const srcAuth = authFileUnderHome(stagingHome, this.platform);
    if (!existsSync(srcAuth)) {
      throw new Error("Sign-in did not produce a credential file.");
    }
    const meta = parseAuthMetadata(srcAuth);
    if (!meta) {
      throw new Error("Signed-in credential file could not be parsed.");
    }
    const srcSettings = path.join(stagingHome, ".codebuddy", "settings.json");
    const nowMs = Date.now();
    const existing = this.state.accounts.find(
      (a) => a.kind === "oauth" && a.fingerprint === meta.fingerprint,
    );
    const environment =
      opts?.environment || inferEnvironmentFromDomain(meta.domain);

    const copyIntoSlot = (accountId: string) => {
      const dstAuth = this.slotAuthFile(accountId);
      copyPrivateFile(srcAuth, dstAuth);
      const loggedOutMarker = `${dstAuth}.logged-out`;
      try {
        if (existsSync(loggedOutMarker)) unlinkSync(loggedOutMarker);
      } catch {
        // ignore marker cleanup errors
      }
      const dstCfg = this.slotConfigDir(accountId);
      mkdirSync(dstCfg, { recursive: true });
      const dstSettings = path.join(dstCfg, "settings.json");
      if (existsSync(srcSettings) && !existsSync(dstSettings)) {
        copyPrivateFile(srcSettings, dstSettings);
      }
    };

    if (existing) {
      copyIntoSlot(existing.id);
      if (opts?.label?.trim()) existing.label = opts.label.trim();
      else if (!existing.label) {
        existing.label = formatOAuthLabel(meta, 1);
      }
      existing.source = "browser";
      existing.email = formatOAuthDisplayAccount(meta);
      existing.plan = formatOAuthPlan(meta, this.locale, environment);
      existing.domain = meta.domain;
      if (environment) existing.environment = environment;
      existing.expiresAt = meta.expiresAt;
      existing.status = "ready";
      existing.error = null;
      existing.updatedAt = nowMs;
      if (opts?.makeActive || !this.state.activeAccountId) {
        this.state.activeAccountId = existing.id;
      }
      this.persist();
      return existing;
    }

    const id = this.uniqueId("cb", meta.fingerprint);
    copyIntoSlot(id);
    const created: AccountSlot = {
      id,
      kind: "oauth",
      source: "browser",
      label:
        opts?.label?.trim() ||
        formatOAuthLabel(meta, this.state.accounts.length + 1),
      email: formatOAuthDisplayAccount(meta),
      plan: formatOAuthPlan(meta, this.locale, environment),
      environment,
      domain: meta.domain,
      hasApiKey: false,
      hasAuthToken: false,
      expiresAt: meta.expiresAt,
      fingerprint: meta.fingerprint,
      quotaGroups: [],
      quotaUpdatedAt: null,
      remainingCredits: null,
      limitedUntil: null,
      checkinActive: null,
      checkinDate: null,
      checkinTodayDone: null,
      travelAvailable: null,
      travelHasBuddy: null,
      travelBuddyName: null,
      travelState: null,
      travelLocationName: null,
      travelArriveAt: null,
      travelRewardType: null,
      travelRewardAmount: null,
      travelDate: null,
      travelDailyLimitReached: null,
      enabled: true,
      error: null,
      status: "ready",
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    this.state.accounts.push(created);
    if (opts?.makeActive || !this.state.activeAccountId) {
      this.state.activeAccountId = created.id;
    }
    this.persist();
    return created;
  }

  async upsertApiKeySlot(
    host: HostLike,
    params: {
      label?: string | null;
      environment?: CodeBuddyEnvironment;
      apiKey?: string | null;
      authToken?: string | null;
      makeActive?: boolean;
    },
  ): Promise<AccountSlot> {
    this.ensureLoaded();
    if (!host.setSecret) {
      throw new Error("Secure secret storage is not available on this host.");
    }
    const apiKey = params.apiKey?.trim() ?? "";
    const authToken = params.authToken?.trim() ?? "";
    if (!apiKey && !authToken) {
      throw new Error("Please provide an API key or auth token.");
    }
    const environment = normalizeEnvironment(params.environment);
    const fingerprint = sha256Prefix(
      `apikey:${environment}:${apiKey ? `k:${apiKey}` : ""}:${authToken ? `t:${authToken}` : ""}`,
    );
    const nowMs = Date.now();
    const existing = this.state.accounts.find(
      (a) => a.kind === "apiKey" && a.fingerprint === fingerprint,
    );
    const targetId = existing?.id ?? this.uniqueId("cbkey", fingerprint);

    if (apiKey) {
      await host.setSecret(secretKeyForApiKey(targetId), apiKey);
    } else if (existing?.hasApiKey && host.deleteSecret) {
      await host.deleteSecret(secretKeyForApiKey(targetId));
    }
    if (authToken) {
      await host.setSecret(secretKeyForAuthToken(targetId), authToken);
    } else if (existing?.hasAuthToken && host.deleteSecret) {
      await host.deleteSecret(secretKeyForAuthToken(targetId));
    }

    const edition = formatEditionLabel(environment, null, this.locale);
    const plan = edition ? `API Key · ${edition}` : "API Key";
    const maskedHint = apiKey
      ? maskIdentifier(apiKey)
      : maskIdentifier(authToken);

    if (existing) {
      if (params.label?.trim()) existing.label = params.label.trim();
      existing.environment = environment;
      existing.plan = plan;
      existing.email = maskedHint;
      existing.hasApiKey = Boolean(apiKey);
      existing.hasAuthToken = Boolean(authToken);
      existing.status = "ready";
      existing.error = null;
      existing.updatedAt = nowMs;
      if (params.makeActive || !this.state.activeAccountId) {
        this.state.activeAccountId = existing.id;
      }
      this.persist();
      return existing;
    }

    const created: AccountSlot = {
      id: targetId,
      kind: "apiKey",
      source: "apiKey",
      label:
        params.label?.trim() ||
        (environment
          ? `API Key (${environment})`
          : `API Key ${this.state.accounts.filter((a) => a.kind === "apiKey").length + 1}`),
      email: maskedHint,
      plan,
      environment,
      domain: null,
      hasApiKey: Boolean(apiKey),
      hasAuthToken: Boolean(authToken),
      expiresAt: null,
      fingerprint,
      quotaGroups: [],
      quotaUpdatedAt: null,
      remainingCredits: null,
      limitedUntil: null,
      checkinActive: null,
      checkinDate: null,
      checkinTodayDone: null,
      travelAvailable: null,
      travelHasBuddy: null,
      travelBuddyName: null,
      travelState: null,
      travelLocationName: null,
      travelArriveAt: null,
      travelRewardType: null,
      travelRewardAmount: null,
      travelDate: null,
      travelDailyLimitReached: null,
      enabled: true,
      error: null,
      status: "ready",
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    this.state.accounts.push(created);
    if (params.makeActive || !this.state.activeAccountId) {
      this.state.activeAccountId = created.id;
    }
    this.persist();
    return created;
  }

  activate(accountId: string): AccountSlot {
    this.ensureLoaded();
    const target = this.find(accountId);
    if (!target) {
      throw new Error(`Unknown CodeBuddy account: "${accountId}"`);
    }
    this.state.activeAccountId = target.id;
    this.resetStickySessions();
    this.persist();
    return target;
  }

  async remove(
    host: HostLike,
    accountId: string,
  ): Promise<{ removed: AccountSlot; nextActive: AccountSlot | null }> {
    this.ensureLoaded();
    const idx = this.state.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) {
      throw new Error(`Unknown CodeBuddy account: "${accountId}"`);
    }
    const [removed] = this.state.accounts.splice(idx, 1);
    if (removed.kind === "oauth") {
      try {
        rmSync(this.slotDir(accountId), { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    } else if (host.deleteSecret) {
      if (removed.hasApiKey) {
        await host.deleteSecret(secretKeyForApiKey(accountId)).catch(() => {});
      }
      if (removed.hasAuthToken) {
        await host
          .deleteSecret(secretKeyForAuthToken(accountId))
          .catch(() => {});
      }
    }
    if (this.state.activeAccountId === accountId) {
      this.state.activeAccountId =
        this.state.accounts.find((a) => a.enabled)?.id ??
        this.state.accounts[0]?.id ??
        null;
    }
    const nextActive = this.state.activeAccountId
      ? (this.find(this.state.activeAccountId) ?? null)
      : null;
    this.forgetStickyAccount(accountId);
    this.persist();
    return { removed, nextActive };
  }

  setEnabled(accountId: string, enabled: boolean): AccountSlot {
    this.ensureLoaded();
    const target = this.find(accountId);
    if (!target) throw new Error(`Unknown CodeBuddy account: "${accountId}"`);
    target.enabled = enabled;
    if (!enabled) this.forgetStickyAccount(accountId);
    target.updatedAt = Date.now();
    this.persist();
    return target;
  }

  rename(accountId: string, label: string): AccountSlot {
    this.ensureLoaded();
    const target = this.find(accountId);
    if (!target) throw new Error(`Unknown CodeBuddy account: "${accountId}"`);
    const trimmed = label.trim();
    if (!trimmed) throw new Error("Account label must not be empty.");
    target.label = trimmed;
    target.updatedAt = Date.now();
    this.persist();
    return target;
  }

  reorder(order: string[]): void {
    this.ensureLoaded();
    const byId = new Map(this.state.accounts.map((a) => [a.id, a]));
    const next: AccountSlot[] = [];
    for (const id of order) {
      const hit = byId.get(id);
      if (hit) {
        next.push(hit);
        byId.delete(id);
      }
    }
    for (const rest of byId.values()) next.push(rest);
    this.state.accounts = next;
    this.persist();
  }

  setBalanceStrategy(strategy: string): string {
    this.ensureLoaded();
    const trimmed = strategy.trim();
    if (!Object.prototype.hasOwnProperty.call(BALANCE_STRATEGIES, trimmed)) {
      throw new Error(`Unsupported balance strategy: "${strategy}"`);
    }
    this.state.balanceStrategy = trimmed;
    this.persist();
    return trimmed;
  }

  updateSlotStatus(
    accountId: string,
    status: AccountSlot["status"],
    error: string | null = null,
  ): void {
    this.ensureLoaded();
    const slot = this.find(accountId);
    if (!slot) return;
    slot.status = status;
    slot.error = error;
    if (slot.kind === "oauth") {
      const meta = parseAuthMetadata(this.slotAuthFile(slot.id));
      if (meta) {
        slot.expiresAt = meta.expiresAt;
        slot.domain = meta.domain;
        slot.email = formatOAuthDisplayAccount(meta);
        slot.plan = formatOAuthPlan(meta, this.locale, slot.environment);
      }
    }
    slot.updatedAt = Date.now();
    this.persist();
  }

  syncOAuthHealth(): void {
    this.ensureLoaded();
    let changed = false;
    for (const slot of this.state.accounts) {
      if (slot.kind !== "oauth") continue;
      const authPath = this.slotAuthFile(slot.id);
      const loggedOutMarker = `${authPath}.logged-out`;
      if (!existsSync(authPath) || existsSync(loggedOutMarker)) {
        const nextErr = existsSync(loggedOutMarker)
          ? "Signed out"
          : "Credential file missing";
        if (slot.status !== "signedOut" || slot.error !== nextErr) {
          slot.status = "signedOut";
          slot.error = nextErr;
          slot.updatedAt = Date.now();
          changed = true;
        }
        continue;
      }
      const meta = parseAuthMetadata(authPath);
      if (meta) {
        if (slot.expiresAt !== meta.expiresAt) {
          slot.expiresAt = meta.expiresAt;
          changed = true;
        }
        const nextPlan = formatOAuthPlan(meta, this.locale, slot.environment);
        if (slot.domain !== meta.domain || slot.plan !== nextPlan) {
          slot.domain = meta.domain;
          slot.plan = nextPlan;
          changed = true;
        }
        if (slot.status === "signedOut") {
          slot.status = "ready";
          slot.error = null;
          slot.updatedAt = Date.now();
          changed = true;
        }
      }
    }
    if (changed) this.persist();
  }

  updateSlotCheckin(
    accountId: string,
    update: { active: boolean; todayCheckedIn: boolean },
  ): void {
    this.ensureLoaded();
    const slot = this.find(accountId);
    if (!slot || slot.kind !== "oauth") return;
    const today = localDateStamp();
    if (
      slot.checkinActive === update.active &&
      slot.checkinDate === today &&
      slot.checkinTodayDone === update.todayCheckedIn
    ) {
      return;
    }
    slot.checkinActive = update.active;
    slot.checkinDate = today;
    slot.checkinTodayDone = update.todayCheckedIn;
    slot.updatedAt = Date.now();
    this.persist();
  }

  updateSlotTravel(
    accountId: string,
    update: {
      available: boolean;
      hasBuddy: boolean;
      buddyName: string | null;
      state: "idle" | "traveling" | "arrived";
      locationName: string | null;
      arriveAt: number | null;
      rewardType: "credit" | "energy" | null;
      rewardAmount: number | null;
      dailyLimitReached: boolean;
    },
  ): void {
    this.ensureLoaded();
    const slot = this.find(accountId);
    if (!slot || slot.kind !== "oauth") return;
    const today = localDateStamp();
    const normArriveAt =
      typeof update.arriveAt === "number" &&
      Number.isFinite(update.arriveAt) &&
      update.arriveAt > 0
        ? Math.round(update.arriveAt)
        : null;
    if (
      slot.travelAvailable === update.available &&
      slot.travelHasBuddy === update.hasBuddy &&
      slot.travelBuddyName === update.buddyName &&
      slot.travelState === update.state &&
      slot.travelLocationName === update.locationName &&
      slot.travelArriveAt === normArriveAt &&
      slot.travelRewardType === update.rewardType &&
      slot.travelRewardAmount === update.rewardAmount &&
      slot.travelDate === today &&
      slot.travelDailyLimitReached === update.dailyLimitReached
    ) {
      return;
    }
    slot.travelAvailable = update.available;
    slot.travelHasBuddy = update.hasBuddy;
    slot.travelBuddyName = update.buddyName;
    slot.travelState = update.state;
    slot.travelLocationName = update.locationName;
    slot.travelArriveAt = normArriveAt;
    slot.travelRewardType = update.rewardType;
    slot.travelRewardAmount = update.rewardAmount;
    slot.travelDate = today;
    slot.travelDailyLimitReached = update.dailyLimitReached;
    slot.updatedAt = Date.now();
    this.persist();
  }

  updateSlotQuota(
    accountId: string,
    update: {
      quotaGroups?: AccountSlot["quotaGroups"];
      remainingCredits?: number | null;
      signedOut?: boolean;
      error?: string | null;
    },
  ): void {
    this.ensureLoaded();
    const slot = this.find(accountId);
    if (!slot) return;
    const nowMs = Date.now();
    if (update.quotaGroups) {
      slot.quotaGroups = update.quotaGroups;
      slot.quotaUpdatedAt = nowMs;
      let latestLimited: number | null = null;
      if (
        typeof update.remainingCredits === "number" &&
        update.remainingCredits <= 0
      ) {
        for (const group of update.quotaGroups) {
          for (const bucket of group.buckets) {
            if (bucket.remainingFraction > 0 || !bucket.resetTime) continue;
            const ms = Date.parse(bucket.resetTime);
            if (Number.isFinite(ms) && ms > nowMs) {
              if (latestLimited === null || ms > latestLimited) {
                latestLimited = ms;
              }
            }
          }
        }
      }
      slot.limitedUntil = latestLimited;
    }
    if (update.remainingCredits !== undefined) {
      slot.remainingCredits = update.remainingCredits;
    }
    slot.error = update.error ?? null;
    slot.status = update.signedOut
      ? "signedOut"
      : slot.limitedUntil && slot.limitedUntil > nowMs
        ? "limited"
        : slot.error
          ? "error"
          : "ready";
    slot.updatedAt = nowMs;
    this.persist();
  }

  hasAnyExtraQuotaPacks(): boolean {
    this.ensureLoaded();
    return this.state.accounts.some((slot) => slot.quotaGroups.length > 1);
  }

  toSnapshot() {
    this.ensureLoaded();
    this.syncOAuthHealth();
    const nowMs = Date.now();
    const activeId = this.state.activeAccountId;
    const accounts = this.state.accounts.map((slot) => {
      const visibleQuotaGroups =
        slot.quotaGroups.length > 0
          ? this.quotaDetailsExpanded
            ? slot.quotaGroups
            : slot.quotaGroups.slice(0, 1)
          : [];
      return {
        id: slot.id,
        label: slot.label,
        email: slot.email,
        plan: formatSlotPlanDisplay(slot, this.locale),
        enabled: slot.enabled,
        active: slot.id === activeId,
        ...(visibleQuotaGroups.length > 0
          ? { quotaGroups: visibleQuotaGroups }
          : {}),
        quotaUpdatedAt: slot.quotaUpdatedAt,
        limitedUntil: slot.limitedUntil,
        error: slot.error,
        status: slot.status,
      };
    });
    return {
      accounts,
      activeAccountId: activeId,
      balanceStrategy: this.state.balanceStrategy,
      balanceOptions: buildBalanceOptions(),
      canToggle: CODEBUDDY_ACCOUNTS_MANIFEST.canToggle,
      canActivate: CODEBUDDY_ACCOUNTS_MANIFEST.canActivate,
      canRename: CODEBUDDY_ACCOUNTS_MANIFEST.canRename,
      canReorder: CODEBUDDY_ACCOUNTS_MANIFEST.canReorder,
      supportsConcurrent: CODEBUDDY_ACCOUNTS_MANIFEST.supportsConcurrent,
      updatedAt: nowMs,
    };
  }
}

const stores = new Map<string, CodeBuddyAccountStore>();

export function accountStoreFor(host: HostLike): CodeBuddyAccountStore {
  const root =
    host.pluginDataDir ||
    path.join(host.dataDir || tmpdir(), "kernels", "data", "codebuddy-code");
  let store = stores.get(root);
  if (!store) {
    store = new CodeBuddyAccountStore(
      root,
      host.platform || process.platform,
      host.locale || "zh",
    );
    stores.set(root, store);
  } else if (host.locale) {
    store.locale = host.locale;
  }
  return store;
}

export interface ResolvedLaunchEnv {
  slot: AccountSlot | null;
  envPatch: Record<string, string>;
  unsetKeys: string[];
  isolatedHome: string | null;
}

function isolatedEnvForHome(
  homeDir: string,
  platform: "win32" | "darwin" | "linux",
  environment?: CodeBuddyEnvironment,
): Record<string, string> {
  const configDir = path.join(homeDir, ".codebuddy");
  mkdirSync(configDir, { recursive: true });
  const envPatch: Record<string, string> = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEBUDDY_CONFIG_DIR: configDir,
  };
  if (platform === "linux") {
    envPatch.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
  }
  if (environment) {
    envPatch.CODEBUDDY_INTERNET_ENVIRONMENT = environment;
  }
  return envPatch;
}

export async function resolveEnvForAccount(
  host: HostLike,
  explicitAccountId?: string | null,
  advanceBalance = false,
  sessionId?: string | null,
): Promise<ResolvedLaunchEnv> {
  const store = accountStoreFor(host);
  await store.migrateLegacyCustomSlots(host);
  const slot = store.selectAccount(explicitAccountId, advanceBalance, sessionId);
  const platform = normalizePlatform(host.platform);

  if (slot) {
    if (slot.kind === "oauth") {
      const slotHome = store.slotHomeDir(slot.id);
      const envPatch = isolatedEnvForHome(slotHome, platform, slot.environment);
      store.syncSharedModelsToSlot(host, slot.id);
      return {
        slot,
        envPatch,
        unsetKeys: [
          "CODEBUDDY_API_KEY",
          "CODEBUDDY_AUTH_TOKEN",
          "CODEBUDDY_DISABLE_BUILTIN_MODELS",
          "CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE",
        ],
        isolatedHome: slotHome,
      };
    }

    // API Key / Auth Token slot: keep real HOME/USERPROFILE untouched so
    // codebuddy reads ~/.codebuddy/models.json directly.
    const envPatch: Record<string, string> = {};
    const unsetKeys: string[] = [
      "CODEBUDDY_DISABLE_BUILTIN_MODELS",
      "CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE",
    ];
    const apiKey =
      slot.hasApiKey && host.getSecret
        ? ((await host.getSecret(secretKeyForApiKey(slot.id)))?.trim() ?? "")
        : "";
    const authToken =
      slot.hasAuthToken && host.getSecret
        ? ((await host.getSecret(secretKeyForAuthToken(slot.id)))?.trim() ?? "")
        : "";

    if (apiKey) envPatch.CODEBUDDY_API_KEY = apiKey;
    else unsetKeys.push("CODEBUDDY_API_KEY");

    if (authToken) envPatch.CODEBUDDY_AUTH_TOKEN = authToken;
    else unsetKeys.push("CODEBUDDY_AUTH_TOKEN");

    if (slot.environment) {
      envPatch.CODEBUDDY_INTERNET_ENVIRONMENT = slot.environment;
    }

    return {
      slot,
      envPatch,
      unsetKeys,
      isolatedHome: null,
    };
  }

  // No managed slots exist: use fallback API key from configSchema if set;
  // otherwise isolate to an empty home so local CLI credentials are NEVER reused.
  const fallbackKey = host.secrets.apiKey?.trim();
  const fallbackToken = host.secrets.authToken?.trim();
  const environment = normalizeEnvironment(host.config.environment);

  if (fallbackKey || fallbackToken) {
    const envPatch: Record<string, string> = {};
    if (fallbackKey) envPatch.CODEBUDDY_API_KEY = fallbackKey;
    if (fallbackToken) envPatch.CODEBUDDY_AUTH_TOKEN = fallbackToken;
    if (environment) envPatch.CODEBUDDY_INTERNET_ENVIRONMENT = environment;
    return {
      slot: null,
      envPatch,
      unsetKeys: [],
      isolatedHome: null,
    };
  }

  const emptyHome = store.unauthenticatedHomeDir;
  return {
    slot: null,
    envPatch: isolatedEnvForHome(emptyHome, platform, environment),
    unsetKeys: ["CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"],
    isolatedHome: emptyHome,
  };
}
