import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  accountStoreFor,
  formatEditionLabel,
  formatTokenLabel,
  listUserCustomModels,
  localDateStamp,
  normalizeEnvironment,
  normalizeReasoningEffort,
  parseContextWindowSpec,
  parseTokenCount,
  realUserModelsPath,
  removeCustomModelFromUserFile,
  resolveEnvForAccount,
  t,
  updateCustomModelInUserFile,
  upsertCustomModelsInUserFile,
  VALID_REASONING_EFFORTS,
  type AccountSlot,
  type CodeBuddyEnvironment,
  type HostLike,
  type ReasoningEffort,
} from "./accounts.ts";
import {
  extractSemver,
  fetchLatestCliVersion,
  isNewerSemver,
  nativeInstallCommand,
  probeCodeBuddySession,
  readCliVersion,
  resolveExecutable,
  runCliNativeInstall,
  runCliSelfUpdate,
  signInCodeBuddyOAuth,
} from "./acp-auth.ts";
import {
  fetchCheckinStatus,
  fetchQuotaForAuthFile,
  formatCreditsLabel,
  performDailyCheckin,
  type CheckinStatus,
  type QuotaSummary,
} from "./quota.ts";
import {
  claimCatTravel,
  departCatTravel,
  effectiveTravelState,
  fetchTravelSnapshot,
  formatClockTime,
  formatLocationOptionLabel,
  formatRemainingDuration,
  formatTravelReward,
  pickBestTravelLocation,
  type TravelLocation,
  type TravelStatus,
} from "./travel.ts";

const INSTALL_COMMAND = "npm install -g @tencent-ai/codebuddy-code";

export interface PromptInputFn {
  (opts: {
    title: { en: string; zh: string };
    message: { en: string; zh: string };
    placeholder?: { en: string; zh: string };
    confirmLabel?: { en: string; zh: string };
    cancelLabel?: { en: string; zh: string };
    secret?: boolean;
  }): Promise<string | null | undefined>;
}

export type PromptFormValue = string | number | boolean;
export type PromptFormValues = Record<string, PromptFormValue>;

export type PromptFormField =
  | {
      key: string;
      type: "string";
      label: { en: string; zh: string };
      description?: { en: string; zh: string };
      placeholder?: { en: string; zh: string };
      defaultValue?: string;
      required?: boolean;
      secret?: boolean;
      multiline?: boolean;
    }
  | {
      key: string;
      type: "number";
      label: { en: string; zh: string };
      description?: { en: string; zh: string };
      placeholder?: { en: string; zh: string };
      defaultValue?: number;
      required?: boolean;
      min?: number;
      max?: number;
      integer?: boolean;
    }
  | {
      key: string;
      type: "boolean";
      label: { en: string; zh: string };
      description?: { en: string; zh: string };
      defaultValue?: boolean;
    }
  | {
      key: string;
      type: "enum";
      label: { en: string; zh: string };
      description?: { en: string; zh: string };
      options: Array<{ value: string; label: { en: string; zh: string } }>;
      defaultValue?: string;
      required?: boolean;
    };

export interface PromptFormFn {
  (opts: {
    title: { en: string; zh: string };
    message?: { en: string; zh: string };
    fields: PromptFormField[];
    confirmLabel?: { en: string; zh: string };
    cancelLabel?: { en: string; zh: string };
  }): Promise<PromptFormValues | null | undefined>;
}

const EDITION_ENUM_OPTIONS: Array<{
  value: string;
  label: { en: string; zh: string };
}> = [
  {
    value: "default",
    label: t("Default / International", "默认 / 国际版"),
  },
  {
    value: "internal",
    label: t("China (internal)", "国内版 (internal)"),
  },
  {
    value: "ioa",
    label: t("iOA", "iOA 企业版"),
  },
  {
    value: "cloudhosted",
    label: t("Dedicated (cloudhosted)", "专有云 (cloudhosted)"),
  },
  {
    value: "selfhosted",
    label: t("Self-hosted", "私有化部署 (selfhosted)"),
  },
];

type OAuthMethodId = "external" | "internal" | "iOA" | "selfhosted";

const OAUTH_METHOD_ENUM_OPTIONS: Array<{
  value: OAuthMethodId;
  label: { en: string; zh: string };
}> = [
  {
    value: "external",
    label: t(
      "International (Google / GitHub)",
      "国际版（Google / GitHub）",
    ),
  },
  {
    value: "internal",
    label: t(
      "China (WeChat / Phone)",
      "国内版（微信 / 手机号）",
    ),
  },
  {
    value: "iOA",
    label: t("iOA Enterprise", "iOA 企业版"),
  },
  {
    value: "selfhosted",
    label: t("Self-hosted", "私有化部署"),
  },
];

function defaultOAuthMethodForHost(host: ExtendedHost): OAuthMethodId {
  const env = normalizeEnvironment(host.config.environment);
  if (env === "internal") return "internal";
  if (env === "ioa") return "iOA";
  if (env === "selfhosted") return "selfhosted";
  return "external";
}

function environmentForOAuthMethod(methodId: OAuthMethodId): CodeBuddyEnvironment {
  if (methodId === "internal") return "internal";
  if (methodId === "iOA") return "ioa";
  if (methodId === "selfhosted") return "selfhosted";
  return "";
}

function parseOAuthMethodId(raw: unknown): OAuthMethodId | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (
    v === "external" ||
    v === "internal" ||
    v === "iOA" ||
    v === "selfhosted"
  ) {
    return v;
  }
  const lower = v.toLowerCase();
  if (lower === "ioa") return "iOA";
  return null;
}

const DEFAULT_EFFORT_ENUM_OPTIONS: Array<{
  value: string;
  label: { en: string; zh: string };
}> = [
  { value: "default", label: t("Default (unset)", "默认（不指定）") },
  { value: "minimal", label: t("Minimal", "极低 (minimal)") },
  { value: "low", label: t("Low", "低 (low)") },
  { value: "medium", label: t("Medium", "中 (medium)") },
  { value: "high", label: t("High", "高 (high)") },
  { value: "xhigh", label: t("X-High", "超高 (xhigh)") },
  { value: "max", label: t("Max", "最高 (max)") },
];

const EFFORT_TOGGLE_SPECS: Array<{
  effort: ReasoningEffort;
  key: string;
  label: { en: string; zh: string };
}> = [
  {
    effort: "minimal",
    key: "effort_minimal",
    label: t("Effort · minimal", "思考档位 · minimal"),
  },
  {
    effort: "low",
    key: "effort_low",
    label: t("Effort · low", "思考档位 · low"),
  },
  {
    effort: "medium",
    key: "effort_medium",
    label: t("Effort · medium", "思考档位 · medium"),
  },
  {
    effort: "high",
    key: "effort_high",
    label: t("Effort · high", "思考档位 · high"),
  },
  {
    effort: "xhigh",
    key: "effort_xhigh",
    label: t("Effort · xhigh", "思考档位 · xhigh"),
  },
  {
    effort: "max",
    key: "effort_max",
    label: t("Effort · max", "思考档位 · max"),
  },
];

function buildEffortToggleFields(
  selected: ReasoningEffort[] | undefined,
): PromptFormField[] {
  const active = new Set<ReasoningEffort>(selected ?? []);
  return EFFORT_TOGGLE_SPECS.map((spec) => ({
    key: spec.key,
    type: "boolean" as const,
    label: spec.label,
    defaultValue: active.has(spec.effort),
  }));
}

function collectEffortToggles(values: PromptFormValues): ReasoningEffort[] {
  const out: ReasoningEffort[] = [];
  for (const spec of EFFORT_TOGGLE_SPECS) {
    if (values[spec.key] === true) out.push(spec.effort);
  }
  return out;
}

export interface ExtendedHost extends HostLike {
  openUrl?: (url: string) => Promise<void> | void;
  onConfigUpdated?: (cb: () => void) => void;
  promptInput?: PromptInputFn;
  promptForm?: PromptFormFn;
  reportAccountsUpdated?: (snapshot: unknown) => void;
  reportQuotaUpdated?: (quota: unknown) => void;
  reportStatusUpdated?: (status: unknown) => void;
  reportActionProgress?: (
    actionId: string,
    progress: number | null,
    message?: { en: string; zh: string } | string,
  ) => void;
}

interface CachedStatusPanelState {
  panel: Record<string, unknown> & { cards: Array<Record<string, unknown>> };
  quotaSummary: QuotaSummary | null;
  quotaError: string | null;
  isApiKey: boolean;
  executable: string | null;
  version: string | null;
}

const cachedStatusPanels = new Map<string, CachedStatusPanelState>();
const latestCliVersions = new Map<string, string>();

function buildCliCard(
  host: ExtendedHost,
  executable: string | null,
  version: string | null,
  latestVersion: string | null,
) {
  const outdated = isNewerSemver(version, latestVersion);
  const installCmd = nativeInstallCommand(host.platform);

  const badge = !executable
    ? { label: t("Not installed", "未安装"), tone: "warning" as const }
    : outdated
      ? { label: t("Update available", "有新版本"), tone: "accent" as const }
      : latestVersion
        ? { label: t("Up to date", "已是最新"), tone: "success" as const }
        : { label: t("Installed", "已安装"), tone: "success" as const };

  const actions: Array<Record<string, unknown>> = [];
  if (!executable) {
    actions.push({
      id: "install",
      icon: "cloud-download",
      style: "primary",
      label: t("Install", "安装"),
      busyLabel: t("Installing…", "正在安装…"),
      confirm: t(
        "Install CodeBuddy Code CLI using the official native installer?",
        "使用官方原生安装脚本安装 CodeBuddy Code CLI？",
      ),
    });
  } else {
    if (outdated && latestVersion) {
      actions.push({
        id: "update",
        icon: "cloud-download",
        style: "primary",
        label: t("Update", "更新"),
        busyLabel: t("Updating…", "正在更新…"),
        confirm: t(
          `Update CodeBuddy Code CLI to ${latestVersion}?`,
          `将 CodeBuddy Code CLI 更新到 ${latestVersion}？`,
        ),
      });
    }
    actions.push({
      id: "checkUpdate",
      icon: "refresh",
      style: "default",
      label: t("Check for updates", "检查更新"),
      busyLabel: t("Checking…", "正在检查…"),
    });
  }

  const rows: Array<Record<string, unknown>> = executable
    ? [
        {
          label: t("Version", "版本"),
          value: version ?? "—",
          monospace: true,
        },
        ...(latestVersion
          ? [
              {
                label: t("Latest", "最新版"),
                value: latestVersion,
                monospace: true,
              },
            ]
          : []),
        {
          label: t("Path", "路径"),
          value: executable,
          monospace: true,
        },
      ]
    : [
        {
          label: t("Status", "状态"),
          value: t("Not found", "未找到"),
        },
        {
          label: t("Install", "安装命令"),
          value: installCmd,
          copyValue: installCmd,
          monospace: true,
        },
      ];

  const banner =
    executable && outdated && latestVersion
      ? {
          tone: "info" as const,
          message: t(
            `CodeBuddy CLI ${latestVersion} is available (current: ${version ?? "unknown"}). Click Update to upgrade.`,
            `发现 CodeBuddy CLI 新版本 ${latestVersion}（当前：${version ?? "未知"}），点击「更新」即可升级。`,
          ),
        }
      : undefined;

  return {
    id: "cli",
    title: t("CodeBuddy Code CLI", "CodeBuddy Code CLI"),
    badge,
    actions,
    rows,
    ...(banner ? { banner } : {}),
  };
}

export async function runCheckUpdateFlow(
  host: ExtendedHost,
  signal: AbortSignal,
) {
  const store = accountStoreFor(host);
  host.reportActionProgress?.(
    "checkUpdate",
    null,
    t("Checking for updates…", "正在检查 CodeBuddy CLI 更新…"),
  );
  const latest = await fetchLatestCliVersion(signal);
  latestCliVersions.set(store.root, latest);

  const executable = resolveExecutable(host);
  const current = executable
    ? await readCliVersion(executable, host.env)
    : null;
  const outdated = isNewerSemver(current, latest);

  const cached = cachedStatusPanels.get(store.root);
  if (cached && typeof host.reportStatusUpdated === "function") {
    const nextCliCard = buildCliCard(host, executable, current, latest);
    const nextCards = cached.panel.cards.map((card) =>
      card.id === "cli" ? nextCliCard : card,
    );
    const nextPanel = {
      ...cached.panel,
      cards: nextCards,
      version: current ?? cached.version,
      latestVersion: latest,
    };
    cached.panel = nextPanel;
    cached.executable = executable;
    cached.version = current ?? cached.version;
    host.reportStatusUpdated(nextPanel);
  }

  return {
    ok: true,
    refreshStatus: !cached || typeof host.reportStatusUpdated !== "function",
    data: { latestVersion: latest, currentVersion: current, outdated },
    message: outdated
      ? t(
          `CodeBuddy CLI ${latest} is available (current: ${current ?? "unknown"}). Click Update to upgrade.`,
          `发现 CodeBuddy CLI 新版本 ${latest}（当前：${current ?? "未知"}），点击「更新」即可升级。`,
        )
      : current
        ? t(
            `CodeBuddy CLI is up to date (${current}).`,
            `CodeBuddy CLI 已是最新版本（${current}）。`,
          )
        : t(
            `Latest CodeBuddy CLI: ${latest}.`,
            `CodeBuddy CLI 最新版本为 ${latest}。`,
          ),
  };
}

export async function runInstallCliFlow(
  host: ExtendedHost,
  signal: AbortSignal,
) {
  const store = accountStoreFor(host);
  host.reportActionProgress?.(
    "install",
    null,
    t("Installing CodeBuddy Code CLI…", "正在通过原生脚本安装 CodeBuddy Code CLI…"),
  );
  const res = await runCliNativeInstall(host, signal);
  if (!res.ok) {
    return {
      ok: false,
      refreshStatus: true,
      message: t(
        `Installation failed: ${res.error ?? "unknown error"}`,
        `安装失败：${res.error ?? "未知错误"}`,
      ),
    };
  }
  const installedVer = extractSemver(res.version);
  if (installedVer) {
    latestCliVersions.set(store.root, installedVer);
  }
  return {
    ok: true,
    refreshStatus: true,
    refreshModels: true,
    message: installedVer
      ? t(
          `Installed CodeBuddy Code CLI ${installedVer}.`,
          `已安装 CodeBuddy Code CLI ${installedVer}。`,
        )
      : t("Installed CodeBuddy Code CLI.", "已安装 CodeBuddy Code CLI。"),
  };
}

export async function runUpdateCliFlow(
  host: ExtendedHost,
  signal: AbortSignal,
) {
  const store = accountStoreFor(host);
  const executable = resolveExecutable(host);
  if (!executable) {
    return runInstallCliFlow(host, signal);
  }
  const beforeVer = await readCliVersion(executable, host.env);
  host.reportActionProgress?.(
    "update",
    null,
    t("Updating CodeBuddy Code CLI…", "正在更新 CodeBuddy Code CLI…"),
  );
  const res = await runCliSelfUpdate(host, executable, signal);
  if (!res.ok) {
    return {
      ok: false,
      refreshStatus: true,
      message: t(
        `Update failed: ${res.error ?? "unknown error"}`,
        `更新失败：${res.error ?? "未知错误"}`,
      ),
    };
  }
  const afterVer = extractSemver(res.version) ?? beforeVer;
  if (afterVer) {
    latestCliVersions.set(store.root, afterVer);
  }
  return {
    ok: true,
    refreshStatus: true,
    refreshModels: true,
    message:
      res.updated && afterVer && afterVer !== extractSemver(beforeVer)
        ? t(
            `Updated CodeBuddy Code CLI to ${afterVer}.`,
            `已将 CodeBuddy Code CLI 更新至 ${afterVer}。`,
          )
        : afterVer
          ? t(
              `CodeBuddy Code CLI is already up to date (${afterVer}).`,
              `CodeBuddy Code CLI 已是最新版本（${afterVer}）。`,
            )
          : t("CodeBuddy Code CLI updated.", "CodeBuddy Code CLI 更新完成。"),
  };
}

export function publishActiveQuota(
  host: ExtendedHost,
  store = accountStoreFor(host),
  slotId?: string | null,
): void {
  const targetId = slotId ?? store.activeAccountId;
  const active = targetId ? store.find(targetId) : undefined;
  if (!active || active.quotaGroups.length === 0) {
    host.reportQuotaUpdated?.(null);
    return;
  }
  host.reportQuotaUpdated?.({
    account: active.label || active.email,
    updatedAt: active.quotaUpdatedAt ?? Date.now(),
    groups: active.quotaGroups,
  });
}

function buildQuotaCard(
  summary: QuotaSummary | null,
  error: string | null,
  isApiKey: boolean,
  expanded: boolean,
  hasAnyExtraPacks: boolean,
) {
  const activeExtraCount =
    summary && summary.groups.length > 1 ? summary.groups.length - 1 : 0;
  const showToggle = activeExtraCount > 0 || hasAnyExtraPacks;
  const toggleAction = showToggle
    ? [
        {
          id: "toggleQuotaDetails",
          label: expanded
            ? t("Hide details", "收起明细")
            : activeExtraCount > 0
              ? t(
                  `Show details (${activeExtraCount} packs)`,
                  `展开明细（${activeExtraCount} 个积分包）`,
                )
              : t("Show package details", "展开积分包明细"),
        },
      ]
    : [];
  const actions = isApiKey
    ? [...toggleAction]
    : [
        ...toggleAction,
        {
          id: "refreshQuota",
          icon: "refresh",
          label: t("Refresh quota", "刷新额度"),
        },
      ];
  if (isApiKey) {
    return {
      id: "quota",
      title: t("Credits usage", "额度用量"),
      actions,
      rows: [],
      banner: {
        tone: "info",
        message: t(
          "Quota lookup is only available for OAuth accounts (API Key slots do not expose a user billing token).",
          "额度查询仅支持 OAuth 账号（API Key 槽位无用户计费令牌）。",
        ),
      },
    };
  }
  if (!summary) {
    return {
      id: "quota",
      title: t("Credits usage", "额度用量"),
      actions,
      quotaGroups: [],
      banner: {
        tone: "warning",
        message:
          error ||
          t("Could not fetch Credits quota.", "暂时无法获取 Credits 额度。"),
      },
    };
  }
  const visibleGroups = expanded ? summary.groups : summary.groups.slice(0, 1);
  return {
    id: "quota",
    title: t("Credits usage", "额度用量"),
    actions,
    quotaGroups: visibleGroups,
    rows: [
      {
        label: t("Remaining", "剩余 Credits"),
        value: formatCreditsLabel(summary.remaining),
      },
      {
        label: t("Used / Total", "已用 / 总额"),
        value: `${formatCreditsLabel(summary.used)} / ${formatCreditsLabel(summary.total)}`,
      },
      {
        label: t("Packages", "有效积分包"),
        value: String(summary.parts.length),
      },
    ],
    ...(summary.parts.length === 0
      ? {
          banner: {
            tone: "info",
            message: t("No active credit packages found.", "当前没有有效积分包。"),
          },
        }
      : {}),
  };
}

export function runToggleQuotaDetailsFlow(host: ExtendedHost) {
  const store = accountStoreFor(host);
  store.quotaDetailsExpanded = !store.quotaDetailsExpanded;
  const snapshot = store.toSnapshot();
  host.reportAccountsUpdated?.(snapshot);
  const message = store.quotaDetailsExpanded
    ? t("Expanded credit package details.", "已展开各账号积分包明细。")
    : t(
        "Collapsed credit package details.",
        "已收起积分包明细，仅显示总 Credits。",
      );

  const cached = cachedStatusPanels.get(store.root);
  if (cached && typeof host.reportStatusUpdated === "function") {
    const nextQuotaCard = buildQuotaCard(
      cached.quotaSummary,
      cached.quotaError,
      cached.isApiKey,
      store.quotaDetailsExpanded,
      store.hasAnyExtraQuotaPacks(),
    );
    const nextCards = cached.panel.cards.map((card) =>
      card.id === "quota" ? nextQuotaCard : card,
    );
    const nextPanel = { ...cached.panel, cards: nextCards };
    cached.panel = nextPanel;
    host.reportStatusUpdated(nextPanel);
    return {
      ok: true,
      message,
      accounts: snapshot,
    };
  }
  return {
    ok: true,
    message,
    refreshStatus: true,
    accounts: snapshot,
  };
}

function formatExpiry(expiresAt: number | null): string | null {
  if (!expiresAt) return null;
  const ms = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 16).replace("T", " ");
}

function mapMethodInput(raw: string):
  | {
      kind: "oauth";
      methodId: "external" | "internal" | "iOA" | "selfhosted";
      environment: CodeBuddyEnvironment;
    }
  | { kind: "apiKey" }
  | null {
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (
    v === "1" ||
    v === "oauth" ||
    v === "external" ||
    v === "google" ||
    v === "github"
  ) {
    return { kind: "oauth", methodId: "external", environment: "" };
  }
  if (v === "2" || v === "internal" || v === "wechat" || v === "cn") {
    return { kind: "oauth", methodId: "internal", environment: "internal" };
  }
  if (v === "3" || v === "ioa") {
    return { kind: "oauth", methodId: "iOA", environment: "ioa" };
  }
  if (
    v === "4" ||
    v === "key" ||
    v === "apikey" ||
    v === "api-key" ||
    v === "token"
  ) {
    return { kind: "apiKey" };
  }
  if (v === "selfhosted") {
    return { kind: "oauth", methodId: "selfhosted", environment: "selfhosted" };
  }
  return null;
}

function formatModelContextSummary(m: {
  maxInputTokens: number | null;
  contextLengths: number[];
}): string | null {
  if (m.contextLengths.length >= 2) {
    return m.contextLengths.map(formatTokenLabel).join("/");
  }
  if (m.maxInputTokens) {
    return formatTokenLabel(m.maxInputTokens);
  }
  return null;
}

function formatModelEffortSummary(m: {
  supportedEfforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
}): string | null {
  if (m.supportedEfforts.length > 0) {
    const list = m.supportedEfforts.join("/");
    return m.defaultEffort ? `${list} (${m.defaultEffort})` : list;
  }
  return m.defaultEffort ?? null;
}

function buildCustomModelsCard(host: ExtendedHost) {
  const modelsPath = realUserModelsPath(host);
  const models = listUserCustomModels(host);
  const actions = [
    {
      id: "addCustomProvider",
      label: t("Add custom model", "添加自定义模型"),
      icon: "server",
    },
    ...models.flatMap((m) => [
      {
        id: `editCustomModel:${m.id}`,
        label: t(`Edit ${m.id}`, `编辑 ${m.id}`),
      },
      {
        id: `removeCustomModel:${m.id}`,
        label: t(`Remove ${m.id}`, `删除 ${m.id}`),
        style: "danger" as const,
        confirm: {
          title: t("Remove custom model?", "确认删除自定义模型？"),
          message: t(
            `Remove "${m.id}" from ~/.codebuddy/models.json and sync all OAuth slots.`,
            `将从 ~/.codebuddy/models.json 移除 “${m.id}” 并同步更新所有 OAuth 账号槽位。`,
          ),
          confirmLabel: t("Remove", "删除"),
          cancelLabel: t("Cancel", "取消"),
        },
      },
    ]),
  ];
  const rows = [
    {
      label: t("File", "配置文件"),
      value: modelsPath,
      monospace: true,
    },
    ...models.map((m) => ({
      label: m.id,
      value: [
        m.vendor,
        m.host,
        m.apiKeyMasked,
        formatModelContextSummary(m),
        formatModelEffortSummary(m),
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  ];
  return {
    id: "customModels",
    title: t("Custom models (shared)", "自定义模型源（全局共享）"),
    actions,
    rows,
    banner: {
      tone: "info",
      message:
        models.length === 0
          ? t(
              "No custom models configured yet. Models added here are written to ~/.codebuddy/models.json (without availableModels) and synced to every OAuth/API Key account.",
              "暂未配置自定义模型。添加后会写入本机 ~/.codebuddy/models.json（不写 availableModels），并自动同步到所有 OAuth / API Key 账号与终端 CLI。",
            )
          : t(
              `${models.length} custom model(s) synced from ~/.codebuddy/models.json and visible under every official account as custom-local:<id>.`,
              `已从 ~/.codebuddy/models.json 同步 ${models.length} 个自定义模型，切换任意官方账号均会同时显示。`,
            ),
    },
  };
}

export async function runEditCustomModelFlow(
  host: ExtendedHost,
  modelId: string,
) {
  const cleanId = modelId.trim();
  if (!cleanId) {
    return { ok: false, message: t("Model ID is required.", "缺少模型 ID。") };
  }
  if (!host.promptForm && !host.promptInput) {
    return {
      ok: false,
      message: t(
        "Interactive input is unavailable in this environment.",
        "当前环境不支持交互式输入。",
      ),
    };
  }
  const current = listUserCustomModels(host).find((m) => m.id === cleanId);
  if (!current) {
    return {
      ok: false,
      message: t(
        `Model "${cleanId}" was not found in ~/.codebuddy/models.json.`,
        `~/.codebuddy/models.json 中未找到模型 “${cleanId}”。`,
      ),
      refreshStatus: true,
    };
  }

  let patch: Parameters<typeof updateCustomModelInUserFile>[2] = {};

  if (typeof host.promptForm === "function") {
    const contextDefault =
      current.contextLengths.length >= 2
        ? current.contextLengths.map(formatTokenLabel).join(", ")
        : current.maxInputTokens
          ? formatTokenLabel(current.maxInputTokens)
          : "";
    const values = await host.promptForm({
      title: t(`Edit ${cleanId}`, `编辑模型：${cleanId}`),
      message: t(
        "Update model settings in ~/.codebuddy/models.json and sync all OAuth slots.",
        "保存后将更新本机 ~/.codebuddy/models.json 并同步到所有 OAuth 账号槽位。",
      ),
      confirmLabel: t("Save", "保存"),
      cancelLabel: t("Cancel", "取消"),
      fields: [
        {
          key: "name",
          type: "string",
          label: t("Display name", "展示名称"),
          defaultValue: current.name,
          placeholder: { en: cleanId, zh: cleanId },
        },
        {
          key: "vendor",
          type: "string",
          label: t("Vendor label", "供应商备注名"),
          defaultValue: current.vendor,
          placeholder: t("e.g. OpenRouter", "例如：OpenRouter"),
        },
        {
          key: "url",
          type: "string",
          label: t("Endpoint URL", "接口地址"),
          description: t(
            "OpenAI-compatible URL (/chat/completions is appended automatically).",
            "OpenAI 兼容接口地址（会自动补全 /chat/completions）。",
          ),
          defaultValue: current.url,
          placeholder: t(
            "https://api.example.com/v1",
            "https://api.example.com/v1",
          ),
          required: true,
        },
        {
          key: "apiKey",
          type: "string",
          label: t("API Key", "API Key"),
          description: t(
            `Leave blank to keep current key (${current.apiKeyMasked ?? "none"}). Stored in plaintext per CodeBuddy CLI format.`,
            `留空则保留当前密钥（${current.apiKeyMasked ?? "未设置"}）。按 CodeBuddy CLI 格式明文写入 models.json。`,
          ),
          placeholder: t("sk-...", "sk-..."),
          secret: true,
        },
        {
          key: "contextWindow",
          type: "string",
          label: t("Context window / tiers", "上下文窗口上限 / 多档位"),
          description: t(
            "One size (e.g. 200K) sets maxInputTokens; comma-separated sizes (e.g. 128K, 200K, 400K) enable selectable tiers.",
            "单个值（如 200K）仅设上限；多个逗号分隔值（如 128K, 200K, 400K）启用多档切换。",
          ),
          defaultValue: contextDefault,
          placeholder: t("128K, 200K, 400K", "128K, 200K, 400K"),
        },
        {
          key: "maxOutputTokens",
          type: "number",
          label: t("Max output tokens", "最大输出 token"),
          placeholder: t("Optional, e.g. 8192", "留空使用默认，如 8192"),
          integer: true,
          min: 1,
          ...(current.maxOutputTokens !== null
            ? { defaultValue: current.maxOutputTokens }
            : {}),
        },
        {
          key: "supportsToolCall",
          type: "boolean",
          label: t("Supports tool calls", "支持工具调用"),
          defaultValue: current.supportsToolCall,
        },
        {
          key: "supportsImages",
          type: "boolean",
          label: t("Supports images", "支持图片输入"),
          defaultValue: current.supportsImages,
        },
        {
          key: "supportsReasoning",
          type: "boolean",
          label: t("Supports reasoning", "支持深度思考"),
          description: t(
            "When turned off, reasoning effort options below are ignored on save.",
            "关闭时，保存会自动忽略下面的推理档位设置。",
          ),
          defaultValue: current.supportsReasoning,
        },
        ...buildEffortToggleFields(current.supportedEfforts),
        {
          key: "defaultEffort",
          type: "enum",
          label: t("Default reasoning effort", "默认深度思考档位"),
          options: DEFAULT_EFFORT_ENUM_OPTIONS,
          defaultValue: current.defaultEffort ?? "default",
        },
      ],
    });
    if (!values) {
      return { ok: false, message: t("Cancelled.", "已取消。") };
    }
    const name = typeof values.name === "string" ? values.name.trim() : "";
    const vendor = typeof values.vendor === "string" ? values.vendor.trim() : "";
    const url = typeof values.url === "string" ? values.url.trim() : "";
    const apiKey = typeof values.apiKey === "string" ? values.apiKey.trim() : "";
    const ctxText =
      typeof values.contextWindow === "string"
        ? values.contextWindow.trim()
        : "";
    if (name) patch.name = name;
    if (vendor) patch.vendor = vendor;
    if (url) patch.url = url;
    if (apiKey) patch.apiKey = apiKey;
    if (ctxText) {
      const spec = parseContextWindowSpec(ctxText);
      patch.maxInputTokens = spec.maxInputTokens;
      patch.supportedLengths = spec.supportedLengths;
    }
    if (
      typeof values.maxOutputTokens === "number" &&
      Number.isSafeInteger(values.maxOutputTokens) &&
      values.maxOutputTokens > 0
    ) {
      patch.maxOutputTokens = values.maxOutputTokens;
    }
    if (typeof values.supportsToolCall === "boolean") {
      patch.supportsToolCall = values.supportsToolCall;
    }
    if (typeof values.supportsImages === "boolean") {
      patch.supportsImages = values.supportsImages;
    }
    if (typeof values.supportsReasoning === "boolean") {
      patch.supportsReasoning = values.supportsReasoning;
    }
    if (values.supportsReasoning === false) {
      patch.supportedEfforts = null;
      patch.defaultEffort = null;
    } else {
      const pickedEfforts = collectEffortToggles(values);
      patch.supportedEfforts = pickedEfforts.length > 0 ? pickedEfforts : null;
      patch.defaultEffort =
        typeof values.defaultEffort === "string" &&
        values.defaultEffort !== "default"
          ? normalizeReasoningEffort(values.defaultEffort)
          : null;
    }
  } else {
    const ctxSummary = formatModelContextSummary(current) ?? "未设置";
    const choice = await host.promptInput!({
      title: t(`Edit ${cleanId}`, `编辑模型：${cleanId}`),
      message: t(
        `Choose field to update:\n1 = Context window / tiers (now: ${ctxSummary})\n2 = Endpoint URL (now: ${current.url})\n3 = API Key (now: ${current.apiKeyMasked ?? "none"})\n4 = Vendor label (now: ${current.vendor})\n5 = Max output tokens (now: ${current.maxOutputTokens ?? "default"})\n6 = Display name (now: ${current.name})`,
        `输入要修改的编号：\n1 = 上下文窗口上限 / 多档位（当前：${ctxSummary}）\n2 = 接口地址（当前：${current.url}）\n3 = API Key（当前：${current.apiKeyMasked ?? "未设置"}）\n4 = 供应商备注名（当前：${current.vendor}）\n5 = 最大输出 token（当前：${current.maxOutputTokens ?? "默认"}）\n6 = 展示名称（当前：${current.name}）`,
      ),
      placeholder: t("1, 2, 3, 4, 5 or 6", "输入 1~6"),
      confirmLabel: t("Continue", "继续"),
      cancelLabel: t("Cancel", "取消"),
      secret: false,
    });
    const pick = choice?.trim() ?? "";
    if (!pick) {
      return { ok: false, message: t("Cancelled.", "已取消。") };
    }

    if (pick === "1") {
      const raw = await host.promptInput!({
        title: t("Context Window", "上下文窗口大小"),
        message: t(
          "Enter one size (e.g. 200K) to set maxInputTokens only, or multiple comma-separated sizes (e.g. 128K, 200K, 400K) to enable selectable tiers. Supports K / M or raw integers.",
          "输入单个值（如 200K）仅设置上限；输入多个值（如 128K, 200K, 400K）将启用多档切换，并自动把 maxInputTokens 抬高到最大值。支持 K / M 或纯数字。",
        ),
        placeholder:
          current.contextLengths.length >= 2
            ? t(
                current.contextLengths.map(formatTokenLabel).join(", "),
                current.contextLengths.map(formatTokenLabel).join(", "),
              )
            : t("128K, 200K, 400K", "128K, 200K, 400K"),
        confirmLabel: t("Save", "保存"),
        cancelLabel: t("Cancel", "取消"),
        secret: false,
      });
      const text = raw?.trim() ?? "";
      if (!text) return { ok: false, message: t("Cancelled.", "已取消。") };
      const spec = parseContextWindowSpec(text);
      patch = {
        maxInputTokens: spec.maxInputTokens,
        supportedLengths: spec.supportedLengths,
      };
    } else if (pick === "2") {
      const raw = await host.promptInput!({
        title: t("Endpoint URL", "接口地址"),
        message: t(
          "Enter an OpenAI-compatible URL (e.g. https://api.example.com/v1).",
          "请输入 OpenAI 兼容接口地址（如 https://api.example.com/v1，会自动补全 /chat/completions）。",
        ),
        placeholder: { en: current.url, zh: current.url },
        confirmLabel: t("Save", "保存"),
        cancelLabel: t("Cancel", "取消"),
        secret: false,
      });
      const text = raw?.trim() ?? "";
      if (!text) return { ok: false, message: t("Cancelled.", "已取消。") };
      patch = { url: text };
    } else if (pick === "3") {
      const raw = await host.promptInput!({
        title: t("API Key", "更新 API Key"),
        message: t(
          "Written to ~/.codebuddy/models.json and synced to all OAuth slots.",
          "将更新本机 ~/.codebuddy/models.json（明文格式）并同步到所有 OAuth 账号槽位。",
        ),
        placeholder: t("sk-...", "sk-..."),
        confirmLabel: t("Save", "保存"),
        cancelLabel: t("Cancel", "取消"),
        secret: true,
      });
      const text = raw?.trim() ?? "";
      if (!text) return { ok: false, message: t("Cancelled.", "已取消。") };
      patch = { apiKey: text };
    } else if (pick === "4") {
      const raw = await host.promptInput!({
        title: t("Vendor Label", "供应商备注名"),
        message: t("Enter a vendor name for this model.", "输入供应商备注名。"),
        placeholder: { en: current.vendor, zh: current.vendor },
        confirmLabel: t("Save", "保存"),
        cancelLabel: t("Cancel", "取消"),
        secret: false,
      });
      const text = raw?.trim() ?? "";
      if (!text) return { ok: false, message: t("Cancelled.", "已取消。") };
      patch = { vendor: text };
    } else if (pick === "5") {
      const raw = await host.promptInput!({
        title: t("Max Output Tokens", "最大输出 token"),
        message: t(
          "Enter max output tokens (e.g. 8192, 16K, 64K).",
          "输入最大输出 token 数（如 8192、16K、64K）。",
        ),
        placeholder: t("16K", "16K"),
        confirmLabel: t("Save", "保存"),
        cancelLabel: t("Cancel", "取消"),
        secret: false,
      });
      const text = raw?.trim() ?? "";
      if (!text) return { ok: false, message: t("Cancelled.", "已取消。") };
      const n = parseTokenCount(text);
      if (n === null) {
        return {
          ok: false,
          message: t(
            `Invalid token count "${text}".`,
            `无效的 token 数值：“${text}”。`,
          ),
        };
      }
      patch = { maxOutputTokens: n };
    } else if (pick === "6") {
      const raw = await host.promptInput!({
        title: t("Display Name", "展示名称"),
        message: t(
          "Enter the model display name shown in the model picker.",
          "输入模型选择器里显示的模型名称。",
        ),
        placeholder: { en: current.name, zh: current.name },
        confirmLabel: t("Save", "保存"),
        cancelLabel: t("Cancel", "取消"),
        secret: false,
      });
      const text = raw?.trim() ?? "";
      if (!text) return { ok: false, message: t("Cancelled.", "已取消。") };
      patch = { name: text };
    } else {
      return {
        ok: false,
        message: t("Please enter 1, 2, 3, 4, 5, or 6.", "请输入 1 到 6 之间的编号。"),
      };
    }
  }

  const res = updateCustomModelInUserFile(host, cleanId, patch);
  if (!res.updated) {
    return {
      ok: false,
      message: t(
        `Model "${cleanId}" was not found in ~/.codebuddy/models.json.`,
        `~/.codebuddy/models.json 中未找到模型 “${cleanId}”。`,
      ),
      refreshStatus: true,
    };
  }
  return {
    ok: true,
    message: t(
      `Updated "${cleanId}" in ~/.codebuddy/models.json and synced all OAuth slots.`,
      `已更新 “${cleanId}” 并同步到所有 OAuth 账号槽位。`,
    ),
    refreshStatus: true,
    refreshModels: true,
  };
}

export async function runRemoveCustomModelFlow(
  host: ExtendedHost,
  modelId: string,
) {
  const cleanId = modelId.trim();
  if (!cleanId) {
    return {
      ok: false,
      message: t("Model ID is required.", "缺少模型 ID。"),
    };
  }
  const result = removeCustomModelFromUserFile(host, cleanId);
  if (!result.removed) {
    return {
      ok: false,
      message: t(
        `Model "${cleanId}" was not found in ~/.codebuddy/models.json.`,
        `~/.codebuddy/models.json 中未找到模型 “${cleanId}”。`,
      ),
      refreshStatus: true,
    };
  }
  return {
    ok: true,
    message: t(
      `Removed custom model "${cleanId}" (${result.remaining} remaining) and synced all OAuth slots.`,
      `已删除自定义模型 “${cleanId}”（剩余 ${result.remaining} 个），并已同步所有 OAuth 账号槽位。`,
    ),
    refreshStatus: true,
    refreshModels: true,
  };
}

export async function runAddCustomProviderFlow(
  host: ExtendedHost,
  preset?: {
    url?: string | null;
    apiKey?: string | null;
    models?: string | string[] | null;
    vendor?: string | null;
    label?: string | null;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    supportedLengths?: number[] | null;
    supportedEfforts?: ReasoningEffort[] | null;
    defaultEffort?: ReasoningEffort | null;
    supportsToolCall?: boolean;
    supportsImages?: boolean;
    supportsReasoning?: boolean;
  },
) {
  let url = preset?.url?.trim() ?? "";
  let apiKey = preset?.apiKey?.trim() ?? "";
  let modelsRaw: string | string[] = preset?.models ?? "";
  let vendor = preset?.vendor?.trim() || preset?.label?.trim() || null;
  let maxInputTokens = preset?.maxInputTokens;
  let maxOutputTokens = preset?.maxOutputTokens;
  let supportedLengths = preset?.supportedLengths;
  let supportedEfforts = preset?.supportedEfforts;
  let defaultEffort = preset?.defaultEffort;
  let supportsToolCall = preset?.supportsToolCall;
  let supportsImages = preset?.supportsImages;
  let supportsReasoning = preset?.supportsReasoning;

  const missingRequired =
    !url || !apiKey || !modelsRaw || (Array.isArray(modelsRaw) && modelsRaw.length === 0);

  if (missingRequired) {
    if (typeof host.promptForm === "function") {
      const modelsDefault = Array.isArray(modelsRaw)
        ? modelsRaw.join(", ")
        : modelsRaw;
      const contextDefault =
        Array.isArray(supportedLengths) && supportedLengths.length >= 2
          ? supportedLengths.map(formatTokenLabel).join(", ")
          : typeof maxInputTokens === "number" && maxInputTokens > 0
            ? formatTokenLabel(maxInputTokens)
            : "";
      const values = await host.promptForm({
        title: t("Add custom model", "添加自定义模型"),
        message: t(
          "Written to ~/.codebuddy/models.json (without availableModels) and synced to every OAuth slot.",
          "按 CodeBuddy CLI 原生格式写入本机 ~/.codebuddy/models.json（不写 availableModels），并自动同步到所有 OAuth 账号槽位。",
        ),
        confirmLabel: t("Save", "保存"),
        cancelLabel: t("Cancel", "取消"),
        fields: [
          {
            key: "models",
            type: "string",
            label: t("Model ID(s)", "模型 ID"),
            description: t(
              "One or more model IDs separated by commas.",
              "一个或多个模型 ID，用逗号分隔。",
            ),
            defaultValue: modelsDefault,
            placeholder: t("gpt-4o, deepseek-chat", "gpt-4o, deepseek-chat"),
            required: true,
          },
          {
            key: "url",
            type: "string",
            label: t("Endpoint URL", "接口地址"),
            description: t(
              "OpenAI-compatible URL (/chat/completions is appended automatically).",
              "OpenAI 兼容接口地址（会自动补全 /chat/completions）。",
            ),
            defaultValue: url,
            placeholder: t(
              "https://api.example.com/v1",
              "https://api.example.com/v1",
            ),
            required: true,
          },
          {
            key: "apiKey",
            type: "string",
            label: t("API Key", "API Key"),
            description: t(
              "Stored in plaintext in ~/.codebuddy/models.json as required by CodeBuddy CLI.",
              "按 CodeBuddy CLI 格式明文写入 ~/.codebuddy/models.json。",
            ),
            defaultValue: apiKey,
            placeholder: t("sk-...", "sk-..."),
            required: true,
            secret: true,
          },
          {
            key: "vendor",
            type: "string",
            label: t("Vendor label", "供应商备注名"),
            description: t(
              "Optional vendor name (defaults to the endpoint hostname).",
              "可选，留空则使用接口域名。",
            ),
            defaultValue: vendor ?? "",
            placeholder: t("e.g. OpenRouter", "例如：OpenRouter"),
          },
          {
            key: "contextWindow",
            type: "string",
            label: t("Context window / tiers", "上下文窗口上限 / 多档位"),
            description: t(
              "Optional. One size (e.g. 200K) sets maxInputTokens; comma-separated sizes (e.g. 128K, 200K, 400K) enable selectable tiers.",
              "可选，留空不写入。单个值（如 200K）仅设上限；多个逗号分隔值（如 128K, 200K, 400K）启用多档切换。",
            ),
            defaultValue: contextDefault,
            placeholder: t("128K, 200K, 400K", "128K, 200K, 400K"),
          },
          {
            key: "maxOutputTokens",
            type: "number",
            label: t("Max output tokens", "最大输出 token"),
            placeholder: t("Optional, e.g. 8192", "留空使用默认，如 8192"),
            ...(typeof maxOutputTokens === "number" && maxOutputTokens > 0
              ? { defaultValue: maxOutputTokens }
              : {}),
            integer: true,
            min: 1,
          },
          {
            key: "supportsToolCall",
            type: "boolean",
            label: t("Supports tool calls", "支持工具调用"),
            defaultValue: supportsToolCall !== false,
          },
          {
            key: "supportsImages",
            type: "boolean",
            label: t("Supports images", "支持图片输入"),
            defaultValue: supportsImages !== false,
          },
          {
            key: "supportsReasoning",
            type: "boolean",
            label: t("Supports reasoning", "支持深度思考"),
            description: t(
              "When turned off, reasoning effort options below are ignored on save.",
              "关闭时，保存会自动忽略下面的推理档位设置。",
            ),
            defaultValue: supportsReasoning !== false,
          },
          ...buildEffortToggleFields(
            Array.isArray(supportedEfforts)
              ? supportedEfforts
              : [...VALID_REASONING_EFFORTS],
          ),
          {
            key: "defaultEffort",
            type: "enum",
            label: t("Default reasoning effort", "默认深度思考档位"),
            options: DEFAULT_EFFORT_ENUM_OPTIONS,
            defaultValue: defaultEffort ?? "default",
          },
        ],
      });
      if (!values) {
        return { ok: false, message: t("Cancelled.", "已取消。") };
      }
      url = typeof values.url === "string" ? values.url.trim() : "";
      apiKey = typeof values.apiKey === "string" ? values.apiKey.trim() : "";
      modelsRaw = typeof values.models === "string" ? values.models.trim() : "";
      vendor =
        typeof values.vendor === "string" && values.vendor.trim()
          ? values.vendor.trim()
          : null;
      const ctxText =
        typeof values.contextWindow === "string"
          ? values.contextWindow.trim()
          : "";
      if (ctxText) {
        const spec = parseContextWindowSpec(ctxText);
        maxInputTokens = spec.maxInputTokens;
        supportedLengths = spec.supportedLengths;
      }
      if (
        typeof values.maxOutputTokens === "number" &&
        Number.isSafeInteger(values.maxOutputTokens) &&
        values.maxOutputTokens > 0
      ) {
        maxOutputTokens = values.maxOutputTokens;
      }
      if (typeof values.supportsToolCall === "boolean") {
        supportsToolCall = values.supportsToolCall;
      }
      if (typeof values.supportsImages === "boolean") {
        supportsImages = values.supportsImages;
      }
      if (typeof values.supportsReasoning === "boolean") {
        supportsReasoning = values.supportsReasoning;
      }
      if (values.supportsReasoning === false) {
        supportedEfforts = undefined;
        defaultEffort = undefined;
      } else {
        const pickedEfforts = collectEffortToggles(values);
        supportedEfforts = pickedEfforts.length > 0 ? pickedEfforts : undefined;
        defaultEffort =
          typeof values.defaultEffort === "string" &&
          values.defaultEffort !== "default"
            ? normalizeReasoningEffort(values.defaultEffort) ?? undefined
            : undefined;
      }
    } else if (!host.promptInput) {
      return {
        ok: false,
        message: t(
          "Interactive input is unavailable in this environment.",
          "当前环境不支持交互式输入。",
        ),
      };
    } else {
      if (!url) {
        const urlInput = await host.promptInput({
          title: t("Custom Provider Endpoint", "自定义 Provider 接口地址"),
          message: t(
            "Enter an OpenAI-compatible URL (e.g. https://api.openai.com/v1 or full /v1/chat/completions).",
            "请输入 OpenAI 兼容接口地址（如 https://api.openai.com/v1，会自动补全 /chat/completions）。",
          ),
          placeholder: t(
            "https://api.example.com/v1",
            "https://api.example.com/v1",
          ),
          confirmLabel: t("Continue", "继续"),
          cancelLabel: t("Cancel", "取消"),
          secret: false,
        });
        url = urlInput?.trim() ?? "";
        if (!url) return { ok: false, message: t("Cancelled.", "已取消。") };
      }

      if (!apiKey) {
        const keyInput = await host.promptInput({
          title: t("Custom Provider API Key", "自定义 Provider API Key"),
          message: t(
            "Written to ~/.codebuddy/models.json (required by CodeBuddy CLI format) and synced to every OAuth slot so local CLI and all accounts share it.",
            "按 CodeBuddy CLI 原生格式写入本机 ~/.codebuddy/models.json（需明文存储 apiKey），并自动同步到所有 OAuth 账号槽位，终端 CLI 也可共用。",
          ),
          placeholder: t("sk-...", "sk-..."),
          confirmLabel: t("Continue", "继续"),
          cancelLabel: t("Cancel", "取消"),
          secret: true,
        });
        apiKey = keyInput?.trim() ?? "";
        if (!apiKey) return { ok: false, message: t("Cancelled.", "已取消。") };
      }

      if (!modelsRaw || (Array.isArray(modelsRaw) && modelsRaw.length === 0)) {
        const modelsInput = await host.promptInput({
          title: t("Custom Model ID(s)", "自定义模型 ID"),
          message: t(
            "Enter one or more model IDs separated by commas (e.g. gpt-4o, deepseek-chat).",
            "输入一个或多个模型 ID，用逗号分隔（例如：gpt-4o, deepseek-chat）。",
          ),
          placeholder: t("gpt-4o, claude-3.7-sonnet", "gpt-4o, deepseek-chat"),
          confirmLabel: t("Continue", "继续"),
          cancelLabel: t("Cancel", "取消"),
          secret: false,
        });
        modelsRaw = modelsInput?.trim() ?? "";
        if (!modelsRaw) return { ok: false, message: t("Cancelled.", "已取消。") };
      }

      if (!vendor) {
        const labelInput = await host.promptInput({
          title: t("Provider Vendor / Label", "供应商备注名称"),
          message: t(
            "Optional vendor name stored in ~/.codebuddy/models.json.",
            "可选：供应商备注名（留空则使用接口域名）。",
          ),
          placeholder: t("e.g. OpenRouter", "例如：OpenRouter"),
          confirmLabel: t("Save", "保存"),
          cancelLabel: t("Skip", "跳过"),
          secret: false,
        });
        vendor = labelInput?.trim() || null;
      }
    }
  }

  const res = upsertCustomModelsInUserFile(host, {
    url,
    apiKey,
    models: modelsRaw,
    vendor,
    maxInputTokens,
    maxOutputTokens,
    supportedLengths,
    supportedEfforts,
    defaultEffort,
    supportsToolCall,
    supportsImages,
    supportsReasoning,
  });
  const totalTouched = res.added.length + res.updated.length;
  return {
    ok: true,
    message: t(
      `Saved ${totalTouched} custom model(s) to ~/.codebuddy/models.json (${res.added.length} added, ${res.updated.length} updated) and synced all OAuth slots.`,
      `已写入 ${totalTouched} 个自定义模型到 ~/.codebuddy/models.json（新增 ${res.added.length}，更新 ${res.updated.length}），并已同步到所有 OAuth 账号槽位。`,
    ),
    refreshStatus: true,
    refreshModels: true,
  };
}

interface CheckinCardItem {
  slotId: string;
  slotLabel: string;
  isActive: boolean;
  editionLabel: string | null;
  checkin: CheckinStatus | null;
  error: string | null;
}

function buildAccountRowLabel(item: CheckinCardItem) {
  const enParts = [
    item.slotLabel,
    item.editionLabel,
    item.isActive ? "Active" : null,
  ].filter(Boolean);
  const zhParts = [
    item.slotLabel,
    item.editionLabel,
    item.isActive ? "当前" : null,
  ].filter(Boolean);
  return t(enParts.join(" · "), zhParts.join(" · "));
}

function buildMergedCheckinCard(items: CheckinCardItem[]) {
  if (items.length === 0) return null;

  const activeItems = items.filter((item) => item.checkin?.active === true);
  const errorItems = items.filter((item) => item.checkin === null);
  const inactiveItems = items.filter(
    (item) => item.checkin !== null && item.checkin.active !== true,
  );

  const pendingCount = activeItems.filter(
    (item) => item.checkin?.todayCheckedIn !== true,
  ).length;
  const checkedInCount = activeItems.length - pendingCount;

  const theme =
    activeItems.find((item) => item.checkin?.themeName)?.checkin?.themeName ??
    null;
  const title = theme ? { en: theme, zh: theme } : t("Daily check-in", "每日签到");

  const earliestEnd =
    activeItems
      .map((item) => item.checkin?.endTime)
      .filter((v): v is string => Boolean(v))
      .sort()[0] ?? null;

  const subtitleEn: string[] = [];
  const subtitleZh: string[] = [];
  if (activeItems.length > 0) {
    subtitleEn.push(`${checkedInCount}/${activeItems.length} checked in`);
    subtitleZh.push(`已签 ${checkedInCount}/${activeItems.length}`);
  }
  if (earliestEnd) {
    const endDate = earliestEnd.slice(0, 10);
    subtitleEn.push(`Ends ${endDate}`);
    subtitleZh.push(`截止 ${endDate}`);
  }
  if (inactiveItems.length > 0) {
    if (activeItems.length === 0 && errorItems.length === 0) {
      const names = inactiveItems.map((i) => i.slotLabel).join(", ");
      subtitleEn.push(
        `${inactiveItems.length} account(s) without active event (${names})`,
      );
      subtitleZh.push(
        `已折叠 ${inactiveItems.length} 个暂无活动账号（${names}）`,
      );
    } else {
      subtitleEn.push(`${inactiveItems.length} inactive folded`);
      subtitleZh.push(`已折叠 ${inactiveItems.length} 个无活动账号`);
    }
  }

  const badge =
    pendingCount > 0
      ? {
          label: t(`${pendingCount} available`, `${pendingCount} 个待签`),
          tone: "accent" as const,
        }
      : activeItems.length > 0
        ? {
            label: t("All checked in", "今日已全部签到"),
            tone: "success" as const,
          }
        : errorItems.length > 0
          ? {
              label: t("Unavailable", "查询失败"),
              tone: "warning" as const,
            }
          : {
              label: t("No activity", "暂无活动"),
              tone: "neutral" as const,
            };

  const singlePendingInline = activeItems.length === 1 && pendingCount === 1;

  const rows = [
    ...activeItems.map((item) => {
      const ci = item.checkin!;
      const checkedIn = ci.todayCheckedIn === true;
      const valueEnParts: string[] = [];
      const valueZhParts: string[] = [];
      if (!checkedIn && ci.dailyCredit !== null) {
        const reward = formatCreditsLabel(ci.dailyCredit);
        valueEnParts.push(`+${reward} today`);
        valueZhParts.push(`今日 +${reward}`);
      }
      valueEnParts.push(`${ci.streakDays}d streak`);
      valueZhParts.push(`连签 ${ci.streakDays} 天`);
      valueEnParts.push(`${formatCreditsLabel(ci.totalCredits)} Credits`);
      valueZhParts.push(`累计 ${formatCreditsLabel(ci.totalCredits)} Credits`);
      return {
        label: buildAccountRowLabel(item),
        value: t(valueEnParts.join(" · "), valueZhParts.join(" · ")),
        badge: checkedIn
          ? { label: t("Checked in", "已签"), tone: "success" as const }
          : { label: t("Available", "待签"), tone: "accent" as const },
        ...(!checkedIn
          ? {
              action: {
                id: singlePendingInline
                  ? "dailyCheckin"
                  : `dailyCheckin:${item.slotId}`,
                icon: "sparkles",
                style: "primary" as const,
                label: t("Check in", "签到"),
              },
            }
          : {}),
      };
    }),
    ...errorItems.map((item) => ({
      label: buildAccountRowLabel(item),
      value: item.error
        ? { en: item.error, zh: item.error }
        : t("Could not load check-in status.", "暂时无法获取签到状态。"),
      badge: { label: t("Error", "异常"), tone: "warning" as const },
    })),
  ];

  const actions = singlePendingInline
    ? []
    : [
        {
          id: "dailyCheckin",
          icon: "sparkles",
          style: pendingCount > 0 ? ("primary" as const) : ("default" as const),
          disabled: pendingCount === 0,
          label:
            pendingCount > 1
              ? t("Check in all", "一键全部签到")
              : pendingCount === 1
                ? t("Daily check-in", "每日签到")
                : activeItems.length > 0
                  ? t("Checked in today", "今日已签到")
                  : t("No active event", "暂无签到活动"),
        },
      ];

  return {
    id: "checkin",
    title,
    ...(subtitleEn.length > 0
      ? { subtitle: t(subtitleEn.join(" · "), subtitleZh.join(" · ")) }
      : {}),
    badge,
    rows,
    actions,
  };
}

export async function runDailyCheckinFlow(
  host: ExtendedHost,
  signal: AbortSignal,
  accountId?: string | null,
) {
  const store = accountStoreFor(host);
  const targetSlots = accountId
    ? [store.find(accountId)].filter((a) => a !== undefined)
    : store.accounts.filter((a) => a.kind === "oauth" && a.enabled);

  if (targetSlots.length === 0) {
    return {
      ok: false,
      message: accountId
        ? t("Account not found.", "未找到对应账号。")
        : t(
            "Sign in with browser OAuth first.",
            "请先通过浏览器 OAuth 登录账号。",
          ),
    };
  }

  // Single-account check-in (per-card button)
  if (targetSlots.length === 1) {
    const target = targetSlots[0];
    if (target.kind !== "oauth") {
      return {
        ok: false,
        message: t(
          "Daily check-in is only supported for OAuth accounts.",
          "每日签到仅支持 OAuth 账号。",
        ),
      };
    }
    const res = await performDailyCheckin(
      store.slotAuthFile(target.id),
      target.environment,
      signal,
    );
    if (!res.ok) {
      return {
        ok: false,
        message:
          res.error ||
          t(
            `Daily check-in failed for ${target.label}.`,
            `${target.label} 每日签到失败，请稍后重试。`,
          ),
        refreshStatus: true,
      };
    }
    if (res.status) {
      store.updateSlotCheckin(target.id, {
        active: res.status.active,
        todayCheckedIn: res.status.todayCheckedIn,
      });
    }
    if (res.outcome === "no-activity") {
      host.reportAccountsUpdated?.(store.toSnapshot());
      return {
        ok: true,
        message: t(
          `${target.label}: no active daily check-in activity.`,
          `${target.label}：当前没有进行中的签到活动。`,
        ),
        refreshStatus: true,
        accounts: store.toSnapshot(),
      };
    }
    if (res.outcome === "already") {
      const streak = res.status?.streakDays ?? 0;
      host.reportAccountsUpdated?.(store.toSnapshot());
      return {
        ok: true,
        message: t(
          `${target.label}: already checked in today (${streak}-day streak).`,
          `${target.label}：今日已签到（连签 ${streak} 天）。`,
        ),
        refreshStatus: true,
        accounts: store.toSnapshot(),
      };
    }
    const q = await fetchQuotaForAuthFile(
      store.slotAuthFile(target.id),
      target.environment,
      signal,
    );
    if (q.ok && q.summary) {
      store.updateSlotQuota(target.id, {
        quotaGroups: q.summary.groups,
        remainingCredits: q.summary.remaining,
        signedOut: false,
        error: null,
      });
      if (store.activeAccountId === target.id) {
        publishActiveQuota(host, store);
      }
      host.reportAccountsUpdated?.(store.toSnapshot());
    }
    const streak = res.status?.streakDays ?? 0;
    return {
      ok: true,
      message: t(
        `${target.label}: checked in +${formatCreditsLabel(res.claimedAmount)} Credits (${streak}-day streak).`,
        `${target.label}：签到成功 +${formatCreditsLabel(res.claimedAmount)} Credits（连签 ${streak} 天）。`,
      ),
      refreshStatus: true,
      refreshQuota: store.activeAccountId === target.id,
      accounts: store.toSnapshot(),
    };
  }

  // Batch check-in across all enabled OAuth accounts (top-level action)
  let checkedInCount = 0;
  let alreadyCount = 0;
  let failedCount = 0;
  let totalClaimed = 0;
  for (const target of targetSlots) {
    if (signal.aborted) break;
    const res = await performDailyCheckin(
      store.slotAuthFile(target.id),
      target.environment,
      signal,
    );
    if (!res.ok) {
      failedCount++;
      continue;
    }
    if (res.status) {
      store.updateSlotCheckin(target.id, {
        active: res.status.active,
        todayCheckedIn: res.status.todayCheckedIn,
      });
    }
    if (res.outcome === "checked-in") {
      checkedInCount++;
      totalClaimed += res.claimedAmount;
      const q = await fetchQuotaForAuthFile(
        store.slotAuthFile(target.id),
        target.environment,
        signal,
      );
      if (q.ok && q.summary) {
        store.updateSlotQuota(target.id, {
          quotaGroups: q.summary.groups,
          remainingCredits: q.summary.remaining,
          signedOut: false,
          error: null,
        });
      }
    } else if (res.outcome === "already") {
      alreadyCount++;
    }
  }
  publishActiveQuota(host, store);
  const snapshot = store.toSnapshot();
  host.reportAccountsUpdated?.(snapshot);
  return {
    ok: failedCount === 0 || checkedInCount > 0 || alreadyCount > 0,
    message: t(
      `Check-in complete: ${checkedInCount} claimed (+${formatCreditsLabel(totalClaimed)} Credits), ${alreadyCount} already checked in, ${failedCount} failed.`,
      `批量签到完成：成功 ${checkedInCount} 个（+${formatCreditsLabel(totalClaimed)} Credits），已签 ${alreadyCount} 个，失败 ${failedCount} 个。`,
    ),
    refreshStatus: true,
    refreshQuota: true,
    accounts: snapshot,
  };
}

export function isAutoClaimTravelEnabled(host: HostLike): boolean {
  return host.config.autoClaimTravel !== false;
}

export function isAutoDepartTravelEnabled(host: HostLike): boolean {
  return host.config.autoDepartTravel === true;
}

function syncTravelStatusToSlot(
  store: ReturnType<typeof accountStoreFor>,
  slotId: string,
  status: TravelStatus,
): void {
  store.updateSlotTravel(slotId, {
    available: status.available,
    hasBuddy: status.hasBuddy,
    buddyName: status.buddyName,
    state: status.state,
    locationName: status.locationName,
    arriveAt: status.arriveAt > 0 ? status.arriveAt : null,
    rewardType: status.rewardAmount > 0 ? status.rewardType : null,
    rewardAmount: status.rewardAmount > 0 ? status.rewardAmount : null,
    dailyLimitReached: status.dailyLimitReached,
  });
}

interface TravelCardItem {
  slotId: string;
  slotLabel: string;
  isActive: boolean;
  editionLabel: string | null;
  travel: TravelStatus | null;
  error: string | null;
}

function buildMergedTravelCard(items: TravelCardItem[], host: ExtendedHost) {
  if (items.length === 0) return null;

  const eligibleItems = items.filter(
    (item) => item.travel?.available === true && item.travel.hasBuddy === true,
  );
  const noBuddyItems = items.filter(
    (item) => item.travel?.available === true && item.travel.hasBuddy === false,
  );
  const unavailableItems = items.filter(
    (item) => item.travel !== null && item.travel.available === false,
  );
  const errorItems = items.filter((item) => item.travel === null);

  // Hide card completely when no account supports cat travel (e.g. overseas-only setup)
  if (
    eligibleItems.length === 0 &&
    noBuddyItems.length === 0 &&
    errorItems.length === 0
  ) {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const stateOf = (tr: TravelStatus) =>
    effectiveTravelState(tr.state, tr.arriveAt, Math.max(nowSec, tr.serverNow));

  const claimableItems = eligibleItems.filter(
    (i) => stateOf(i.travel!) === "arrived",
  );
  const departableItems = eligibleItems.filter(
    (i) => stateOf(i.travel!) === "idle" && !i.travel!.dailyLimitReached,
  );
  const travelingItems = eligibleItems.filter(
    (i) => stateOf(i.travel!) === "traveling",
  );
  const doneItems = eligibleItems.filter(
    (i) => stateOf(i.travel!) === "idle" && i.travel!.dailyLimitReached,
  );

  const autoClaim = isAutoClaimTravelEnabled(host);
  const autoDepart = isAutoDepartTravelEnabled(host);

  const subtitleEn: string[] = [];
  const subtitleZh: string[] = [];
  if (autoClaim) {
    subtitleEn.push("Auto-claim on");
    subtitleZh.push("到点自动领奖开");
  } else {
    subtitleEn.push("Auto-claim off");
    subtitleZh.push("到点自动领奖关");
  }
  if (autoDepart) {
    subtitleEn.push("Daily auto-depart on");
    subtitleZh.push("每日自动派出开");
  }
  if (noBuddyItems.length > 0 && eligibleItems.length > 0) {
    const names = noBuddyItems.map((i) => i.slotLabel).join(", ");
    subtitleEn.push(`${noBuddyItems.length} without Buddy (${names})`);
    subtitleZh.push(`已折叠 ${noBuddyItems.length} 个未领养 Buddy 账号（${names}）`);
  }
  if (unavailableItems.length > 0) {
    subtitleEn.push(`${unavailableItems.length} unavailable folded`);
    subtitleZh.push(`已折叠 ${unavailableItems.length} 个无活动账号`);
  }

  const badge =
    claimableItems.length > 0
      ? {
          label: t(
            `${claimableItems.length} ready to claim`,
            `${claimableItems.length} 个待领奖`,
          ),
          tone: "accent" as const,
        }
      : departableItems.length > 0
        ? {
            label: t(
              `${departableItems.length} ready to send`,
              `${departableItems.length} 个可派出`,
            ),
            tone: "accent" as const,
          }
        : travelingItems.length > 0
          ? {
              label: t("Traveling", "旅行中"),
              tone: "info" as const,
            }
          : eligibleItems.length > 0 && doneItems.length === eligibleItems.length
            ? {
                label: t("Done today", "今日已完成"),
                tone: "success" as const,
              }
            : noBuddyItems.length > 0
              ? {
                  label: t("No Buddy", "未领养 Buddy"),
                  tone: "neutral" as const,
                }
              : {
                  label: t("Unavailable", "查询失败"),
                  tone: "warning" as const,
                };

  const rows: Array<Record<string, unknown>> = [
    ...eligibleItems.map((item) => {
      const tr = item.travel!;
      const st = stateOf(tr);
      const rowLabel = buildAccountRowLabel({
        slotId: item.slotId,
        slotLabel: item.slotLabel,
        isActive: item.isActive,
        editionLabel: item.editionLabel,
        checkin: null,
        error: null,
      });

      if (st === "arrived") {
        const enParts = [
          tr.buddyName,
          tr.locationName,
          "Arrived",
          tr.rewardAmount > 0
            ? `Claim ${formatTravelReward(tr.rewardType, tr.rewardAmount, false)}`
            : null,
        ].filter(Boolean);
        const zhParts = [
          tr.buddyName,
          tr.locationName,
          "已到达",
          tr.rewardAmount > 0
            ? `可领 ${formatTravelReward(tr.rewardType, tr.rewardAmount, true)}`
            : null,
        ].filter(Boolean);
        return {
          label: rowLabel,
          value: t(enParts.join(" · "), zhParts.join(" · ")),
          badge: { label: t("Ready", "待领奖"), tone: "accent" as const },
          action: {
            id: `catTravelClaim:${item.slotId}`,
            icon: "sparkles",
            style: "primary" as const,
            label: t("Claim", "领取奖励"),
          },
        };
      }

      if (st === "traveling") {
        const baseNow = Math.max(nowSec, tr.serverNow);
        const leftSec = Math.max(0, tr.arriveAt - baseNow);
        const eta = formatClockTime(tr.arriveAt);
        const enParts = [
          tr.buddyName,
          tr.locationName,
          tr.arriveAt > 0
            ? `ETA ${eta} (${formatRemainingDuration(leftSec, false)} left)`
            : "Traveling",
          tr.rewardAmount > 0
            ? `Locked ${formatTravelReward(tr.rewardType, tr.rewardAmount, false)}`
            : null,
        ].filter(Boolean);
        const zhParts = [
          tr.buddyName,
          tr.locationName,
          tr.arriveAt > 0
            ? `预计 ${eta} 到达（剩余 ${formatRemainingDuration(leftSec, true)}）`
            : "旅行中",
          tr.rewardAmount > 0
            ? `锁定 ${formatTravelReward(tr.rewardType, tr.rewardAmount, true)}`
            : null,
        ].filter(Boolean);
        return {
          label: rowLabel,
          value: t(enParts.join(" · "), zhParts.join(" · ")),
          badge: { label: t("Traveling", "旅行中"), tone: "info" as const },
        };
      }

      if (tr.dailyLimitReached) {
        const enParts = [tr.buddyName, "Completed today"].filter(Boolean);
        const zhParts = [tr.buddyName, "今日旅行已完成"].filter(Boolean);
        return {
          label: rowLabel,
          value: t(enParts.join(" · "), zhParts.join(" · ")),
          badge: { label: t("Done", "已完成"), tone: "success" as const },
        };
      }

      const best = pickBestTravelLocation(tr.locations);
      const enParts = [
        tr.buddyName,
        best
          ? `Ready to send (e.g. ${best.name}, ${best.durationHoursMin}-${best.durationHoursMax}h)`
          : "Ready to send (1-4h, 5-10 Credits)",
      ].filter(Boolean);
      const zhParts = [
        tr.buddyName,
        best
          ? `今日可派出（推荐：${best.name}，${best.durationHoursMin}~${best.durationHoursMax}h）`
          : "今日可派出（1~4h，5~10 积分）",
      ].filter(Boolean);
      return {
        label: rowLabel,
        value: t(enParts.join(" · "), zhParts.join(" · ")),
        badge: { label: t("Ready", "可派出"), tone: "accent" as const },
        action: {
          id: `catTravelDepart:${item.slotId}`,
          icon: "sparkles",
          style: "primary" as const,
          label: t("Send", "派出旅行"),
        },
      };
    }),
    ...(eligibleItems.length === 0
      ? noBuddyItems.map((item) => ({
          label: buildAccountRowLabel({
            slotId: item.slotId,
            slotLabel: item.slotLabel,
            isActive: item.isActive,
            editionLabel: item.editionLabel,
            checkin: null,
            error: null,
          }),
          value: t(
            "No Buddy adopted yet. Open WorkBuddy Growth Center to unlock your first Buddy.",
            "尚未领养 Buddy，请先前往 WorkBuddy 成长中心开启盲盒领养猫猫。",
          ),
          badge: { label: t("No Buddy", "未领养"), tone: "neutral" as const },
        }))
      : []),
    ...errorItems.map((item) => ({
      label: buildAccountRowLabel({
        slotId: item.slotId,
        slotLabel: item.slotLabel,
        isActive: item.isActive,
        editionLabel: item.editionLabel,
        checkin: null,
        error: null,
      }),
      value: item.error
        ? { en: item.error, zh: item.error }
        : t("Could not load cat travel status.", "暂时无法获取猫猫旅行状态。"),
      badge: { label: t("Error", "异常"), tone: "warning" as const },
    })),
  ];

  const actions: Array<Record<string, unknown>> = [];
  if (claimableItems.length > 1) {
    actions.push({
      id: "catTravelClaim",
      icon: "sparkles",
      style: "primary" as const,
      label: t("Claim all rewards", "一键领取全部奖励"),
    });
  }
  if (departableItems.length > 1) {
    actions.push({
      id: "catTravelDepart",
      icon: "sparkles",
      style: claimableItems.length > 0 ? ("default" as const) : ("primary" as const),
      label: t("Send all", "一键派出全部"),
    });
  }
  if (
    actions.length === 0 &&
    claimableItems.length === 0 &&
    departableItems.length === 0 &&
    eligibleItems.length > 0
  ) {
    actions.push(
      travelingItems.length > 0
        ? {
            id: "catTravel",
            icon: "refresh",
            style: "default" as const,
            label: t("Refresh travel", "刷新旅行进度"),
          }
        : {
            id: "catTravel",
            icon: "sparkles",
            style: "default" as const,
            disabled: true,
            label: t("Done for today", "今日旅行已完成"),
          },
    );
  }

  return {
    id: "catTravel",
    title: t("Cat travel", "猫猫旅行"),
    ...(subtitleEn.length > 0
      ? { subtitle: t(subtitleEn.join(" · "), subtitleZh.join(" · ")) }
      : {}),
    badge,
    rows,
    actions,
  };
}

async function promptTravelLocation(
  host: ExtendedHost,
  locations: TravelLocation[],
  opts?: { slotLabel?: string | null; buddyName?: string | null },
): Promise<{ cancelled: boolean; locationId: number | null }> {
  if (locations.length === 0) {
    return { cancelled: false, locationId: null };
  }
  const best = pickBestTravelLocation(locations);
  const sorted = [...locations].sort((a, b) => a.sort - b.sort || a.id - b.id);
  const targetTitleEn = opts?.buddyName
    ? `Send ${opts.buddyName} on a trip`
    : opts?.slotLabel
      ? `Send cat to travel (${opts.slotLabel})`
      : "Choose cat travel destination";
  const targetTitleZh = opts?.buddyName
    ? `派「${opts.buddyName}」去旅行`
    : opts?.slotLabel
      ? `派猫猫旅行（${opts.slotLabel}）`
      : "选择猫猫旅行地点";

  if (typeof host.promptForm === "function") {
    const options: Array<{ value: string; label: { en: string; zh: string } }> = [
      {
        value: "auto",
        label: best
          ? t(
              `Auto highest reward (${best.name})`,
              `自动选择最高奖励（当前：${best.name}）`,
            )
          : t("Auto highest reward", "自动选择最高奖励"),
      },
      ...sorted.map((loc) => ({
        value: String(loc.id),
        label: t(
          formatLocationOptionLabel(loc, false),
          formatLocationOptionLabel(loc, true),
        ),
      })),
    ];
    const values = await host.promptForm({
      title: t(targetTitleEn, targetTitleZh),
      message: t(
        "Trip lasts 1-4 hours (randomly locked by server). Rewards are auto-claimed on arrival when auto-claim is enabled.",
        "旅行时长 1~4 小时、奖励 5~10 积分（派出时由服务端随机锁定）；开启到点自动领奖后将在到达时自动领取。",
      ),
      confirmLabel: t("Send", "确定派出"),
      cancelLabel: t("Cancel", "取消"),
      fields: [
        {
          key: "locationId",
          type: "enum",
          label: t("Destination", "旅行地点"),
          options,
          defaultValue: "auto",
          required: true,
        },
      ],
    });
    if (!values) return { cancelled: true, locationId: null };
    const picked = typeof values.locationId === "string" ? values.locationId.trim() : "auto";
    if (!picked || picked === "auto") {
      return { cancelled: false, locationId: null };
    }
    const parsedId = Number(picked);
    return {
      cancelled: false,
      locationId: Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null,
    };
  }

  if (typeof host.promptInput === "function") {
    const linesEn = [
      `0 = Auto highest reward${best ? ` (${best.name})` : ""}`,
      ...sorted.map((loc, idx) => `${idx + 1} = ${formatLocationOptionLabel(loc, false)}`),
    ];
    const linesZh = [
      `0 = 自动选择最高奖励${best ? `（${best.name}）` : ""}`,
      ...sorted.map((loc, idx) => `${idx + 1} = ${formatLocationOptionLabel(loc, true)}`),
    ];
    const raw = await host.promptInput({
      title: t(targetTitleEn, targetTitleZh),
      message: t(
        `Enter destination number:\n${linesEn.join("\n")}`,
        `请输入地点编号：\n${linesZh.join("\n")}`,
      ),
      placeholder: t("0 (auto)", "0（自动选最高奖励）"),
      confirmLabel: t("Send", "确定派出"),
      cancelLabel: t("Cancel", "取消"),
      secret: false,
    });
    if (raw === null || raw === undefined) {
      return { cancelled: true, locationId: null };
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "0") {
      return { cancelled: false, locationId: null };
    }
    const idx = Number(trimmed);
    if (Number.isInteger(idx) && idx >= 1 && idx <= sorted.length) {
      return { cancelled: false, locationId: sorted[idx - 1].id };
    }
    const byId = sorted.find((l) => String(l.id) === trimmed || l.code === trimmed);
    return { cancelled: false, locationId: byId?.id ?? null };
  }

  return { cancelled: false, locationId: null };
}

async function refreshSlotQuotaAfterClaim(
  host: ExtendedHost,
  store: ReturnType<typeof accountStoreFor>,
  slot: AccountSlot,
  signal?: AbortSignal,
): Promise<void> {
  const q = await fetchQuotaForAuthFile(
    store.slotAuthFile(slot.id),
    slot.environment,
    signal,
  ).catch(() => null);
  if (q?.ok && q.summary) {
    store.updateSlotQuota(slot.id, {
      quotaGroups: q.summary.groups,
      remainingCredits: q.summary.remaining,
      signedOut: false,
      error: null,
    });
    if (store.activeAccountId === slot.id) {
      publishActiveQuota(host, store, slot.id);
    }
  }
}

export async function runCatTravelFlow(
  host: ExtendedHost,
  signal: AbortSignal,
  opts?: {
    accountId?: string | null;
    mode?: "smart" | "depart" | "claim";
    locationId?: number | null;
    skipPicker?: boolean;
  },
) {
  const store = accountStoreFor(host);
  const mode = opts?.mode ?? "smart";
  const accountId = opts?.accountId?.trim() || null;
  const targetSlots = accountId
    ? [store.find(accountId)].filter((a): a is AccountSlot => a !== undefined)
    : store.accounts.filter((a) => a.kind === "oauth" && a.enabled);

  if (targetSlots.length === 0) {
    return {
      ok: false,
      message: accountId
        ? t("Account not found.", "未找到对应账号。")
        : t(
            "Sign in with browser OAuth first.",
            "请先通过浏览器 OAuth 登录账号。",
          ),
    };
  }

  // Single-account flow
  if (targetSlots.length === 1) {
    const target = targetSlots[0];
    if (target.kind !== "oauth") {
      return {
        ok: false,
        message: t(
          "Cat travel is only supported for OAuth accounts.",
          "猫猫旅行仅支持 OAuth 账号。",
        ),
      };
    }

    const snap = await fetchTravelSnapshot(
      store.slotAuthFile(target.id),
      target.environment,
      signal,
    );
    if (!snap.ok || !snap.status) {
      if (snap.signedOut) {
        store.updateSlotQuota(target.id, {
          signedOut: true,
          error: snap.error,
        });
      }
      return {
        ok: false,
        message:
          snap.error ||
          t(
            `Could not query cat travel for ${target.label}.`,
            `无法获取 ${target.label} 的猫猫旅行状态。`,
          ),
        refreshStatus: true,
      };
    }
    syncTravelStatusToSlot(store, target.id, snap.status);
    const st = snap.status;

    if (!st.available) {
      host.reportAccountsUpdated?.(store.toSnapshot());
      return {
        ok: true,
        message: t(
          `${target.label}: cat travel activity is not available for this edition.`,
          `${target.label}：当前版本暂无猫猫旅行活动。`,
        ),
        refreshStatus: true,
        accounts: store.toSnapshot(),
      };
    }
    if (!st.hasBuddy) {
      host.reportAccountsUpdated?.(store.toSnapshot());
      return {
        ok: false,
        message: t(
          `${target.label}: no Buddy adopted yet. Open WorkBuddy Growth Center to unlock a Buddy first.`,
          `${target.label}：尚未领养 Buddy，请先前往 WorkBuddy 成长中心开启盲盒领养猫猫。`,
        ),
        refreshStatus: true,
        accounts: store.toSnapshot(),
      };
    }

    const effective = effectiveTravelState(st.state, st.arriveAt, st.serverNow);

    // Handle claim (either explicit claim mode, or smart/depart when already arrived)
    if (mode === "claim" || (effective === "arrived" && mode === "smart")) {
      const claimRes = await claimCatTravel(
        store.slotAuthFile(target.id),
        target.environment,
        signal,
      );
      if (!claimRes.ok) {
        if (claimRes.signedOut) {
          store.updateSlotQuota(target.id, {
            signedOut: true,
            error: claimRes.error,
          });
        }
        return {
          ok: false,
          message:
            claimRes.error ||
            t(
              `${target.label}: failed to claim travel reward.`,
              `${target.label}：领取猫猫旅行奖励失败。`,
            ),
          refreshStatus: true,
        };
      }
      if (claimRes.status) {
        syncTravelStatusToSlot(store, target.id, claimRes.status);
      }
      if (claimRes.outcome === "claimed") {
        await refreshSlotQuotaAfterClaim(host, store, target, signal);
        const snapshot = store.toSnapshot();
        host.reportAccountsUpdated?.(snapshot);
        ensureTravelScheduler(host);
        return {
          ok: true,
          message: t(
            `${target.label}: claimed travel reward ${formatTravelReward(claimRes.rewardType, claimRes.rewardAmount, false)}.`,
            `${target.label}：猫猫旅行领奖成功 ${formatTravelReward(claimRes.rewardType, claimRes.rewardAmount, true)}。`,
          ),
          refreshStatus: true,
          refreshQuota: store.activeAccountId === target.id,
          accounts: snapshot,
        };
      }
      if (claimRes.outcome === "not-arrived") {
        ensureTravelScheduler(host);
        const eta = formatClockTime(claimRes.status?.arriveAt ?? st.arriveAt);
        const left = Math.max(
          0,
          (claimRes.status?.arriveAt ?? st.arriveAt) -
            (claimRes.status?.serverNow ?? st.serverNow),
        );
        return {
          ok: true,
          message: t(
            `${target.label}: Buddy is still traveling (ETA ${eta}, ${formatRemainingDuration(left, false)} left).`,
            `${target.label}：猫猫仍在旅行中（预计 ${eta} 到达，剩余 ${formatRemainingDuration(left, true)}）。`,
          ),
          refreshStatus: true,
          accounts: store.toSnapshot(),
        };
      }
      return {
        ok: true,
        message: t(
          `${target.label}: no unclaimed cat travel reward.`,
          `${target.label}：当前没有可领取的旅行奖励。`,
        ),
        refreshStatus: true,
        accounts: store.toSnapshot(),
      };
    }

    // If mode === "depart" but previous trip arrived and is unclaimed, claim it first then check if today can still depart
    if (effective === "arrived" && mode === "depart") {
      const claimRes = await claimCatTravel(
        store.slotAuthFile(target.id),
        target.environment,
        signal,
      );
      if (claimRes.ok && claimRes.status) {
        syncTravelStatusToSlot(store, target.id, claimRes.status);
        if (claimRes.outcome === "claimed") {
          await refreshSlotQuotaAfterClaim(host, store, target, signal);
        }
      }
    }

    if (effective === "traveling") {
      ensureTravelScheduler(host);
      const eta = formatClockTime(st.arriveAt);
      const left = Math.max(0, st.arriveAt - st.serverNow);
      const rewardEn =
        st.rewardAmount > 0
          ? `, locked ${formatTravelReward(st.rewardType, st.rewardAmount, false)}`
          : "";
      const rewardZh =
        st.rewardAmount > 0
          ? `，锁定 ${formatTravelReward(st.rewardType, st.rewardAmount, true)}`
          : "";
      return {
        ok: true,
        message: t(
          `${target.label}: already traveling to ${st.locationName ?? "destination"} (ETA ${eta}, ${formatRemainingDuration(left, false)} left${rewardEn}).`,
          `${target.label}：猫猫正在「${st.locationName ?? "旅行地"}」旅行中（预计 ${eta} 到达，剩余 ${formatRemainingDuration(left, true)}${rewardZh}）。`,
        ),
        refreshStatus: true,
        accounts: store.toSnapshot(),
      };
    }

    if (st.dailyLimitReached) {
      host.reportAccountsUpdated?.(store.toSnapshot());
      return {
        ok: true,
        message: t(
          `${target.label}: cat travel already completed today.`,
          `${target.label}：今日猫猫旅行次数已用完。`,
        ),
        refreshStatus: true,
        accounts: store.toSnapshot(),
      };
    }

    // Depart flow (with interactive location picker unless locationId or skipPicker given)
    let chosenLocationId =
      typeof opts?.locationId === "number" && opts.locationId > 0
        ? opts.locationId
        : null;
    if (chosenLocationId === null && !opts?.skipPicker && st.locations.length > 0) {
      const picked = await promptTravelLocation(host, st.locations, {
        slotLabel: target.label,
        buddyName: st.buddyName,
      });
      if (picked.cancelled) {
        return { ok: false, message: t("Cancelled.", "已取消。") };
      }
      chosenLocationId = picked.locationId;
    }

    const dep = await departCatTravel(
      store.slotAuthFile(target.id),
      target.environment,
      { locationId: chosenLocationId, signal },
    );
    if (!dep.ok) {
      if (dep.signedOut) {
        store.updateSlotQuota(target.id, {
          signedOut: true,
          error: dep.error,
        });
      }
      return {
        ok: false,
        message:
          dep.error ||
          t(
            `${target.label}: failed to send cat on travel.`,
            `${target.label}：派出猫猫旅行失败。`,
          ),
        refreshStatus: true,
      };
    }
    if (dep.status) {
      syncTravelStatusToSlot(store, target.id, dep.status);
    }
    const snapshot = store.toSnapshot();
    host.reportAccountsUpdated?.(snapshot);
    ensureTravelScheduler(host);

    if (dep.outcome === "departed" && dep.status) {
      const locName = dep.location?.name ?? dep.status.locationName ?? "destination";
      const eta = formatClockTime(dep.status.arriveAt);
      const durPart =
        dep.status.durationHours > 0 ? `${dep.status.durationHours}h` : "1~4h";
      const rewardEn =
        dep.status.rewardAmount > 0
          ? `, locked ${formatTravelReward(dep.status.rewardType, dep.status.rewardAmount, false)}`
          : "";
      const rewardZh =
        dep.status.rewardAmount > 0
          ? `，锁定 ${formatTravelReward(dep.status.rewardType, dep.status.rewardAmount, true)}`
          : "";
      const autoHintEn = isAutoClaimTravelEnabled(host)
        ? " (auto-claim armed)"
        : "";
      const autoHintZh = isAutoClaimTravelEnabled(host)
        ? "，已安排到点自动领奖"
        : "";
      return {
        ok: true,
        message: t(
          `${target.label}: sent to ${locName} (${durPart}, ETA ${eta}${rewardEn})${autoHintEn}.`,
          `${target.label}：已派出前往「${locName}」（${durPart}，预计 ${eta} 到达${rewardZh}${autoHintZh}）。`,
        ),
        refreshStatus: true,
        accounts: snapshot,
      };
    }
    if (dep.outcome === "daily-limit") {
      return {
        ok: true,
        message: t(
          `${target.label}: daily cat travel limit already reached.`,
          `${target.label}：今日猫猫旅行次数已用完。`,
        ),
        refreshStatus: true,
        accounts: snapshot,
      };
    }
    return {
      ok: true,
      message: dep.message
        ? { en: `${target.label}: ${dep.message}`, zh: `${target.label}：${dep.message}` }
        : t(`${target.label}: travel status updated.`, `${target.label}：已更新旅行状态。`),
      refreshStatus: true,
      accounts: snapshot,
    };
  }

  // Batch multi-account flow
  const snapshots = await Promise.all(
    targetSlots.map(async (slot) => ({
      slot,
      snap: await fetchTravelSnapshot(
        store.slotAuthFile(slot.id),
        slot.environment,
        signal,
      ),
    })),
  );

  for (const { slot, snap } of snapshots) {
    if (snap.ok && snap.status) {
      syncTravelStatusToSlot(store, slot.id, snap.status);
    }
  }

  const departableEntries = snapshots.filter(({ snap }) => {
    if (!snap.ok || !snap.status || !snap.status.available || !snap.status.hasBuddy) {
      return false;
    }
    const eff = effectiveTravelState(
      snap.status.state,
      snap.status.arriveAt,
      snap.status.serverNow,
    );
    return eff === "idle" && !snap.status.dailyLimitReached;
  });

  let batchLocationId =
    typeof opts?.locationId === "number" && opts.locationId > 0
      ? opts.locationId
      : null;
  if (
    (mode === "depart" || mode === "smart") &&
    departableEntries.length > 0 &&
    batchLocationId === null &&
    !opts?.skipPicker
  ) {
    const sampleLocs = departableEntries[0]?.snap.status?.locations ?? [];
    if (sampleLocs.length > 0) {
      const picked = await promptTravelLocation(host, sampleLocs);
      if (picked.cancelled) {
        return { ok: false, message: t("Cancelled.", "已取消。") };
      }
      batchLocationId = picked.locationId;
    }
  }

  let claimedCount = 0;
  let claimedCredits = 0;
  let departedCount = 0;
  let travelingCount = 0;
  let doneCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const { slot, snap } of snapshots) {
    if (signal.aborted) break;
    if (!snap.ok || !snap.status) {
      failedCount++;
      continue;
    }
    const st = snap.status;
    if (!st.available || !st.hasBuddy) {
      skippedCount++;
      continue;
    }
    const eff = effectiveTravelState(st.state, st.arriveAt, st.serverNow);

    if (eff === "arrived" && (mode === "claim" || mode === "smart" || mode === "depart")) {
      const c = await claimCatTravel(
        store.slotAuthFile(slot.id),
        slot.environment,
        signal,
      );
      if (c.ok && c.status) {
        syncTravelStatusToSlot(store, slot.id, c.status);
      }
      if (c.ok && c.outcome === "claimed") {
        claimedCount++;
        if (c.rewardType === "credit") claimedCredits += c.rewardAmount;
        await refreshSlotQuotaAfterClaim(host, store, slot, signal);
      } else if (!c.ok) {
        failedCount++;
      }
      continue;
    }

    if (eff === "traveling") {
      travelingCount++;
      continue;
    }

    if (st.dailyLimitReached) {
      doneCount++;
      continue;
    }

    if (mode === "depart" || mode === "smart") {
      const dep = await departCatTravel(
        store.slotAuthFile(slot.id),
        slot.environment,
        { locationId: batchLocationId, signal },
      );
      if (dep.ok && dep.status) {
        syncTravelStatusToSlot(store, slot.id, dep.status);
      }
      if (dep.ok && dep.outcome === "departed") {
        departedCount++;
      } else if (dep.ok && dep.outcome === "already-traveling") {
        travelingCount++;
      } else if (dep.ok && dep.outcome === "daily-limit") {
        doneCount++;
      } else if (!dep.ok) {
        failedCount++;
      }
    }
  }

  publishActiveQuota(host, store);
  const snapshot = store.toSnapshot();
  host.reportAccountsUpdated?.(snapshot);
  ensureTravelScheduler(host);

  const enSummary: string[] = [];
  const zhSummary: string[] = [];
  if (claimedCount > 0) {
    enSummary.push(
      `${claimedCount} claimed${claimedCredits > 0 ? ` (+${formatCreditsLabel(claimedCredits)} Credits)` : ""}`,
    );
    zhSummary.push(
      `领奖 ${claimedCount} 个${claimedCredits > 0 ? `（+${formatCreditsLabel(claimedCredits)} Credits）` : ""}`,
    );
  }
  if (departedCount > 0) {
    enSummary.push(`${departedCount} departed`);
    zhSummary.push(`派出 ${departedCount} 个`);
  }
  if (travelingCount > 0) {
    enSummary.push(`${travelingCount} traveling`);
    zhSummary.push(`旅行中 ${travelingCount} 个`);
  }
  if (doneCount > 0) {
    enSummary.push(`${doneCount} already done`);
    zhSummary.push(`今日已完成 ${doneCount} 个`);
  }
  if (skippedCount > 0) {
    enSummary.push(`${skippedCount} without Buddy/event`);
    zhSummary.push(`跳过 ${skippedCount} 个（未领养或无活动）`);
  }
  if (failedCount > 0) {
    enSummary.push(`${failedCount} failed`);
    zhSummary.push(`失败 ${failedCount} 个`);
  }

  return {
    ok: failedCount === 0 || claimedCount > 0 || departedCount > 0 || travelingCount > 0 || doneCount > 0,
    message:
      enSummary.length > 0
        ? t(
            `Cat travel: ${enSummary.join(", ")}.`,
            `猫猫旅行：${zhSummary.join("，")}。`,
          )
        : t("Cat travel status synced.", "已同步猫猫旅行状态。"),
    refreshStatus: true,
    refreshQuota: claimedCount > 0,
    accounts: snapshot,
  };
}

interface TravelSchedulerInstance {
  root: string;
  host: ExtendedHost;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  startupSwept: boolean;
  retryAtBySlot: Map<string, number>;
}

const travelSchedulers = new Map<string, TravelSchedulerInstance>();
const configWatchedHosts = new WeakSet<object>();

const CLAIM_BUFFER_MS = 15_000;
const MIN_TICK_MS = 2_000;
const MAX_TICK_MS = 5 * 60_000;
const TRANSIENT_RETRY_MS = 5 * 60_000;
const DEPART_RETRY_MS = 15 * 60_000;
const CLAIM_GIVE_UP_SEC = 12 * 3600;

function computeNextTravelWakeMs(
  inst: TravelSchedulerInstance,
  store: ReturnType<typeof accountStoreFor>,
  nowMs: number,
): number | null {
  const autoClaim = isAutoClaimTravelEnabled(inst.host);
  const autoDepart = isAutoDepartTravelEnabled(inst.host);
  if (!autoClaim && !autoDepart) return null;

  const oauthSlots = store.accounts.filter(
    (a) => a.kind === "oauth" && a.enabled && a.status !== "signedOut",
  );
  if (oauthSlots.length === 0) return null;

  const today = localDateStamp(new Date(nowMs));
  let earliestMs: number | null = null;
  const consider = (tsMs: number) => {
    if (earliestMs === null || tsMs < earliestMs) {
      earliestMs = tsMs;
    }
  };

  for (const slot of oauthSlots) {
    const retryAt = inst.retryAtBySlot.get(slot.id) ?? 0;

    if (autoClaim) {
      if (slot.travelState === null && !inst.startupSwept) {
        consider(Math.max(retryAt, nowMs + MIN_TICK_MS));
      } else if (slot.travelState === "arrived") {
        consider(Math.max(retryAt, nowMs + MIN_TICK_MS));
      } else if (
        slot.travelState === "traveling" &&
        typeof slot.travelArriveAt === "number" &&
        slot.travelArriveAt > 0
      ) {
        const target = slot.travelArriveAt * 1000 + CLAIM_BUFFER_MS;
        consider(Math.max(retryAt, target));
      }
    }

    if (autoDepart) {
      if (slot.travelAvailable === false || slot.travelHasBuddy === false) {
        continue;
      }
      const needsToday =
        slot.travelDate !== today ||
        (slot.travelState === "idle" && slot.travelDailyLimitReached !== true);
      if (needsToday && slot.travelState !== "traveling") {
        consider(Math.max(retryAt, nowMs + MIN_TICK_MS));
      } else {
        // Wake up shortly after local midnight for next day's auto-depart
        const nextMidnight = new Date(nowMs);
        nextMidnight.setHours(24, 1, 0, 0);
        consider(nextMidnight.getTime());
      }
    }
  }

  if (earliestMs === null) return null;
  const delay = Math.max(MIN_TICK_MS, earliestMs - nowMs);
  return Math.min(delay, MAX_TICK_MS);
}

function scheduleTravelTick(inst: TravelSchedulerInstance, immediate = false): void {
  if (inst.timer) {
    clearTimeout(inst.timer);
    inst.timer = null;
  }
  const store = accountStoreFor(inst.host);
  const delay = immediate
    ? MIN_TICK_MS
    : computeNextTravelWakeMs(inst, store, Date.now());
  if (delay === null) return;

  inst.timer = setTimeout(() => {
    inst.timer = null;
    void runTravelSchedulerTick(inst);
  }, delay);
  if (typeof inst.timer === "object" && "unref" in inst.timer) {
    (inst.timer as NodeJS.Timeout).unref();
  }
}

async function runTravelSchedulerTick(inst: TravelSchedulerInstance): Promise<void> {
  if (inst.running) return;
  inst.running = true;
  try {
    const host = inst.host;
    const autoClaim = isAutoClaimTravelEnabled(host);
    const autoDepart = isAutoDepartTravelEnabled(host);
    if (!autoClaim && !autoDepart) return;

    const store = accountStoreFor(host);
    const oauthSlots = store.accounts.filter(
      (a) => a.kind === "oauth" && a.enabled && a.status !== "signedOut",
    );
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const today = localDateStamp(new Date(nowMs));
    let anyChanged = false;
    let anyQuotaChanged = false;

    for (const slot of oauthSlots) {
      const retryAt = inst.retryAtBySlot.get(slot.id) ?? 0;
      if (retryAt > nowMs) continue;

      const authFile = store.slotAuthFile(slot.id);
      const eff = effectiveTravelState(slot.travelState, slot.travelArriveAt, nowSec);

      // 1) Initial startup discovery if slot has never synced travel state yet
      if (slot.travelState === null && !inst.startupSwept) {
        const snap = await fetchTravelSnapshot(authFile, slot.environment).catch(
          () => null,
        );
        if (snap?.ok && snap.status) {
          syncTravelStatusToSlot(store, slot.id, snap.status);
          anyChanged = true;
        } else if (snap?.signedOut) {
          store.updateSlotQuota(slot.id, { signedOut: true, error: snap.error });
          anyChanged = true;
          continue;
        } else {
          inst.retryAtBySlot.set(slot.id, nowMs + TRANSIENT_RETRY_MS);
          continue;
        }
      }

      // Re-read updated slot fields after potential startup sync
      const freshSlot = store.find(slot.id);
      if (!freshSlot || freshSlot.status === "signedOut") continue;
      const freshEff = effectiveTravelState(
        freshSlot.travelState,
        freshSlot.travelArriveAt,
        Math.floor(Date.now() / 1000),
      );

      // 2) Auto-claim arrived travel rewards
      if (autoClaim && freshEff === "arrived") {
        const arriveAt = freshSlot.travelArriveAt ?? 0;
        if (arriveAt > 0 && nowSec > arriveAt + CLAIM_GIVE_UP_SEC) {
          // Exceeded 12h retry window; refresh once to re-sync state
          const snap = await fetchTravelSnapshot(authFile, freshSlot.environment).catch(
            () => null,
          );
          if (snap?.ok && snap.status) {
            syncTravelStatusToSlot(store, freshSlot.id, snap.status);
            anyChanged = true;
          }
          continue;
        }

        const res = await claimCatTravel(authFile, freshSlot.environment).catch(
          () => null,
        );
        if (!res) {
          inst.retryAtBySlot.set(freshSlot.id, Date.now() + TRANSIENT_RETRY_MS);
          continue;
        }
        if (res.signedOut) {
          store.updateSlotQuota(freshSlot.id, { signedOut: true, error: res.error });
          anyChanged = true;
          continue;
        }
        if (res.status) {
          syncTravelStatusToSlot(store, freshSlot.id, res.status);
          anyChanged = true;
        }
        if (res.outcome === "claimed") {
          inst.retryAtBySlot.delete(freshSlot.id);
          await refreshSlotQuotaAfterClaim(host, store, freshSlot);
          anyQuotaChanged = true;
          host.log?.(
            "info",
            `Auto-claimed cat travel reward for ${freshSlot.label}: ${formatTravelReward(res.rewardType, res.rewardAmount, false)}`,
          );
        } else if (res.outcome === "not-arrived") {
          const nextTarget =
            res.status && res.status.arriveAt > 0
              ? Math.max(Date.now() + 60_000, res.status.arriveAt * 1000 + CLAIM_BUFFER_MS)
              : Date.now() + TRANSIENT_RETRY_MS;
          inst.retryAtBySlot.set(freshSlot.id, nextTarget);
        } else if (res.outcome === "nothing-to-claim") {
          inst.retryAtBySlot.delete(freshSlot.id);
        } else if (!res.ok) {
          inst.retryAtBySlot.set(freshSlot.id, Date.now() + TRANSIENT_RETRY_MS);
          host.log?.(
            "warn",
            `Auto-claim cat travel retry scheduled for ${freshSlot.label}: ${res.error ?? "unknown error"}`,
          );
        }
      }

      // 3) Daily auto-depart when enabled
      const postClaimSlot = store.find(slot.id);
      if (
        autoDepart &&
        postClaimSlot &&
        postClaimSlot.status !== "signedOut" &&
        postClaimSlot.travelAvailable !== false &&
        postClaimSlot.travelHasBuddy !== false
      ) {
        const postEff = effectiveTravelState(
          postClaimSlot.travelState,
          postClaimSlot.travelArriveAt,
          Math.floor(Date.now() / 1000),
        );
        const needsTodayDepart =
          postClaimSlot.travelDate !== today ||
          (postEff === "idle" && postClaimSlot.travelDailyLimitReached !== true);

        if (needsTodayDepart && postEff !== "traveling" && postEff !== "arrived") {
          const dep = await departCatTravel(
            authFile,
            postClaimSlot.environment,
          ).catch(() => null);
          if (!dep) {
            inst.retryAtBySlot.set(postClaimSlot.id, Date.now() + DEPART_RETRY_MS);
            continue;
          }
          if (dep.signedOut) {
            store.updateSlotQuota(postClaimSlot.id, {
              signedOut: true,
              error: dep.error,
            });
            anyChanged = true;
            continue;
          }
          if (dep.status) {
            syncTravelStatusToSlot(store, postClaimSlot.id, dep.status);
            anyChanged = true;
          }
          if (dep.outcome === "departed" && dep.status) {
            inst.retryAtBySlot.delete(postClaimSlot.id);
            host.log?.(
              "info",
              `Auto-departed cat travel for ${postClaimSlot.label}: ${dep.location?.name ?? dep.status.locationName ?? "unknown"} (ETA ${formatClockTime(dep.status.arriveAt)})`,
            );
          } else if (
            dep.outcome === "daily-limit" ||
            dep.outcome === "no-buddy" ||
            dep.outcome === "unavailable" ||
            dep.outcome === "already-traveling"
          ) {
            inst.retryAtBySlot.delete(postClaimSlot.id);
          } else if (dep.outcome === "arrived-pending-claim" && autoClaim) {
            inst.retryAtBySlot.set(postClaimSlot.id, Date.now() + MIN_TICK_MS);
          } else if (!dep.ok) {
            inst.retryAtBySlot.set(postClaimSlot.id, Date.now() + DEPART_RETRY_MS);
            host.log?.(
              "warn",
              `Auto-depart cat travel retry scheduled for ${postClaimSlot.label}: ${dep.error ?? "unknown error"}`,
            );
          }
        }
      }
    }

    inst.startupSwept = true;

    if (anyQuotaChanged) {
      publishActiveQuota(host, store);
    }
    if (anyChanged || anyQuotaChanged) {
      host.reportAccountsUpdated?.(store.toSnapshot());
    }
  } finally {
    inst.running = false;
    scheduleTravelTick(inst, false);
  }
}

export function ensureTravelScheduler(
  host: ExtendedHost,
  opts?: { triggerNow?: boolean },
): void {
  const store = accountStoreFor(host);
  let inst = travelSchedulers.get(store.root);
  if (!inst) {
    inst = {
      root: store.root,
      host,
      timer: null,
      running: false,
      startupSwept: false,
      retryAtBySlot: new Map(),
    };
    travelSchedulers.set(store.root, inst);
  } else {
    inst.host = host;
  }

  if (typeof host.onConfigUpdated === "function" && !configWatchedHosts.has(host)) {
    configWatchedHosts.add(host);
    host.onConfigUpdated(() => {
      const current = travelSchedulers.get(store.root);
      if (!current) return;
      current.retryAtBySlot.clear();
      scheduleTravelTick(current, true);
    });
  }

  scheduleTravelTick(inst, opts?.triggerNow === true);
}

export function disposeTravelSchedulers(): void {
  for (const inst of travelSchedulers.values()) {
    if (inst.timer) {
      clearTimeout(inst.timer);
      inst.timer = null;
    }
  }
  travelSchedulers.clear();
}

export async function runAddApiKeyFlow(
  host: ExtendedHost,
  preset?: { label?: string | null; environment?: CodeBuddyEnvironment },
) {
  let apiKey = "";
  let environment: CodeBuddyEnvironment = preset?.environment ?? "";
  let label = preset?.label?.trim() || null;

  if (typeof host.promptForm === "function") {
    const values = await host.promptForm({
      title: t("Add CodeBuddy API Key", "添加 CodeBuddy API Key"),
      message: t(
        "API key is stored encrypted in the OS secret store.",
        "密钥将加密保存在系统密钥链中。",
      ),
      confirmLabel: t("Save", "保存"),
      cancelLabel: t("Cancel", "取消"),
      fields: [
        {
          key: "apiKey",
          type: "string",
          label: t("API Key", "API Key"),
          placeholder: t("Paste CODEBUDDY_API_KEY", "粘贴 CODEBUDDY_API_KEY"),
          required: true,
          secret: true,
        },
        {
          key: "environment",
          type: "enum",
          label: t("Backend edition", "后端版本"),
          options: EDITION_ENUM_OPTIONS,
          defaultValue:
            environment || normalizeEnvironment(host.config.environment) || "default",
          required: true,
        },
        {
          key: "label",
          type: "string",
          label: t("Account label", "账号备注名称"),
          description: t(
            "Optional display name for this API key slot.",
            "可选：为该 API Key 槽位设置便于区分的名称。",
          ),
          defaultValue: label ?? "",
          placeholder: t("e.g. Work China", "例如：工作-国内版"),
        },
      ],
    });
    if (!values) {
      return {
        ok: false,
        message: t("Cancelled.", "已取消。"),
      };
    }
    apiKey = typeof values.apiKey === "string" ? values.apiKey.trim() : "";
    environment = normalizeEnvironment(values.environment);
    label =
      typeof values.label === "string" && values.label.trim()
        ? values.label.trim()
        : null;
    if (!apiKey) {
      return {
        ok: false,
        message: t("Cancelled.", "已取消。"),
      };
    }
  } else {
    if (!host.promptInput) {
      return {
        ok: false,
        message: t(
          "Interactive input is unavailable in this environment.",
          "当前环境不支持交互式输入。",
        ),
      };
    }
    const secretValue = await host.promptInput({
      title: t("Add CodeBuddy API Key", "添加 CodeBuddy API Key"),
      message: t(
        "Enter your CODEBUDDY_API_KEY. It will be stored encrypted in the OS secret store.",
        "请输入 CODEBUDDY_API_KEY，密钥将加密保存在系统密钥链中。",
      ),
      placeholder: t("Paste API key", "粘贴 API Key"),
      confirmLabel: t("Save", "保存"),
      cancelLabel: t("Cancel", "取消"),
      secret: true,
    });
    apiKey = secretValue?.trim() ?? "";
    if (!apiKey) {
      return {
        ok: false,
        message: t("Cancelled.", "已取消。"),
      };
    }

    if (!environment) {
      const envRaw = await host.promptInput({
        title: t("Select Backend Edition", "选择后端版本"),
        message: t(
          "Enter edition: default (overseas), internal (China), ioa, cloudhosted, or selfhosted. Leave blank for default.",
          "输入版本：default（国际版）、internal（国内版）、ioa、cloudhosted 或 selfhosted；留空为默认。",
        ),
        placeholder: t("internal", "internal"),
        confirmLabel: t("Continue", "继续"),
        cancelLabel: t("Skip", "跳过"),
        secret: false,
      });
      environment = normalizeEnvironment(envRaw);
    }

    if (!label) {
      const labelRaw = await host.promptInput({
        title: t("Account Label", "账号备注名称"),
        message: t(
          "Optional display name for this API key slot.",
          "可选：为该 API Key 槽位设置一个便于区分的名称。",
        ),
        placeholder: t("e.g. Work China", "例如：工作-国内版"),
        confirmLabel: t("Add", "添加"),
        cancelLabel: t("Skip", "跳过"),
        secret: false,
      });
      label = labelRaw?.trim() || null;
    }
  }

  const store = accountStoreFor(host);
  const slot = await store.upsertApiKeySlot(host, {
    label,
    environment,
    apiKey,
    makeActive: true,
  });
  const snapshot = store.toSnapshot();
  host.reportAccountsUpdated?.(snapshot);
  return {
    ok: true,
    message: t(
      `Added API key account: ${slot.label}.`,
      `已添加 API Key 账号：${slot.label}。`,
    ),
    refreshStatus: true,
    refreshModels: true,
    accounts: snapshot,
  };
}

export async function runAddOAuthFlow(
  host: ExtendedHost,
  methodId: OAuthMethodId,
  signal: AbortSignal,
  opts?: { label?: string | null; environment?: CodeBuddyEnvironment },
) {
  const store = accountStoreFor(host);
  const effectiveEnv = opts?.environment || environmentForOAuthMethod(methodId);
  const stagingHome = mkdtempSync(path.join(tmpdir(), "baocode-cb-auth-"));
  try {
    host.reportActionProgress?.(
      "addOAuth",
      null,
      t(
        "Waiting for browser sign-in...",
        "正在等待浏览器完成授权登录...",
      ),
    );
    await signInCodeBuddyOAuth(host, {
      stagingHome,
      methodId,
      environment: effectiveEnv || undefined,
      signal,
    });
    const slot = store.upsertOAuthFromStaging(stagingHome, {
      label: opts?.label,
      environment: effectiveEnv,
      makeActive: true,
    });
    const snapshot = store.toSnapshot();
    host.reportAccountsUpdated?.(snapshot);
    return {
      ok: true,
      message: t(
        `Signed in with an independent session: ${slot.label}.`,
        `已完成独立会话授权：${slot.label}。`,
      ),
      refreshStatus: true,
      refreshModels: true,
      accounts: snapshot,
    };
  } finally {
    try {
      rmSync(stagingHome, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export async function runAddOAuthInteractiveFlow(
  host: ExtendedHost,
  signal: AbortSignal,
  preset?: {
    methodId?: string | null;
    environment?: CodeBuddyEnvironment;
    label?: string | null;
  },
) {
  const explicitMethod = parseOAuthMethodId(preset?.methodId);
  const presetLabel = preset?.label?.trim() || null;
  if (explicitMethod) {
    return runAddOAuthFlow(host, explicitMethod, signal, {
      label: presetLabel,
      environment: preset?.environment || environmentForOAuthMethod(explicitMethod),
    });
  }

  const defaultMethod = defaultOAuthMethodForHost(host);

  if (typeof host.promptForm === "function") {
    const values = await host.promptForm({
      title: t("Sign in with Browser", "浏览器登录新账号"),
      message: t(
        "Choose a region / login channel. Creates an independent session slot without reusing local CLI credentials.",
        "选择登录版本与通道。将创建独立会话槽位，不复用本机 CLI 凭证。",
      ),
      confirmLabel: t("Continue", "继续"),
      cancelLabel: t("Cancel", "取消"),
      fields: [
        {
          key: "method",
          type: "enum",
          label: t("Region / channel", "版本 / 登录通道"),
          defaultValue: defaultMethod,
          required: true,
          options: OAUTH_METHOD_ENUM_OPTIONS,
        },
        {
          key: "label",
          type: "string",
          label: t("Account label", "账号备注名称"),
          description: t(
            "Optional display name for the new slot.",
            "可选：为新槽位设置备注名称。",
          ),
          defaultValue: presetLabel ?? "",
          placeholder: t("e.g. Work China", "例如：工作-国内版"),
        },
      ],
    });
    if (!values) {
      return { ok: false, message: t("Cancelled.", "已取消。") };
    }
    const chosenMethod = parseOAuthMethodId(values.method) ?? defaultMethod;
    const chosenLabel =
      typeof values.label === "string" && values.label.trim()
        ? values.label.trim()
        : presetLabel;
    return runAddOAuthFlow(host, chosenMethod, signal, {
      label: chosenLabel,
      environment: environmentForOAuthMethod(chosenMethod),
    });
  }

  if (typeof host.promptInput === "function") {
    const choice = await host.promptInput({
      title: t("Sign in with Browser", "浏览器登录新账号"),
      message: t(
        "Choose a login channel:\n1 = International (Google / GitHub)\n2 = China (WeChat / Phone)\n3 = iOA Enterprise\n4 = Self-hosted",
        "请选择登录版本与通道：\n1 = 国际版（Google / GitHub）\n2 = 国内版（微信 / 手机号）\n3 = iOA 企业版\n4 = 私有化部署",
      ),
      placeholder: t("1, 2, 3 or 4", "输入 1、2、3 或 4"),
      confirmLabel: t("Continue", "继续"),
      cancelLabel: t("Cancel", "取消"),
      secret: false,
    });
    const raw = choice?.trim() ?? "";
    if (!raw) {
      return { ok: false, message: t("Cancelled.", "已取消。") };
    }
    const parsed =
      raw === "4"
        ? {
            kind: "oauth" as const,
            methodId: "selfhosted" as const,
            environment: "selfhosted" as const,
          }
        : mapMethodInput(raw);
    if (!parsed || parsed.kind !== "oauth") {
      return {
        ok: false,
        message: t(
          "Unrecognized choice. Enter 1 (International), 2 (China), 3 (iOA), or 4 (Self-hosted).",
          "未识别的选项，请输入 1（国际版）、2（国内版）、3（iOA）或 4（私有化部署）。",
        ),
      };
    }
    return runAddOAuthFlow(host, parsed.methodId, signal, {
      label: presetLabel,
      environment: parsed.environment,
    });
  }

  return runAddOAuthFlow(host, defaultMethod, signal, {
    label: presetLabel,
    environment: environmentForOAuthMethod(defaultMethod),
  });
}

export async function buildStatusPanel(host: ExtendedHost) {
  const store = accountStoreFor(host);
  store.syncOAuthHealth();

  const executable = resolveExecutable(host);
  const version = executable ? await readCliVersion(executable, host.env) : null;
  const latestVersion = latestCliVersions.get(store.root) ?? null;

  const cliCard = buildCliCard(host, executable, version, latestVersion);

  if (!executable) {
    return {
      cards: [cliCard],
      version,
      latestVersion,
      setupStage: "needsInstall",
      setupMessage: t(
        "Install CodeBuddy Code CLI to get started.",
        "请先安装 CodeBuddy Code CLI。",
      ),
    };
  }

  const resolved = await resolveEnvForAccount(host, null, false);
  const active = resolved.slot;

  const accountActions = [
    {
      id: "addOAuth",
      label: t("Sign in with Browser", "浏览器登录新账号"),
      icon: "account",
      style: active ? "default" : "primary",
    },
    {
      id: "addApiKey",
      label: t("Add API Key", "添加 API Key"),
      icon: "key",
    },
    {
      id: "refreshModels",
      label: t("Refresh models", "刷新模型"),
      icon: "refresh",
    },
  ];

  const customModelsCard = buildCustomModelsCard(host);

  if (!active) {
    const hasConfigKey = Boolean(
      host.secrets.apiKey?.trim() || host.secrets.authToken?.trim(),
    );
    if (!hasConfigKey) {
      return {
        cards: [
          cliCard,
          {
            id: "account",
            title: t("Account", "账号"),
            actions: accountActions,
            rows: [
              {
                label: t("Status", "状态"),
                value: t("Not signed in", "未登录"),
              },
              {
                label: t("Isolation", "凭证隔离"),
                value: t(
                  "Local CLI credentials are never reused",
                  "不复用本机 CLI 凭证（独立会话链）",
                ),
              },
            ],
            banner: {
              tone: "info",
              message: t(
                "Sign in via browser OAuth to create an independent session chain (so it never kicks out your local CLI or WorkBuddy app), or add an API Key slot.",
                "请通过浏览器 OAuth 登录新账号以创建独立会话链（避免与本机 CLI / WorkBuddy 桌面端互踢），或添加 API Key 槽位。",
              ),
            },
          },
          customModelsCard,
        ],
        version,
        latestVersion,
        account: null,
        setupStage: "needsSignIn",
        setupMessage: t(
          "Sign in with browser OAuth or add an API Key.",
          "请通过浏览器登录或添加 API Key。",
        ),
      };
    }

    const probe = await probeCodeBuddySession(host, {
      envPatch: resolved.envPatch,
      unsetKeys: resolved.unsetKeys,
      timeoutMs: 12000,
    });
    return {
      cards: [
        cliCard,
        {
          id: "account",
          title: t("Account", "账号"),
          actions: accountActions,
          rows: [
            {
              label: t("Source", "凭证来源"),
              value: t("Fallback API Key (plugin config)", "默认 API Key（插件设置）"),
            },
            {
              label: t("Models", "可用模型"),
              value: probe.authenticated ? String(probe.modelCount) : "0",
            },
          ],
          ...(probe.authenticated
            ? {}
            : {
                banner: {
                  tone: "warning",
                  message:
                    probe.error ||
                    t(
                      "Authentication failed for the configured API Key.",
                      "配置的 API Key 鉴权失败。",
                    ),
                },
              }),
        },
        customModelsCard,
      ],
      version: probe.version ?? version,
      latestVersion,
      account: probe.authenticated ? "API Key" : null,
      setupStage: probe.authenticated ? "ready" : "needsSignIn",
      ...(probe.authenticated
        ? {}
        : {
            setupMessage: t(
              "Check your API Key or sign in with browser OAuth.",
              "请检查 API Key 或通过浏览器登录。",
            ),
          }),
    };
  }

  const probe = await probeCodeBuddySession(host, {
    envPatch: resolved.envPatch,
    unsetKeys: resolved.unsetKeys,
    timeoutMs: 12000,
  });

  if (probe.authenticated) {
    store.updateSlotStatus(active.id, "ready", null);
  } else if (/auth/i.test(probe.error ?? "")) {
    store.updateSlotStatus(active.id, "signedOut", probe.error);
  } else {
    store.updateSlotStatus(active.id, "error", probe.error);
  }

  const expiry = formatExpiry(active.expiresAt);
  const rows = [
    {
      label: t("Active slot", "当前槽位"),
      value: active.label,
    },
    {
      label: t("Mode", "凭证类型"),
      value:
        active.kind === "oauth"
          ? t(
              "Independent OAuth session (isolated HOME)",
              "独立 OAuth 会话链（隔离 HOME）",
            )
          : t("Managed API Key (OS keychain)", "托管 API Key（系统密钥链）"),
    },
    ...(active.plan
      ? [
          {
            label: t("Edition", "版本/通道"),
            value:
              formatEditionLabel(active.environment, active.domain, host.locale || "zh") ??
              active.plan,
          },
        ]
      : []),
    ...(active.email
      ? [{ label: t("Identity", "账号标识"), value: active.email }]
      : []),
    ...(expiry
      ? [{ label: t("Token expires", "令牌过期时间"), value: expiry }]
      : []),
    {
      label: t("Models", "可用模型"),
      value: probe.authenticated ? String(probe.modelCount) : "0",
    },
  ];

  const banner = probe.authenticated
    ? active.kind === "oauth"
      ? {
          tone: "info",
          message: t(
            "Each browser OAuth slot keeps its own isolated HOME/USERPROFILE and independent refreshToken chain. Shell tools inside CodeBuddy see that slot's HOME.",
            "每个浏览器 OAuth 槽位拥有独立的 HOME/USERPROFILE 与 refreshToken 会话链，不会与本机 CLI / WorkBuddy 互踢；CodeBuddy 终端工具内看到的 HOME 也会指向该槽位目录。",
          ),
        }
      : undefined
    : {
        tone: "warning",
        message:
          probe.error ||
          t("Authentication failed for this slot.", "当前账号槽位鉴权失败。"),
      };

  const accountsSnapshot = store.toSnapshot();
  host.reportAccountsUpdated?.(accountsSnapshot);

  let quotaCardObj: ReturnType<typeof buildQuotaCard> | null = null;
  const oauthSlots = store.accounts.filter((a) => a.kind === "oauth");
  const checkinItemPromises = oauthSlots.map(async (slot): Promise<CheckinCardItem> => {
    const ci = await fetchCheckinStatus(
      store.slotAuthFile(slot.id),
      slot.environment,
    );
    if (ci.ok && ci.status) {
      store.updateSlotCheckin(slot.id, {
        active: ci.status.active,
        todayCheckedIn: ci.status.todayCheckedIn,
      });
    }
    return {
      slotId: slot.id,
      slotLabel: slot.label,
      isActive: slot.id === active.id,
      editionLabel: formatEditionLabel(
        slot.environment,
        slot.domain,
        host.locale || "zh",
      ),
      checkin: ci.ok ? ci.status : null,
      error: ci.error,
    };
  });
  const travelItemPromises = oauthSlots.map(async (slot): Promise<TravelCardItem> => {
    const tr = await fetchTravelSnapshot(
      store.slotAuthFile(slot.id),
      slot.environment,
    );
    if (tr.ok && tr.status) {
      syncTravelStatusToSlot(store, slot.id, tr.status);
    }
    return {
      slotId: slot.id,
      slotLabel: slot.label,
      isActive: slot.id === active.id,
      editionLabel: formatEditionLabel(
        slot.environment,
        slot.domain,
        host.locale || "zh",
      ),
      travel: tr.ok ? tr.status : null,
      error: tr.error,
    };
  });

  if (active.kind === "oauth") {
    const [q, checkinItems, travelItems] = await Promise.all([
      fetchQuotaForAuthFile(store.slotAuthFile(active.id), active.environment),
      Promise.all(checkinItemPromises),
      Promise.all(travelItemPromises),
    ]);
    const checkinCard = buildMergedCheckinCard(checkinItems);
    const travelCard = buildMergedTravelCard(travelItems, host);
    ensureTravelScheduler(host);
    let quotaSummary: QuotaSummary | null = null;
    let quotaError: string | null = null;
    if (q.ok && q.summary) {
      store.updateSlotQuota(active.id, {
        quotaGroups: q.summary.groups,
        remainingCredits: q.summary.remaining,
        signedOut: false,
        error: null,
      });
      quotaSummary = q.summary;
    } else {
      store.updateSlotQuota(active.id, {
        signedOut: q.signedOut,
        error: q.error,
      });
      quotaError = q.error;
    }
    quotaCardObj = buildQuotaCard(
      quotaSummary,
      quotaError,
      false,
      store.quotaDetailsExpanded,
      store.hasAnyExtraQuotaPacks(),
    );
    publishActiveQuota(host, store);
    host.reportAccountsUpdated?.(store.toSnapshot());

    const panel = {
      cards: [
        cliCard,
        {
          id: "account",
          title: t("Account", "账号"),
          actions: accountActions,
          rows,
          ...(banner ? { banner } : {}),
        },
        quotaCardObj,
        customModelsCard,
        ...(checkinCard ? [checkinCard] : []),
        ...(travelCard ? [travelCard] : []),
      ],
      version: probe.version ?? version,
      latestVersion,
      account: active.label,
      setupStage: probe.authenticated ? "ready" : "needsSignIn",
      ...(probe.authenticated
        ? {}
        : {
            setupMessage: t(
              "Sign in again or switch account.",
              "请重新登录或切换其他账号。",
            ),
          }),
    };
    cachedStatusPanels.set(store.root, {
      panel,
      quotaSummary,
      quotaError,
      isApiKey: false,
      executable,
      version: probe.version ?? version,
    });
    return panel;
  }

  quotaCardObj = buildQuotaCard(
    null,
    null,
    true,
    store.quotaDetailsExpanded,
    store.hasAnyExtraQuotaPacks(),
  );
  host.reportQuotaUpdated?.(null);
  const [checkinItems, travelItems] = await Promise.all([
    Promise.all(checkinItemPromises),
    Promise.all(travelItemPromises),
  ]);
  const checkinCard = buildMergedCheckinCard(checkinItems);
  const travelCard = buildMergedTravelCard(travelItems, host);
  ensureTravelScheduler(host);

  const panel = {
    cards: [
      cliCard,
      {
        id: "account",
        title: t("Account", "账号"),
        actions: accountActions,
        rows,
        ...(banner ? { banner } : {}),
      },
      quotaCardObj,
      customModelsCard,
      ...(checkinCard ? [checkinCard] : []),
      ...(travelCard ? [travelCard] : []),
    ],
    version: probe.version ?? version,
    latestVersion,
    account: active.label,
    setupStage: probe.authenticated ? "ready" : "needsSignIn",
    ...(probe.authenticated
      ? {}
      : {
          setupMessage: t(
            "Sign in again or switch account.",
            "请重新登录或切换其他账号。",
          ),
        }),
  };
  cachedStatusPanels.set(store.root, {
    panel,
    quotaSummary: null,
    quotaError: null,
    isApiKey: true,
    executable,
    version: probe.version ?? version,
  });
  return panel;
}

export async function dispatchAccountAdd(
  host: ExtendedHost,
  params: Record<string, unknown>,
  signal: AbortSignal,
) {
  const label =
    typeof params.label === "string" && params.label.trim()
      ? params.label.trim()
      : null;
  const kindRaw =
    typeof params.kind === "string" ? params.kind.trim().toLowerCase() : "";

  if (kindRaw === "apikey" || kindRaw === "api-key" || kindRaw === "key") {
    return runAddApiKeyFlow(host, {
      label,
      environment: normalizeEnvironment(params.environment),
    });
  }
  if (kindRaw === "oauth") {
    const methodRaw =
      typeof params.methodId === "string" ? params.methodId.trim() : "external";
    const methodId =
      methodRaw === "internal" ||
      methodRaw === "iOA" ||
      methodRaw === "selfhosted"
        ? methodRaw
        : "external";
    return runAddOAuthFlow(host, methodId, signal, {
      label,
      environment: normalizeEnvironment(params.environment),
    });
  }

  // Interactive selector when BaoCode invokes accounts.add without preset kind
  if (typeof host.promptForm === "function") {
    const values = await host.promptForm({
      title: t("Add CodeBuddy Account", "添加 CodeBuddy 账号"),
      message: t(
        "Every method creates an isolated account slot without reusing local CLI credentials.",
        "每种方式都会创建独立账号槽位，不复用本机 CLI 凭证。",
      ),
      confirmLabel: t("Continue", "继续"),
      cancelLabel: t("Cancel", "取消"),
      fields: [
        {
          key: "method",
          type: "enum",
          label: t("Sign-in method", "登录方式"),
          defaultValue: defaultOAuthMethodForHost(host),
          required: true,
          options: [
            ...OAUTH_METHOD_ENUM_OPTIONS.map((opt) => ({
              value: opt.value,
              label: t(
                `Browser login · ${opt.label.en}`,
                `浏览器登录 · ${opt.label.zh}`,
              ),
            })),
            {
              value: "apiKey",
              label: t("Add API Key slot", "添加 API Key 槽位"),
            },
          ],
        },
        {
          key: "label",
          type: "string",
          label: t("Account label", "账号备注名称"),
          description: t(
            "Optional display name for the new slot.",
            "可选：为新槽位设置备注名称。",
          ),
          defaultValue: label ?? "",
          placeholder: t("e.g. Work China", "例如：工作-国内版"),
        },
      ],
    });
    if (!values) {
      return { ok: false, message: t("Cancelled.", "已取消。") };
    }
    const chosenLabel =
      typeof values.label === "string" && values.label.trim()
        ? values.label.trim()
        : label;
    const method = typeof values.method === "string" ? values.method : "";
    if (method === "apiKey") {
      return runAddApiKeyFlow(host, { label: chosenLabel });
    }
    if (method === "internal") {
      return runAddOAuthFlow(host, "internal", signal, {
        label: chosenLabel,
        environment: "internal",
      });
    }
    if (method === "iOA") {
      return runAddOAuthFlow(host, "iOA", signal, {
        label: chosenLabel,
        environment: "ioa",
      });
    }
    if (method === "selfhosted") {
      return runAddOAuthFlow(host, "selfhosted", signal, {
        label: chosenLabel,
        environment: "selfhosted",
      });
    }
    return runAddOAuthFlow(host, "external", signal, {
      label: chosenLabel,
      environment: "",
    });
  }

  if (!host.promptInput) {
    return runAddOAuthFlow(host, "external", signal, { label });
  }
  const choice = await host.promptInput({
    title: t("Add CodeBuddy Account", "添加 CodeBuddy 账号"),
    message: t(
      "Choose a method (always creates an independent slot):\n1 = Browser login (Google/GitHub)\n2 = Browser login (WeChat / China)\n3 = Browser login (iOA)\n4 = Add API Key slot",
      "请输入方式编号或名称（独立槽位隔离）：\n1 = 浏览器登录（Google / GitHub）\n2 = 浏览器登录（微信 / 国内版）\n3 = 浏览器登录（iOA）\n4 = 添加官方 API Key 槽位",
    ),
    placeholder: t("1, 2, 3 or 4", "输入 1、2、3 或 4"),
    confirmLabel: t("Continue", "继续"),
    cancelLabel: t("Cancel", "取消"),
    secret: false,
  });
  if (!choice?.trim()) {
    return { ok: false, message: t("Cancelled.", "已取消。") };
  }
  const parsed = mapMethodInput(choice);
  if (!parsed) {
    return {
      ok: false,
      message: t(
        "Unrecognized choice. Enter 1 (OAuth), 2 (WeChat/CN), 3 (iOA), or 4 (API Key).",
        "未识别的选项，请输入 1（国际版登录）、2（微信/国内版登录）、3（iOA）或 4（API Key）。",
      ),
    };
  }
  if (parsed.kind === "apiKey") {
    return runAddApiKeyFlow(host, { label });
  }
  return runAddOAuthFlow(host, parsed.methodId, signal, {
    label,
    environment: parsed.environment,
  });
}

export function createAccountsHandler() {
  return {
    async list(ctx: ExtendedHost, opts?: { refresh?: boolean }) {
      const store = accountStoreFor(ctx);
      await store.migrateLegacyCustomSlots(ctx);
      if (opts?.refresh) {
        const snapshot = store.toSnapshot();
        for (const acct of snapshot.accounts) {
          if (!acct.enabled) continue;
          const resolved = await resolveEnvForAccount(ctx, acct.id, false);
          const probe = await probeCodeBuddySession(ctx, {
            envPatch: resolved.envPatch,
            unsetKeys: resolved.unsetKeys,
            timeoutMs: 10000,
          });
          if (probe.authenticated) {
            store.updateSlotStatus(acct.id, "ready", null);
          } else if (/auth/i.test(probe.error ?? "")) {
            store.updateSlotStatus(acct.id, "signedOut", probe.error);
          } else {
            store.updateSlotStatus(acct.id, "error", probe.error);
          }
        }
      }
      const snapshot = store.toSnapshot();
      publishActiveQuota(ctx, store);
      return snapshot;
    },

    async add(
      ctx: ExtendedHost,
      params: Record<string, unknown>,
      signal: AbortSignal,
    ) {
      try {
        return await dispatchAccountAdd(ctx, params ?? {}, signal);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          message: signal.aborted ? t("Cancelled.", "已取消。") : message,
        };
      }
    },

    async activate(ctx: ExtendedHost, accountId: string) {
      try {
        const store = accountStoreFor(ctx);
        const active = store.activate(accountId);
        const snapshot = store.toSnapshot();
        ctx.reportAccountsUpdated?.(snapshot);
        publishActiveQuota(ctx, store);
        return {
          ok: true,
          message: t(
            `Switched account to ${active.label}.`,
            `已切换账号至 ${active.label}。`,
          ),
          refreshStatus: true,
          refreshModels: true,
          refreshQuota: true,
          accounts: snapshot,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async remove(ctx: ExtendedHost, accountId: string) {
      try {
        const store = accountStoreFor(ctx);
        const { removed } = await store.remove(ctx, accountId);
        const snapshot = store.toSnapshot();
        ctx.reportAccountsUpdated?.(snapshot);
        publishActiveQuota(ctx, store);
        return {
          ok: true,
          message: t(
            `Removed account ${removed.label}.`,
            `已移除账号 ${removed.label}。`,
          ),
          refreshStatus: true,
          refreshModels: true,
          refreshQuota: true,
          accounts: snapshot,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async setEnabled(ctx: ExtendedHost, accountId: string, enabled: boolean) {
      try {
        const store = accountStoreFor(ctx);
        store.setEnabled(accountId, enabled);
        const snapshot = store.toSnapshot();
        ctx.reportAccountsUpdated?.(snapshot);
        return { ok: true, accounts: snapshot };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async rename(ctx: ExtendedHost, accountId: string, label: string) {
      try {
        const store = accountStoreFor(ctx);
        store.rename(accountId, label);
        const snapshot = store.toSnapshot();
        ctx.reportAccountsUpdated?.(snapshot);
        return { ok: true, accounts: snapshot };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async reorder(ctx: ExtendedHost, order: string[]) {
      try {
        const store = accountStoreFor(ctx);
        store.reorder(order);
        const snapshot = store.toSnapshot();
        ctx.reportAccountsUpdated?.(snapshot);
        return { ok: true, accounts: snapshot };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async setBalance(ctx: ExtendedHost, strategy: string) {
      try {
        const store = accountStoreFor(ctx);
        store.setBalanceStrategy(strategy);
        const snapshot = store.toSnapshot();
        ctx.reportAccountsUpdated?.(snapshot);
        return { ok: true, accounts: snapshot };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async selectAccount(
      ctx: ExtendedHost,
      opts?: {
        sessionId?: string;
        model?: string;
        strategy?: string;
        activeAccountId?: string | null;
        exclude?: string[];
      },
    ) {
      const store = accountStoreFor(ctx);
      return store.selectAccountForHost({
        sessionId: opts?.sessionId,
        strategy: opts?.strategy,
        activeAccountId: opts?.activeAccountId,
        exclude: opts?.exclude,
      });
    },

    async refreshQuota(
      ctx: ExtendedHost,
      accountId?: string,
      signal?: AbortSignal,
    ) {
      const store = accountStoreFor(ctx);
      const targets = accountId
        ? [store.find(accountId)].filter((a) => a !== undefined)
        : store.accounts.filter((a) => a.enabled);
      let succeeded = 0;
      let failed = 0;
      for (const slot of targets) {
        if (signal?.aborted) break;
        if (slot.kind !== "oauth") {
          continue;
        }
        const [q, ci, tr] = await Promise.all([
          fetchQuotaForAuthFile(
            store.slotAuthFile(slot.id),
            slot.environment,
            signal,
          ),
          fetchCheckinStatus(
            store.slotAuthFile(slot.id),
            slot.environment,
            signal,
          ),
          fetchTravelSnapshot(
            store.slotAuthFile(slot.id),
            slot.environment,
            signal,
          ),
        ]);
        if (ci.ok && ci.status) {
          store.updateSlotCheckin(slot.id, {
            active: ci.status.active,
            todayCheckedIn: ci.status.todayCheckedIn,
          });
        }
        if (tr.ok && tr.status) {
          syncTravelStatusToSlot(store, slot.id, tr.status);
        }
        if (q.ok && q.summary) {
          store.updateSlotQuota(slot.id, {
            quotaGroups: q.summary.groups,
            remainingCredits: q.summary.remaining,
            signedOut: false,
            error: null,
          });
          succeeded++;
        } else {
          store.updateSlotQuota(slot.id, {
            signedOut: q.signedOut,
            error: q.error,
          });
          failed++;
        }
      }
      const snapshot = store.toSnapshot();
      ctx.reportAccountsUpdated?.(snapshot);
      publishActiveQuota(ctx, store);
      ensureTravelScheduler(ctx);
      if (signal?.aborted) {
        return {
          ok: false,
          message: t("Cancelled.", "已取消。"),
          accounts: snapshot,
        };
      }
      if (succeeded === 0 && failed > 0) {
        return {
          ok: false,
          message: t(
            "Could not refresh CodeBuddy quota. Check network or sign in again.",
            "无法刷新 CodeBuddy 额度，请检查网络或重新登录。",
          ),
          refreshStatus: true,
          accounts: snapshot,
        };
      }
      return {
        ok: true,
        message:
          failed > 0
            ? t(
                `Quota refreshed (${succeeded}/${succeeded + failed} succeeded).`,
                `额度已部分刷新（${succeeded}/${succeeded + failed} 成功）。`,
              )
            : t("Quota refreshed.", "额度已刷新。"),
        refreshStatus: true,
        refreshQuota: true,
        accounts: snapshot,
      };
    },
  };
}
