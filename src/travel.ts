import {
  type CodeBuddyEnvironment,
} from "./accounts.ts";
import {
  buildBillingHeaders,
  formatCreditsLabel,
  readSlotCredentials,
  resolveQuotaApiHost,
} from "./quota.ts";

const TRAVEL_TIMEOUT_MS = 12000;

export type TravelStateKind = "idle" | "traveling" | "arrived";
export type TravelRewardType = "credit" | "energy";

export interface TravelLocation {
  id: number;
  code: string;
  name: string;
  description: string;
  durationHoursMin: number;
  durationHoursMax: number;
  rewardCreditMin: number;
  rewardCreditMax: number;
  rewardEnergyMin: number;
  rewardEnergyMax: number;
  expireAt: string | null;
  sort: number;
}

export interface TravelStatus {
  available: boolean;
  hasBuddy: boolean;
  buddyName: string | null;
  state: TravelStateKind;
  buddyId: number;
  recordId: number;
  locationId: number | null;
  locationCode: string | null;
  locationName: string | null;
  departAt: number;
  arriveAt: number;
  serverNow: number;
  durationHours: number;
  rewardType: TravelRewardType;
  rewardCredit: number;
  rewardEnergy: number;
  rewardAmount: number;
  dailyLimitReached: boolean;
  letterSummary: string | null;
  locations: TravelLocation[];
}

export interface TravelSnapshotResult {
  ok: boolean;
  signedOut: boolean;
  status: TravelStatus | null;
  apiHost: string | null;
  error: string | null;
}

export interface TravelDepartResult {
  ok: boolean;
  outcome:
    | "departed"
    | "already-traveling"
    | "arrived-pending-claim"
    | "daily-limit"
    | "no-buddy"
    | "unavailable"
    | "failed";
  signedOut: boolean;
  status: TravelStatus | null;
  location: TravelLocation | null;
  message: string | null;
  error: string | null;
}

export interface TravelClaimResult {
  ok: boolean;
  outcome:
    | "claimed"
    | "not-arrived"
    | "nothing-to-claim"
    | "unavailable"
    | "failed";
  signedOut: boolean;
  rewardType: TravelRewardType;
  rewardAmount: number;
  letterSummary: string | null;
  status: TravelStatus | null;
  message: string | null;
  error: string | null;
}

function finiteNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function optStr(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function extractLetterSummary(raw: unknown): string | null {
  if (typeof raw === "string") {
    const clean = raw.trim();
    return clean ? clean.slice(0, 120) : null;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const candidate =
      optStr(rec.title) ??
      optStr(rec.summary) ??
      optStr(rec.content) ??
      optStr(rec.text) ??
      optStr(rec.guide_text);
    return candidate ? candidate.slice(0, 120) : null;
  }
  return null;
}

function parseReward(data: Record<string, unknown>): {
  rewardType: TravelRewardType;
  rewardCredit: number;
  rewardEnergy: number;
  rewardAmount: number;
} {
  const rewardType: TravelRewardType =
    data.reward_type === "energy" ? "energy" : "credit";
  const rewardCredit = Math.max(
    0,
    finiteNum(data.reward_credit ?? data.credit, 0),
  );
  const rewardEnergy = Math.max(
    0,
    finiteNum(data.reward_energy ?? data.energy, 0),
  );
  const rewardAmount = rewardType === "energy" ? rewardEnergy : rewardCredit;
  return { rewardType, rewardCredit, rewardEnergy, rewardAmount };
}

function parseLocation(raw: unknown): TravelLocation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = Math.round(finiteNum(r.id, 0));
  const name = optStr(r.name);
  if (id <= 0 || !name) return null;
  return {
    id,
    code: optStr(r.code) ?? String(id),
    name,
    description: optStr(r.description) ?? "",
    durationHoursMin: Math.max(0, finiteNum(r.duration_hours_min, 1)),
    durationHoursMax: Math.max(0, finiteNum(r.duration_hours_max, 4)),
    rewardCreditMin: Math.max(0, finiteNum(r.reward_credit_min, 0)),
    rewardCreditMax: Math.max(0, finiteNum(r.reward_credit_max, 0)),
    rewardEnergyMin: Math.max(0, finiteNum(r.reward_energy_min, 0)),
    rewardEnergyMax: Math.max(0, finiteNum(r.reward_energy_max, 0)),
    expireAt: optStr(r.expire_at),
    sort: finiteNum(r.sort, 999),
  };
}

function normalizeState(
  rawState: unknown,
  arriveAt: number,
  serverNow: number,
): TravelStateKind {
  if (rawState === "arrived") return "arrived";
  if (rawState === "traveling") {
    if (arriveAt > 0 && serverNow > 0 && serverNow >= arriveAt) {
      return "arrived";
    }
    return "traveling";
  }
  return "idle";
}

export function effectiveTravelState(
  state: TravelStateKind | null | undefined,
  arriveAt: number | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): TravelStateKind {
  if (state === "arrived") return "arrived";
  if (state === "traveling") {
    if (typeof arriveAt === "number" && arriveAt > 0 && nowSec >= arriveAt) {
      return "arrived";
    }
    return "traveling";
  }
  return "idle";
}

export function pickBestTravelLocation(
  locations: TravelLocation[],
): TravelLocation | null {
  if (locations.length === 0) return null;
  const sorted = [...locations].sort(
    (a, b) =>
      b.rewardCreditMax - a.rewardCreditMax ||
      b.rewardEnergyMax - a.rewardEnergyMax ||
      a.sort - b.sort ||
      a.id - b.id,
  );
  return sorted[0] ?? null;
}

export function formatClockTime(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "-";
  const d = new Date(epochSec * 1000);
  if (Number.isNaN(d.getTime())) return "-";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatRemainingDuration(
  remainingSec: number,
  zh: boolean,
): string {
  const secs = Math.max(0, Math.floor(remainingSec));
  if (secs < 60) return zh ? "不足 1 分钟" : "<1m";
  const hours = Math.floor(secs / 3600);
  const mins = Math.ceil((secs % 3600) / 60);
  if (hours > 0 && mins > 0 && mins < 60) {
    return zh ? `${hours} 小时 ${mins} 分` : `${hours}h ${mins}m`;
  }
  if (hours > 0) {
    const adjustedHours = mins >= 60 ? hours + 1 : hours;
    return zh ? `${adjustedHours} 小时` : `${adjustedHours}h`;
  }
  return zh ? `${mins} 分钟` : `${mins}m`;
}

export function formatTravelReward(
  rewardType: TravelRewardType,
  amount: number,
  zh: boolean,
): string {
  const num = formatCreditsLabel(amount);
  if (rewardType === "energy") {
    return zh ? `+${num} 能量` : `+${num} Energy`;
  }
  return zh ? `+${num} Credits` : `+${num} Credits`;
}

export function formatLocationOptionLabel(
  loc: TravelLocation,
  zh: boolean,
): string {
  const dur =
    loc.durationHoursMin === loc.durationHoursMax
      ? `${loc.durationHoursMin}h`
      : `${loc.durationHoursMin}~${loc.durationHoursMax}h`;
  const rewardPart =
    loc.rewardCreditMax > 0
      ? loc.rewardCreditMin === loc.rewardCreditMax
        ? `${loc.rewardCreditMax} Credits`
        : `${loc.rewardCreditMin}~${loc.rewardCreditMax} Credits`
      : loc.rewardEnergyMax > 0
        ? zh
          ? `${loc.rewardEnergyMin}~${loc.rewardEnergyMax} 能量`
          : `${loc.rewardEnergyMin}~${loc.rewardEnergyMax} Energy`
        : "";
  const parts = [dur, rewardPart].filter(Boolean).join(" · ");
  return parts ? `${loc.name}（${parts}）` : loc.name;
}

async function callTravelEndpoint(
  host: string,
  method: "GET" | "POST",
  urlPath: string,
  headers: Record<string, string>,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> | null; text: string }> {
  const timeoutSignal = AbortSignal.timeout(TRAVEL_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const reqHeaders = { ...headers };
  if (method === "GET") {
    delete reqHeaders["Content-Type"];
  }
  const res = await fetch(`https://${host}${urlPath}`, {
    method,
    headers: reqHeaders,
    ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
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

function parseStatusData(
  rawData: Record<string, unknown>,
  opts: {
    available: boolean;
    hasBuddy: boolean;
    buddyName: string | null;
    locations: TravelLocation[];
  },
): TravelStatus {
  const locObj =
    rawData.location &&
    typeof rawData.location === "object" &&
    !Array.isArray(rawData.location)
      ? (rawData.location as Record<string, unknown>)
      : null;
  const departAt = Math.max(0, Math.round(finiteNum(rawData.depart_at, 0)));
  const arriveAt = Math.max(0, Math.round(finiteNum(rawData.arrive_at, 0)));
  const serverNow = Math.max(
    0,
    Math.round(finiteNum(rawData.server_now, Math.floor(Date.now() / 1000))),
  );
  const state = normalizeState(rawData.state, arriveAt, serverNow);
  const buddyId = Math.max(0, Math.round(finiteNum(rawData.buddy_id, 0)));
  const recordId = Math.max(0, Math.round(finiteNum(rawData.record_id, 0)));
  const locationIdRaw = locObj ? Math.round(finiteNum(locObj.id, 0)) : 0;
  const locationId = locationIdRaw > 0 ? locationIdRaw : null;
  const matchedLoc = locationId
    ? opts.locations.find((l) => l.id === locationId)
    : undefined;
  const locationCode = optStr(locObj?.code) ?? matchedLoc?.code ?? null;
  const locationName = optStr(locObj?.name) ?? matchedLoc?.name ?? null;
  const durationHours = Math.max(0, finiteNum(rawData.duration_hours, 0));
  const reward = parseReward(rawData);
  const dailyLimitReached = rawData.daily_limit_reached === true;
  const hasBuddy = opts.hasBuddy || buddyId > 0 || state !== "idle";

  return {
    available: opts.available,
    hasBuddy,
    buddyName: opts.buddyName,
    state,
    buddyId,
    recordId,
    locationId,
    locationCode,
    locationName,
    departAt,
    arriveAt,
    serverNow,
    durationHours,
    rewardType: reward.rewardType,
    rewardCredit: reward.rewardCredit,
    rewardEnergy: reward.rewardEnergy,
    rewardAmount: reward.rewardAmount,
    dailyLimitReached,
    letterSummary: extractLetterSummary(rawData.letter),
    locations: opts.locations,
  };
}

function unavailableTravelStatus(): TravelStatus {
  return {
    available: false,
    hasBuddy: false,
    buddyName: null,
    state: "idle",
    buddyId: 0,
    recordId: 0,
    locationId: null,
    locationCode: null,
    locationName: null,
    departAt: 0,
    arriveAt: 0,
    serverNow: Math.floor(Date.now() / 1000),
    durationHours: 0,
    rewardType: "credit",
    rewardCredit: 0,
    rewardEnergy: 0,
    rewardAmount: 0,
    dailyLimitReached: false,
    letterSummary: null,
    locations: [],
  };
}

/**
 * Read-only cat travel snapshot (status + config + buddy info).
 * Intentionally never rotates refreshToken.
 */
export async function fetchTravelSnapshot(
  authFilePath: string,
  environment: CodeBuddyEnvironment,
  signal?: AbortSignal,
): Promise<TravelSnapshotResult> {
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
  const headers = buildBillingHeaders(creds, host);

  try {
    const [statusRes, configRes, buddyRes] = await Promise.all([
      callTravelEndpoint(
        host,
        "GET",
        "/activity/growth/buddy/travel/status",
        headers,
        undefined,
        signal,
      ),
      callTravelEndpoint(
        host,
        "GET",
        "/activity/growth/buddy/travel/config",
        headers,
        undefined,
        signal,
      ).catch(() => null),
      callTravelEndpoint(
        host,
        "GET",
        "/activity/growth/buddy/info",
        headers,
        undefined,
        signal,
      ).catch(() => null),
    ]);

    if (statusRes.status === 401 || statusRes.status === 403) {
      return {
        ok: false,
        signedOut: true,
        status: null,
        apiHost: host,
        error: `Authentication expired (HTTP ${statusRes.status}).`,
      };
    }
    if (statusRes.status === 404) {
      return {
        ok: true,
        signedOut: false,
        status: unavailableTravelStatus(),
        apiHost: host,
        error: null,
      };
    }
    if (
      statusRes.status !== 200 ||
      !statusRes.body ||
      statusRes.body.code !== 0
    ) {
      const msg =
        optStr(statusRes.body?.msg) ??
        optStr(statusRes.body?.message) ??
        `HTTP ${statusRes.status}`;
      return {
        ok: false,
        signedOut: false,
        status: null,
        apiHost: host,
        error: `Travel status query failed: ${msg}`,
      };
    }

    const locations: TravelLocation[] = [];
    if (
      configRes &&
      configRes.status === 200 &&
      configRes.body?.code === 0 &&
      configRes.body.data &&
      typeof configRes.body.data === "object"
    ) {
      const rawLocs = (configRes.body.data as Record<string, unknown>)
        .locations;
      if (Array.isArray(rawLocs)) {
        for (const item of rawLocs) {
          const loc = parseLocation(item);
          if (loc) locations.push(loc);
        }
      }
    }

    let hasBuddy = true;
    let buddyName: string | null = null;
    if (
      buddyRes &&
      buddyRes.status === 200 &&
      buddyRes.body?.code === 0 &&
      buddyRes.body.data &&
      typeof buddyRes.body.data === "object"
    ) {
      const buddyObj = (buddyRes.body.data as Record<string, unknown>).buddy;
      if (buddyObj && typeof buddyObj === "object" && !Array.isArray(buddyObj)) {
        hasBuddy = true;
        buddyName = optStr((buddyObj as Record<string, unknown>).name);
      } else {
        hasBuddy = false;
      }
    }

    const rawData =
      statusRes.body.data &&
      typeof statusRes.body.data === "object" &&
      !Array.isArray(statusRes.body.data)
        ? (statusRes.body.data as Record<string, unknown>)
        : {};

    const configUnavailable =
      configRes !== null &&
      (configRes.status === 404 ||
        (configRes.status === 200 &&
          configRes.body?.code === 0 &&
          locations.length === 0));

    const parsed = parseStatusData(rawData, {
      available: !configUnavailable || rawData.state !== "idle",
      hasBuddy,
      buddyName,
      locations,
    });

    return {
      ok: true,
      signedOut: false,
      status: parsed,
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
 * Idempotent cat travel departure. Never rotates refreshToken.
 * Backfills authoritative duration_hours / reward_credit / arrive_at via status
 * when the depart response omits them.
 */
export async function departCatTravel(
  authFilePath: string,
  environment: CodeBuddyEnvironment,
  opts?: { locationId?: number | null; signal?: AbortSignal },
): Promise<TravelDepartResult> {
  const creds = readSlotCredentials(authFilePath);
  if (!creds) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: true,
      status: null,
      location: null,
      message: null,
      error: "Credential file missing or unreadable.",
    };
  }

  const snap = await fetchTravelSnapshot(authFilePath, environment, opts?.signal);
  if (!snap.ok || !snap.status || !snap.apiHost) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: snap.signedOut,
      status: null,
      location: null,
      message: null,
      error: snap.error || "Travel status unavailable.",
    };
  }

  const st = snap.status;
  if (!st.available) {
    return {
      ok: true,
      outcome: "unavailable",
      signedOut: false,
      status: st,
      location: null,
      message: "Cat travel activity is unavailable for this account.",
      error: null,
    };
  }
  if (!st.hasBuddy) {
    return {
      ok: true,
      outcome: "no-buddy",
      signedOut: false,
      status: st,
      location: null,
      message: "No active Buddy yet. Adopt a Buddy in WorkBuddy Growth Center first.",
      error: null,
    };
  }
  if (st.state === "arrived") {
    return {
      ok: true,
      outcome: "arrived-pending-claim",
      signedOut: false,
      status: st,
      location:
        st.locations.find((l) => l.id === st.locationId) ?? null,
      message: "Your Buddy has arrived and is waiting to claim its reward.",
      error: null,
    };
  }
  if (st.state === "traveling") {
    return {
      ok: true,
      outcome: "already-traveling",
      signedOut: false,
      status: st,
      location:
        st.locations.find((l) => l.id === st.locationId) ?? null,
      message: "Buddy is already traveling.",
      error: null,
    };
  }
  if (st.dailyLimitReached) {
    return {
      ok: true,
      outcome: "daily-limit",
      signedOut: false,
      status: st,
      location: null,
      message: "Daily cat travel limit already reached today.",
      error: null,
    };
  }

  const chosen =
    (opts?.locationId
      ? st.locations.find((l) => l.id === opts.locationId)
      : null) ?? pickBestTravelLocation(st.locations);

  if (!chosen) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: false,
      status: st,
      location: null,
      message: null,
      error: "No travel locations are currently available.",
    };
  }

  const headers = buildBillingHeaders(creds, snap.apiHost);
  try {
    const res = await callTravelEndpoint(
      snap.apiHost,
      "POST",
      "/activity/growth/buddy/travel/depart",
      headers,
      { location_id: chosen.id },
      opts?.signal,
    );
    const code = res.body?.code ?? res.body?.error_code;
    const msg = optStr(res.body?.msg) ?? optStr(res.body?.message) ?? "";

    if (res.status === 401) {
      return {
        ok: false,
        outcome: "failed",
        signedOut: true,
        status: st,
        location: chosen,
        message: null,
        error: `Authentication expired (HTTP ${res.status}).`,
      };
    }
    if (res.status === 429 || /daily limit|上限|累啦/i.test(msg)) {
      return {
        ok: true,
        outcome: "daily-limit",
        signedOut: false,
        status: { ...st, dailyLimitReached: true },
        location: chosen,
        message: "Daily cat travel limit already reached today.",
        error: null,
      };
    }
    if (/no active buddy/i.test(msg)) {
      return {
        ok: true,
        outcome: "no-buddy",
        signedOut: false,
        status: { ...st, hasBuddy: false },
        location: chosen,
        message: "No active Buddy yet. Adopt a Buddy in WorkBuddy Growth Center first.",
        error: null,
      };
    }
    if (/already traveling/i.test(msg)) {
      const refreshed = await fetchTravelSnapshot(
        authFilePath,
        environment,
        opts?.signal,
      );
      return {
        ok: true,
        outcome: "already-traveling",
        signedOut: false,
        status: refreshed.status ?? st,
        location: chosen,
        message: "Buddy is already traveling.",
        error: null,
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        outcome: "failed",
        signedOut: true,
        status: st,
        location: chosen,
        message: null,
        error: `Authentication expired (HTTP 403${msg ? `: ${msg}` : ""}).`,
      };
    }
    if (res.status < 200 || res.status >= 300 || (code !== 0 && code !== undefined)) {
      return {
        ok: false,
        outcome: "failed",
        signedOut: false,
        status: st,
        location: chosen,
        message: null,
        error: `Depart failed: HTTP ${res.status}${msg ? ` ${msg}` : ""}`,
      };
    }

    const rawData =
      res.body?.data &&
      typeof res.body.data === "object" &&
      !Array.isArray(res.body.data)
        ? (res.body.data as Record<string, unknown>)
        : {};
    let nextStatus = parseStatusData(rawData, {
      available: true,
      hasBuddy: true,
      buddyName: st.buddyName,
      locations: st.locations,
    });
    if (!nextStatus.locationId) {
      nextStatus = {
        ...nextStatus,
        locationId: chosen.id,
        locationCode: chosen.code,
        locationName: chosen.name,
      };
    }

    // Backfill authoritative duration_hours / reward_credit / arrive_at if depart omitted them.
    if (
      nextStatus.arriveAt <= 0 ||
      nextStatus.durationHours <= 0 ||
      nextStatus.rewardAmount <= 0
    ) {
      const refreshed = await fetchTravelSnapshot(
        authFilePath,
        environment,
        opts?.signal,
      );
      if (refreshed.ok && refreshed.status) {
        nextStatus = {
          ...refreshed.status,
          locationId: refreshed.status.locationId ?? chosen.id,
          locationCode: refreshed.status.locationCode ?? chosen.code,
          locationName: refreshed.status.locationName ?? chosen.name,
        };
      }
    }

    return {
      ok: true,
      outcome: "departed",
      signedOut: false,
      status: nextStatus,
      location: chosen,
      message: `Departed to ${chosen.name}.`,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: false,
      status: st,
      location: chosen,
      message: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Idempotent cat travel reward claim. Never rotates refreshToken.
 */
export async function claimCatTravel(
  authFilePath: string,
  environment: CodeBuddyEnvironment,
  signal?: AbortSignal,
): Promise<TravelClaimResult> {
  const creds = readSlotCredentials(authFilePath);
  if (!creds) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: true,
      rewardType: "credit",
      rewardAmount: 0,
      letterSummary: null,
      status: null,
      message: null,
      error: "Credential file missing or unreadable.",
    };
  }

  const snap = await fetchTravelSnapshot(authFilePath, environment, signal);
  if (!snap.ok || !snap.status || !snap.apiHost) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: snap.signedOut,
      rewardType: "credit",
      rewardAmount: 0,
      letterSummary: null,
      status: null,
      message: null,
      error: snap.error || "Travel status unavailable.",
    };
  }

  const st = snap.status;
  if (!st.available) {
    return {
      ok: true,
      outcome: "unavailable",
      signedOut: false,
      rewardType: "credit",
      rewardAmount: 0,
      letterSummary: null,
      status: st,
      message: "Cat travel activity is unavailable.",
      error: null,
    };
  }
  if (st.state === "traveling" && st.arriveAt > 0 && st.serverNow < st.arriveAt) {
    return {
      ok: true,
      outcome: "not-arrived",
      signedOut: false,
      rewardType: st.rewardType,
      rewardAmount: st.rewardAmount,
      letterSummary: null,
      status: st,
      message: `Still traveling; expected arrival at ${formatClockTime(st.arriveAt)}.`,
      error: null,
    };
  }
  if (st.state === "idle") {
    return {
      ok: true,
      outcome: "nothing-to-claim",
      signedOut: false,
      rewardType: "credit",
      rewardAmount: 0,
      letterSummary: null,
      status: st,
      message: "No unclaimed travel reward.",
      error: null,
    };
  }

  const headers = buildBillingHeaders(creds, snap.apiHost);
  try {
    const res = await callTravelEndpoint(
      snap.apiHost,
      "POST",
      "/activity/growth/buddy/travel/claim",
      headers,
      {},
      signal,
    );
    const code = res.body?.code ?? res.body?.error_code;
    const msg = optStr(res.body?.msg) ?? optStr(res.body?.message) ?? "";

    if (res.status === 401) {
      return {
        ok: false,
        outcome: "failed",
        signedOut: true,
        rewardType: st.rewardType,
        rewardAmount: 0,
        letterSummary: null,
        status: st,
        message: null,
        error: `Authentication expired (HTTP 401).`,
      };
    }
    if (/not arrived yet|未到达/i.test(msg)) {
      const refreshed = await fetchTravelSnapshot(
        authFilePath,
        environment,
        signal,
      );
      return {
        ok: true,
        outcome: "not-arrived",
        signedOut: false,
        rewardType: st.rewardType,
        rewardAmount: st.rewardAmount,
        letterSummary: null,
        status: refreshed.status ?? st,
        message: "Buddy has not arrived yet.",
        error: null,
      };
    }
    if (
      /no unclaimed travel|unclaimed|无可领/i.test(msg) ||
      (res.status === 403 && msg !== "" && !/auth|token|login|unauthorized/i.test(msg))
    ) {
      return {
        ok: true,
        outcome: "nothing-to-claim",
        signedOut: false,
        rewardType: "credit",
        rewardAmount: 0,
        letterSummary: null,
        status: { ...st, state: "idle", arriveAt: 0, departAt: 0 },
        message: "No unclaimed travel reward.",
        error: null,
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        outcome: "failed",
        signedOut: true,
        rewardType: st.rewardType,
        rewardAmount: 0,
        letterSummary: null,
        status: st,
        message: null,
        error: `Authentication expired (HTTP 403).`,
      };
    }
    if (res.status >= 200 && res.status < 300 && (code === 0 || code === undefined)) {
      const d =
        res.body?.data &&
        typeof res.body.data === "object" &&
        !Array.isArray(res.body.data)
          ? (res.body.data as Record<string, unknown>)
          : {};
      const parsedReward = parseReward(d);
      const rewardType =
        d.reward_type === "energy" || d.reward_type === "credit"
          ? parsedReward.rewardType
          : st.rewardType;
      const rewardAmount =
        parsedReward.rewardAmount > 0 ? parsedReward.rewardAmount : st.rewardAmount;
      const letterSummary =
        extractLetterSummary(d.letter) ?? st.letterSummary;
      const updatedStatus: TravelStatus = {
        ...st,
        state: "idle",
        locationId: null,
        locationCode: null,
        locationName: null,
        departAt: 0,
        arriveAt: 0,
        durationHours: 0,
        rewardType,
        rewardCredit: rewardType === "credit" ? rewardAmount : 0,
        rewardEnergy: rewardType === "energy" ? rewardAmount : 0,
        rewardAmount,
        dailyLimitReached: true,
        letterSummary,
      };
      return {
        ok: true,
        outcome: "claimed",
        signedOut: false,
        rewardType,
        rewardAmount,
        letterSummary,
        status: updatedStatus,
        message: `Claimed ${formatTravelReward(rewardType, rewardAmount, false)}.`,
        error: null,
      };
    }

    return {
      ok: false,
      outcome: "failed",
      signedOut: false,
      rewardType: st.rewardType,
      rewardAmount: 0,
      letterSummary: null,
      status: st,
      message: null,
      error: `Claim failed: HTTP ${res.status}${msg ? ` ${msg}` : ""}`,
    };
  } catch (err) {
    return {
      ok: false,
      outcome: "failed",
      signedOut: false,
      rewardType: st.rewardType,
      rewardAmount: 0,
      letterSummary: null,
      status: st,
      message: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
