import { existsSync, readFileSync } from "node:fs";
import {
  decodeJwtPayload,
  type CodeBuddyEnvironment,
} from "./accounts.ts";

const USER_AGENT = "CLI/2.192.0 CodeBuddy/2.192.0";
const CN_DEFAULT_HOST = "www.codebuddy.cn";
const INTL_DEFAULT_HOST = "www.codebuddy.ai";
const REFILL_GAP_MS = 2 * 24 * 3600e3;
const QUOTA_TIMEOUT_MS = 12000;

export interface QuotaBucket {
  id: string;
  window: string;
  name: string;
  remainingFraction: number;
  resetTime: string | null;
}

export interface QuotaGroup {
  name: string;
  description: string | null;
  buckets: QuotaBucket[];
}

export interface CreditPack {
  name: string;
  total: number;
  used: number;
  remaining: number;
  expiresAt: string | null;
  recurring: boolean;
}

export interface QuotaSummary {
  total: number;
  used: number;
  remaining: number;
  parts: CreditPack[];
  groups: QuotaGroup[];
  apiHost: string;
}

export interface QuotaFetchResult {
  ok: boolean;
  signedOut: boolean;
  summary: QuotaSummary | null;
  error: string | null;
}

function num(precise: unknown, plain: unknown): number {
  const n = Number(precise ?? plain);
  return Number.isFinite(n) ? n : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatNum(value: number): string {
  const r = round2(value);
  return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/\.?0+$/, "");
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function toIso(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  const d = Number.isFinite(n)
    ? new Date(n < 1e12 ? n * 1000 : n)
    : new Date(
        String(raw).replace(" ", "T") +
          (String(raw).includes("+") || String(raw).endsWith("Z")
            ? ""
            : "+08:00"),
      );
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function resolveQuotaApiHost(params: {
  authDomain?: string | null;
  jwtHost?: string | null;
  environment?: CodeBuddyEnvironment;
}): string {
  if (params.authDomain?.trim()) return params.authDomain.trim();
  if (params.jwtHost?.trim() && params.jwtHost.trim() !== "copilot.tencent.com") {
    return params.jwtHost.trim();
  }
  if (
    params.environment === "internal" ||
    params.jwtHost?.trim() === "copilot.tencent.com"
  ) {
    return CN_DEFAULT_HOST;
  }
  return INTL_DEFAULT_HOST;
}

function formatWindowToken(
  expiresAt: string | null,
  recurring: boolean,
  nowMs: number,
): string {
  if (expiresAt) {
    const ms = Date.parse(expiresAt);
    if (Number.isFinite(ms) && ms > nowMs) {
      const hours = (ms - nowMs) / 3600_000;
      if (hours < 48) return `${Math.max(1, Math.round(hours))}h`;
      const days = Math.max(1, Math.round(hours / 24));
      return `${days}d`;
    }
  }
  return recurring ? "30d" : "30d";
}

const DEFAULT_MODEL_CANDIDATES = [
  "hy4",
  "hy4std",
  "hy4.1 flash",
  "hy4.1 flash paid",
  "minimax m4",
  "qwen4 max",
  "minimax m4 highspeed",
  "deepseek v4.1 flash",
  "kimi k3.2 flash",
  "glm 5.4",
  "glm 5.3",
  "glm 5.3 flash",
  "glm 5.2",
  "space bunny",
  "minimax m3.1 flash",
  "kimi k3.1 pro",
  "kimi k3 1",
  "kimi k3",
  "kimi k2.8 preview",
  "deepseek v4 pro",
  "step 5",
  "xiaomi mimo v2.6 pro",
  "mimo v2.6 pro",
];

let cachedModelCandidates: string[] = [...DEFAULT_MODEL_CANDIDATES];

export function registerKnownModels(
  models: Array<{ id: string; label?: string }>,
): void {
  const seen = new Set<string>(DEFAULT_MODEL_CANDIDATES);
  const add = (raw?: string) => {
    if (!raw) return;
    const clean = raw
      .trim()
      .toLowerCase()
      .replaceAll("-", " ")
      .replace(/\s+/g, " ");
    if (clean) seen.add(clean);
  };
  for (const m of models) {
    add(m.id);
    add(m.label);
    if (m.label) {
      add(m.label.replace(/\s*\([^)]+\)$/, ""));
    }
  }
  cachedModelCandidates = [...seen];
}

export function getKnownModelCandidates(): string[] {
  return cachedModelCandidates;
}

export function parseUserResourceResponse(
  body: Record<string, unknown>,
  apiHost: string,
  nowMs = Date.now(),
): QuotaSummary {
  const data = (body.data ?? {}) as {
    Response?: { Data?: { Accounts?: unknown[] } };
  };
  const list = data.Response?.Data?.Accounts;
  const packs = Array.isArray(list) ? list : [];

  const parts: CreditPack[] = [];
  for (const rawItem of packs) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      continue;
    }
    const a = rawItem as Record<string, unknown>;
    const cycleEnd = toIso(a.CycleEndTime);
    const deductEnd = toIso(a.DeductionEndTime);
    const recurring = Boolean(
      cycleEnd &&
        deductEnd &&
        new Date(deductEnd).getTime() - new Date(cycleEnd).getTime() >
          REFILL_GAP_MS,
    );
    const total = recurring
      ? num(a.CycleCapacitySizePrecise, a.CycleCapacitySize)
      : num(a.CapacitySizePrecise, a.CapacitySize);
    const used = recurring
      ? num(a.CycleCapacityUsedPrecise, a.CycleCapacityUsed)
      : num(a.CapacityUsedPrecise, a.CapacityUsed);
    const remaining = recurring
      ? num(a.CycleCapacityRemainPrecise, a.CycleCapacityRemain)
      : num(a.CapacityRemainPrecise, a.CapacityRemain);
    const expiresAt = recurring ? cycleEnd : deductEnd || cycleEnd;
    if (total <= 0) continue;
    if (expiresAt && new Date(expiresAt).getTime() <= nowMs) continue;

    const name =
      (typeof a.PackageName === "string" && a.PackageName.trim()) ||
      (typeof a.SubProductName === "string" && a.SubProductName.trim()) ||
      "Credits";

    parts.push({
      name,
      total: round2(total),
      used: round2(used),
      remaining: round2(remaining),
      expiresAt,
      recurring,
    });
  }

  parts.sort(
    (a, b) =>
      Number(b.remaining > 0) - Number(a.remaining > 0) ||
      String(a.expiresAt ?? "9999").localeCompare(String(b.expiresAt ?? "9999")),
  );

  const total = round2(parts.reduce((s, p) => s + p.total, 0));
  const used = round2(parts.reduce((s, p) => s + p.used, 0));
  const remaining = round2(parts.reduce((s, p) => s + p.remaining, 0));

  const groups: QuotaGroup[] = [];
  if (parts.length > 0) {
    const earliestReset =
      parts.find((p) => p.remaining > 0 && p.expiresAt)?.expiresAt ??
      parts.find((p) => p.expiresAt)?.expiresAt ??
      null;
    const totalLabel = `${formatNum(remaining)}/${formatNum(total)}`;
    // BaoCode's chat bottom quota bar matches each group to the selected model by
    // parsing comma-separated model names after the first ":" in group.description.
    // Putting the model list ONLY on the summary group keeps the bottom bar crisp
    // (one total entry) while every package keeps its own group & tooltip on the
    // Plugins page. Avoid any ":" before "Models:".
    const modelList = getKnownModelCandidates().join(", ");
    groups.push({
      name: "Credits",
      description: `${formatNum(remaining)} / ${formatNum(total)} (${apiHost}) | Models: ${modelList}`,
      buckets: [
        {
          id: "credits:total",
          name: totalLabel,
          window: formatWindowToken(earliestReset, true, nowMs),
          remainingFraction: clampFraction(remaining / total),
          resetTime: earliestReset,
        },
      ],
    });
    if (parts.length > 1) {
      const nameCounts = new Map<string, number>();
      for (const p of parts) {
        nameCounts.set(p.name, (nameCounts.get(p.name) ?? 0) + 1);
      }
      const nameSeen = new Map<string, number>();
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        const packLabel = `${formatNum(p.remaining)}/${formatNum(p.total)}`;
        const count = nameCounts.get(p.name) ?? 1;
        const idx = (nameSeen.get(p.name) ?? 0) + 1;
        nameSeen.set(p.name, idx);
        const displayName = count > 1 ? `${p.name} #${idx}` : p.name;
        groups.push({
          name: displayName,
          description: `${formatNum(p.remaining)} / ${formatNum(p.total)} remaining · used ${formatNum(p.used)} (${apiHost})`,
          buckets: [
            {
              id: `credits:pack:${i}`,
              name: packLabel,
              window: formatWindowToken(p.expiresAt, p.recurring, nowMs),
              remainingFraction:
                p.total > 0 ? clampFraction(p.remaining / p.total) : 0,
              resetTime: p.expiresAt,
            },
          ],
        });
      }
    }
  }

  return { total, used, remaining, parts, groups, apiHost };
}

export interface SlotCredentials {
  accessToken: string;
  userId: string;
  enterpriseId: string | null;
  authDomain: string | null;
  jwtHost: string | null;
}

export function readSlotCredentials(authFilePath: string): SlotCredentials | null {
  try {
    if (!existsSync(authFilePath)) return null;
    const parsed = JSON.parse(
      readFileSync(authFilePath, "utf8"),
    ) as Record<string, unknown>;
    const acct =
      parsed.account && typeof parsed.account === "object"
        ? (parsed.account as Record<string, unknown>)
        : {};
    const auth =
      parsed.auth && typeof parsed.auth === "object"
        ? (parsed.auth as Record<string, unknown>)
        : {};
    const accessToken =
      typeof auth.accessToken === "string" ? auth.accessToken.trim() : "";
    if (!accessToken) return null;

    const claims = decodeJwtPayload(accessToken);
    let jwtHost: string | null = null;
    if (claims && typeof claims.iss === "string") {
      try {
        jwtHost = new URL(claims.iss).host;
      } catch {
        jwtHost = null;
      }
    }
    const userId =
      (typeof acct.uid === "string" && acct.uid.trim()) ||
      (typeof acct.uniqueUserId === "string" && acct.uniqueUserId.trim()) ||
      (claims && typeof claims.sub === "string" ? claims.sub.trim() : "");
    const enterpriseId =
      typeof acct.enterpriseId === "string" && acct.enterpriseId.trim()
        ? acct.enterpriseId.trim()
        : null;
    const authDomain =
      typeof auth.domain === "string" && auth.domain.trim()
        ? auth.domain.trim()
        : null;

    return { accessToken, userId, enterpriseId, authDomain, jwtHost };
  } catch {
    return null;
  }
}

/**
 * Read-only quota query using the slot's current accessToken.
 * Intentionally does NOT rotate refreshToken so it never invalidates other sessions.
 */
export async function fetchQuotaForAuthFile(
  authFilePath: string,
  environment: CodeBuddyEnvironment,
  signal?: AbortSignal,
): Promise<QuotaFetchResult> {
  const creds = readSlotCredentials(authFilePath);
  if (!creds) {
    return {
      ok: false,
      signedOut: true,
      summary: null,
      error: "Credential file missing or unreadable.",
    };
  }

  const host = resolveQuotaApiHost({
    authDomain: creds.authDomain,
    jwtHost: creds.jwtHost,
    environment,
  });

  const headers = buildBillingHeaders(creds, host);

  try {
    const { status, body } = await postBillingEndpoint(
      host,
      "/v2/billing/meter/get-user-resource",
      headers,
      signal,
    );

    if (status === 401 || status === 403) {
      return {
        ok: false,
        signedOut: true,
        summary: null,
        error: `Authentication expired (HTTP ${status}). Sign in again to refresh this slot.`,
      };
    }
    if (status !== 200 || !body || body.code !== 0) {
      const msg =
        typeof body?.msg === "string" && body.msg.trim()
          ? body.msg.trim()
          : `HTTP ${status}`;
      return {
        ok: false,
        signedOut: false,
        summary: null,
        error: `Quota query failed: ${msg}`,
      };
    }

    const summary = parseUserResourceResponse(body, host);
    return {
      ok: true,
      signedOut: false,
      summary,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      signedOut: false,
      summary: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface CheckinStatus {
  active: boolean;
  todayCheckedIn: boolean;
  dailyCredit: number | null;
  todayCredit: number | null;
  streakDays: number;
  cumulativeDays: number;
  totalCredits: number;
  themeName: string | null;
  endTime: string | null;
}

export interface CheckinStatusResult {
  ok: boolean;
  signedOut: boolean;
  status: CheckinStatus | null;
  apiHost: string | null;
  error: string | null;
}

export interface CheckinPerformResult {
  ok: boolean;
  outcome: "checked-in" | "already" | "no-activity" | "failed";
  signedOut: boolean;
  claimedAmount: number;
  status: CheckinStatus | null;
  message: string | null;
  error: string | null;
}

const ALREADY_CHECKED_RE = /已签到|签到过|重复签到|already|repeat/i;

export function buildBillingHeaders(creds: {
  accessToken: string;
  userId: string;
  enterpriseId: string | null;
}, host: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${creds.accessToken}`,
    "X-User-Id": creds.userId,
    "X-Domain": host,
    "X-Product": "SaaS",
    "User-Agent": USER_AGENT,
  };
  if (creds.enterpriseId) {
    headers["X-Enterprise-Id"] = creds.enterpriseId;
    headers["X-Tenant-Id"] = creds.enterpriseId;
  }
  return headers;
}

function parseCheckinStatus(data: Record<string, unknown>): CheckinStatus {
  const optNum = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const intOrZero = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) ? v : 0;
  return {
    active: data.active === true,
    todayCheckedIn: data.today_checked_in === true || data.checked_in === true,
    dailyCredit: optNum(data.daily_credit),
    todayCredit: optNum(data.today_credit),
    streakDays: intOrZero(data.streak_days),
    cumulativeDays: intOrZero(data.cumulative_days),
    totalCredits: intOrZero(data.total_credits),
    themeName:
      typeof data.theme_name === "string" && data.theme_name.trim()
        ? data.theme_name.trim()
        : null,
    endTime:
      typeof data.end_time === "string" && data.end_time.trim()
        ? data.end_time.trim()
        : null,
  };
}

async function postBillingEndpoint(
  host: string,
  urlPath: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> | null; text: string }> {
  const timeoutSignal = AbortSignal.timeout(QUOTA_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const res = await fetch(`https://${host}${urlPath}`, {
    method: "POST",
    headers,
    body: "{}",
    signal: combinedSignal,
  });
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

/**
 * Read-only check-in status query. Never rotates refreshToken.
 */
export async function fetchCheckinStatus(
  authFilePath: string,
  environment: CodeBuddyEnvironment,
  signal?: AbortSignal,
): Promise<CheckinStatusResult> {
  const creds = readSlotCredentials(authFilePath);
  if (!creds) {
    return {
      ok: false,
      signedOut: true,
      status: null,
      apiHost: null,
      error: "Credential file missing or unreadable.",
    };
  }
  const host = resolveQuotaApiHost({
    authDomain: creds.authDomain,
    jwtHost: creds.jwtHost,
    environment,
  });
  try {
    const { status, body } = await postBillingEndpoint(
      host,
      "/v2/billing/meter/checkin-activity-status",
      buildBillingHeaders(creds, host),
      signal,
    );
    if (status === 401 || status === 403) {
      return {
        ok: false,
        signedOut: true,
        status: null,
        apiHost: host,
        error: `Authentication expired (HTTP ${status}).`,
      };
    }
    if (status === 404) {
      return {
        ok: true,
        signedOut: false,
        status: {
          active: false,
          todayCheckedIn: false,
          dailyCredit: null,
          todayCredit: null,
          streakDays: 0,
          cumulativeDays: 0,
          totalCredits: 0,
          themeName: null,
          endTime: null,
        },
        apiHost: host,
        error: null,
      };
    }
    if (status !== 200 || !body || body.code !== 0) {
      const msg =
        typeof body?.msg === "string" && body.msg.trim()
          ? body.msg.trim()
          : `HTTP ${status}`;
      return {
        ok: false,
        signedOut: false,
        status: null,
        apiHost: host,
        error: `Check-in status query failed: ${msg}`,
      };
    }
    const rawData =
      body.data && typeof body.data === "object" && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : {};
    return {
      ok: true,
      signedOut: false,
      status: parseCheckinStatus(rawData),
      apiHost: host,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      signedOut: false,
      status: null,
      apiHost: host,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Idempotent daily check-in: always checks status first and only calls
 * daily-checkin when the activity is active and today is not yet checked in.
 * Never rotates refreshToken.
 */
export async function performDailyCheckin(
  authFilePath: string,
  environment: CodeBuddyEnvironment,
  signal?: AbortSignal,
): Promise<CheckinPerformResult> {
  const creds = readSlotCredentials(authFilePath);
  if (!creds) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: true,
      claimedAmount: 0,
      status: null,
      message: null,
      error: "Credential file missing or unreadable.",
    };
  }
  const st = await fetchCheckinStatus(authFilePath, environment, signal);
  if (!st.ok || !st.status || !st.apiHost) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: st.signedOut,
      claimedAmount: 0,
      status: null,
      message: null,
      error: st.error || "Check-in status unavailable.",
    };
  }
  if (!st.status.active) {
    return {
      ok: true,
      outcome: "no-activity",
      signedOut: false,
      claimedAmount: 0,
      status: st.status,
      message: "Daily check-in activity is currently inactive.",
      error: null,
    };
  }
  if (st.status.todayCheckedIn) {
    return {
      ok: true,
      outcome: "already",
      signedOut: false,
      claimedAmount: 0,
      status: st.status,
      message: "Already checked in today.",
      error: null,
    };
  }

  try {
    const r = await postBillingEndpoint(
      st.apiHost,
      "/v2/billing/meter/daily-checkin",
      buildBillingHeaders(creds, st.apiHost),
      signal,
    );
    const code = r.body?.code ?? r.body?.error_code;
    const msg = String(r.body?.msg ?? r.body?.message ?? "");
    if (r.status === 401 || r.status === 403) {
      return {
        ok: false,
        outcome: "failed",
        signedOut: true,
        claimedAmount: 0,
        status: st.status,
        message: null,
        error: `Authentication expired (HTTP ${r.status}).`,
      };
    }
    if (r.status >= 200 && r.status < 300 && (code === 0 || code === undefined)) {
      const d =
        r.body?.data && typeof r.body.data === "object"
          ? (r.body.data as Record<string, unknown>)
          : {};
      const amount =
        Number(
          d.credit ??
            d.today_credit ??
            d.daily_credit ??
            st.status.todayCredit ??
            st.status.dailyCredit ??
            0,
        ) || 0;
      const updatedStatus: CheckinStatus = {
        ...st.status,
        todayCheckedIn: true,
        streakDays: st.status.streakDays + 1,
        cumulativeDays: st.status.cumulativeDays + 1,
        totalCredits: st.status.totalCredits + amount,
      };
      return {
        ok: true,
        outcome: "checked-in",
        signedOut: false,
        claimedAmount: amount,
        status: updatedStatus,
        message: `Checked in (+${formatNum(amount)} Credits).`,
        error: null,
      };
    }
    if (
      (r.status === 400 || (r.status === 200 && code !== 0)) &&
      (String(code) === "10001" || ALREADY_CHECKED_RE.test(msg))
    ) {
      return {
        ok: true,
        outcome: "already",
        signedOut: false,
        claimedAmount: 0,
        status: { ...st.status, todayCheckedIn: true },
        message: "Already checked in today.",
        error: null,
      };
    }
    if (r.status === 404) {
      return {
        ok: true,
        outcome: "no-activity",
        signedOut: false,
        claimedAmount: 0,
        status: { ...st.status, active: false },
        message: "Daily check-in activity is unavailable.",
        error: null,
      };
    }
    return {
      ok: false,
      outcome: "failed",
      signedOut: false,
      claimedAmount: 0,
      status: st.status,
      message: null,
      error: `Check-in failed: HTTP ${r.status}${msg ? ` ${msg}` : ""}`,
    };
  } catch (err) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: false,
      claimedAmount: 0,
      status: st.status,
      message: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function formatCreditsLabel(value: number): string {
  return formatNum(value);
}
