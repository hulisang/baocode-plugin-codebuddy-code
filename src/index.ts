import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpKernel } from "@baocode/kernel-acp";
import { parseCliArgs } from "@baocode/kernel-sdk";
import {
  accountStoreFor,
  normalizeReasoningEffort,
  parseReasoningEffortsSpec,
  resolveEnvForAccount,
  t,
  type ResolvedLaunchEnv,
} from "./accounts.ts";
import {
  parseModelConfigOptions,
  probeCodeBuddySession,
  readCliVersion,
  resolveExecutable,
} from "./acp-auth.ts";
import { fetchQuotaForAuthFile, registerKnownModels } from "./quota.ts";
import {
  buildStatusPanel,
  createAccountsHandler,
  disposeTravelSchedulers,
  ensureTravelScheduler,
  publishActiveQuota,
  runAddApiKeyFlow,
  runAddCustomProviderFlow,
  runAddOAuthInteractiveFlow,
  runCatTravelFlow,
  runCheckUpdateFlow,
  runDailyCheckinFlow,
  runEditCustomModelFlow,
  runInstallCliFlow,
  runRemoveCustomModelFlow,
  runToggleQuotaDetailsFlow,
  runUpdateCliFlow,
  type ExtendedHost,
} from "./status.ts";

const INSTALL_COMMAND = "npm install -g @tencent-ai/codebuddy-code";
const ACP_PROXY_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "acp-proxy.mjs",
);
const CAPABILITIES = [
  "model",
  "mode",
  "permission",
  "effort",
  "contextSize",
  "commands",
  "context",
  "usage",
  "images",
  "watchEdits",
  "mcp",
  "catalog",
  "quota",
  "accounts",
  "auth",
  "actions",
  "statusPanel",
] as const;

const launchEnvStorage = new AsyncLocalStorage<ResolvedLaunchEnv>();
let latestResolvedEnv: ResolvedLaunchEnv | null = null;
const activeActions = new WeakSet<object>();

function buildLaunchEnv(
  baseEnv: Record<string, string | undefined>,
  resolved: ResolvedLaunchEnv | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === "string") out[k] = v;
  }
  if (!resolved) return out;
  for (const key of resolved.unsetKeys) {
    delete out[key];
  }
  for (const [k, v] of Object.entries(resolved.envPatch)) {
    out[k] = v;
  }
  return out;
}

const baseKernel = createAcpKernel({
  id: "codebuddy-code",
  binary: "codebuddy",
  args: ["--acp"],
  alternateBinaries: ["codebuddy-code", "cbc"],
  binaryConfigKey: "binaryPath",
  argsConfigKey: "extraArgs",
  versionArgs: ["--version"],
  parseConfigOptions: parseModelConfigOptions,
  installCommand: INSTALL_COMMAND,
  homepage: "https://cnb.cool/codebuddy/codebuddy-code",
  loginHint:
    "Sign in via browser OAuth (creates an independent session) or add an API Key slot in the Plugins panel.",
  capabilities: [...CAPABILITIES],
  defaultModes: [
    {
      id: "default",
      name: "Always Ask",
      description: "Prompts for permission on first use of each tool",
    },
    {
      id: "acceptEdits",
      name: "Accept Edits",
      description: "Automatically accepts file edit permissions for the session",
    },
    {
      id: "plan",
      name: "Plan",
      description: "Analyze without modifying files or executing commands",
    },
    {
      id: "auto",
      name: "Auto",
      description: "AI reviewer checks actions that would otherwise ask for approval",
    },
    {
      id: "dontAsk",
      name: "Don't Ask",
      description: "Runs pre-approved and safe actions; denies anything that would prompt",
    },
    {
      id: "bypassPermissions",
      name: "Bypass Permissions",
      description: "Skips all permission prompts",
    },
    {
      id: "fullAccess",
      name: "Full Access",
      description: "Skips all permission checks including dangerous commands",
    },
  ],
  resolveLaunch(ctx, cwd) {
    const command = resolveExecutable(ctx);
    if (!command) {
      throw new Error(
        `codebuddy CLI was not found. Install it with: ${INSTALL_COMMAND}`,
      );
    }
    const extraArgs = parseCliArgs(
      typeof ctx.config.extraArgs === "string"
        ? ctx.config.extraArgs
        : undefined,
    );
    const resolved = launchEnvStorage.getStore() ?? latestResolvedEnv;
    return {
      command: process.execPath,
      args: [ACP_PROXY_SCRIPT, command, "--acp", ...extraArgs],
      env: buildLaunchEnv(ctx.env, resolved),
      cwd,
    };
  },
});

const accountsHandler = createAccountsHandler();

export default {
  ...baseKernel,
  capabilities: [...CAPABILITIES],

  async warm(ctx: ExtendedHost) {
    ensureTravelScheduler(ctx, { triggerNow: true });
  },

  async shutdown() {
    disposeTravelSchedulers();
  },

  async checkHealth(ctx: ExtendedHost) {
    ensureTravelScheduler(ctx);
    const executable = resolveExecutable(ctx);
    if (!executable) {
      return {
        status: "failed",
        message: "codebuddy CLI was not found.",
        installCommand: INSTALL_COMMAND,
      };
    }
    const version = await readCliVersion(executable, ctx.env);
    const resolved = await resolveEnvForAccount(ctx, null, false);
    latestResolvedEnv = resolved;
    const probe = await probeCodeBuddySession(ctx, {
      envPatch: resolved.envPatch,
      unsetKeys: resolved.unsetKeys,
      timeoutMs: 12000,
    });
    if (!probe.authenticated) {
      return {
        status: "failed",
        version: version ?? undefined,
        message:
          probe.error ||
          "Authentication required. Sign in via browser OAuth or add an API Key slot in the Plugins panel.",
        loginHint:
          "Open Plugins → CodeBuddy Code and sign in via browser OAuth to create an independent session.",
      };
    }
    if (probe.models.length > 0) {
      registerKnownModels(probe.models.map((m) => ({ id: m.id, label: m.name })));
    }
    if (resolved.slot) {
      const store = accountStoreFor(ctx);
      if (resolved.slot.kind === "oauth") {
        const hasModelMatcher = resolved.slot.quotaGroups.some((g) =>
          (g.description ?? "").includes("| Models:"),
        );
        const stale =
          !resolved.slot.quotaUpdatedAt ||
          Date.now() - resolved.slot.quotaUpdatedAt > 5 * 60 * 1000;
        if (stale || !hasModelMatcher || resolved.slot.quotaGroups.length === 0) {
          const q = await fetchQuotaForAuthFile(
            store.slotAuthFile(resolved.slot.id),
            resolved.slot.environment,
          ).catch(() => null);
          if (q?.ok && q.summary) {
            store.updateSlotQuota(resolved.slot.id, {
              quotaGroups: q.summary.groups,
              remainingCredits: q.summary.remaining,
              signedOut: false,
              error: null,
            });
          }
        }
      }
      publishActiveQuota(ctx, store, resolved.slot.id);
      ctx.reportAccountsUpdated?.(store.toSnapshot());
    }
    return {
      status: "ready",
      version: version ?? undefined,
      message: resolved.slot
        ? `Ready (${resolved.slot.label}, ${probe.modelCount} models)`
        : `Ready (${probe.modelCount} models)`,
    };
  },

  async getModels(ctx: ExtendedHost) {
    const resolved = await resolveEnvForAccount(ctx, null, false);
    latestResolvedEnv = resolved;
    const probe = await probeCodeBuddySession(ctx, {
      envPatch: resolved.envPatch,
      unsetKeys: resolved.unsetKeys,
      timeoutMs: 35000,
      probePerModelSettings: true,
    });
    if (!probe.authenticated) {
      throw new Error(probe.error || "Authentication required");
    }
    if (probe.models.length > 0) {
      registerKnownModels(probe.models.map((m) => ({ id: m.id, label: m.name })));
    }
    return {
      models: probe.models.map(({ id, label, description }) => ({
        id,
        label,
        ...(description ? { description } : {}),
      })),
      ...(Object.keys(probe.effortsByModel).length > 0
        ? { effortsByModel: probe.effortsByModel }
        : {}),
      ...(Object.keys(probe.contextsByModel).length > 0
        ? { contextsByModel: probe.contextsByModel }
        : {}),
    };
  },

  async getStatus(ctx: ExtendedHost) {
    return buildStatusPanel(ctx);
  },

  async getQuota(ctx: ExtendedHost) {
    ensureTravelScheduler(ctx);
    const store = accountStoreFor(ctx);
    const active = store.selectAccount(null, false);
    if (!active) {
      return {
        account: null,
        updatedAt: Date.now(),
        groups: [],
      };
    }
    if (active.kind !== "oauth") {
      return {
        account: active.label,
        updatedAt: Date.now(),
        groups: [],
      };
    }
    const q = await fetchQuotaForAuthFile(
      store.slotAuthFile(active.id),
      active.environment,
    );
    if (!q.ok || !q.summary) {
      store.updateSlotQuota(active.id, {
        signedOut: q.signedOut,
        error: q.error,
      });
      throw new Error(q.error || "CodeBuddy quota is unavailable");
    }
    store.updateSlotQuota(active.id, {
      quotaGroups: q.summary.groups,
      remainingCredits: q.summary.remaining,
      signedOut: false,
      error: null,
    });
    publishActiveQuota(ctx, store, active.id);
    ctx.reportAccountsUpdated?.(store.toSnapshot());
    return {
      account: active.label || active.email,
      updatedAt: Date.now(),
      groups: q.summary.groups,
    };
  },

  async runAction(
    ctx: ExtendedHost,
    id: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ) {
    if (activeActions.has(ctx)) {
      return {
        ok: false,
        message: t("Another action is running.", "已有操作正在进行。"),
      };
    }
    activeActions.add(ctx);
    try {
      signal.throwIfAborted();
      if (id === "addApiKey") {
        return await runAddApiKeyFlow(ctx, {
          label:
            typeof params?.label === "string" ? params.label : undefined,
        });
      }
      if (id === "addCustomProvider") {
        return await runAddCustomProviderFlow(ctx, {
          url: typeof params?.url === "string" ? params.url : undefined,
          apiKey:
            typeof params?.apiKey === "string" ? params.apiKey : undefined,
          models:
            Array.isArray(params?.models) || typeof params?.models === "string"
              ? (params.models as string | string[])
              : undefined,
          vendor:
            typeof params?.vendor === "string" ? params.vendor : undefined,
          label:
            typeof params?.label === "string" ? params.label : undefined,
          maxInputTokens:
            typeof params?.maxInputTokens === "number"
              ? params.maxInputTokens
              : undefined,
          maxOutputTokens:
            typeof params?.maxOutputTokens === "number"
              ? params.maxOutputTokens
              : undefined,
          supportedLengths: Array.isArray(params?.supportedLengths)
            ? (params.supportedLengths as number[])
            : undefined,
          supportedEfforts: Array.isArray(params?.supportedEfforts)
            ? parseReasoningEffortsSpec(
                (params.supportedEfforts as unknown[])
                  .filter((v): v is string => typeof v === "string")
                  .join(","),
              )
            : typeof params?.supportedEfforts === "string" &&
                params.supportedEfforts.trim()
              ? parseReasoningEffortsSpec(params.supportedEfforts)
              : undefined,
          defaultEffort:
            typeof params?.defaultEffort === "string"
              ? normalizeReasoningEffort(params.defaultEffort) ?? undefined
              : undefined,
          supportsToolCall:
            typeof params?.supportsToolCall === "boolean"
              ? params.supportsToolCall
              : undefined,
          supportsImages:
            typeof params?.supportsImages === "boolean"
              ? params.supportsImages
              : undefined,
          supportsReasoning:
            typeof params?.supportsReasoning === "boolean"
              ? params.supportsReasoning
              : undefined,
        });
      }
      if (id === "addOAuth" || id === "signIn") {
        return await runAddOAuthInteractiveFlow(ctx, signal, {
          methodId:
            typeof params?.methodId === "string" ? params.methodId : undefined,
          label:
            typeof params?.label === "string" ? params.label : undefined,
        });
      }
      if (id === "checkUpdate") {
        return await runCheckUpdateFlow(ctx, signal);
      }
      if (id === "install") {
        return await runInstallCliFlow(ctx, signal);
      }
      if (id === "update") {
        return await runUpdateCliFlow(ctx, signal);
      }
      if (id === "refreshModels" || id === "refresh") {
        return {
          ok: true,
          message: t("Models refreshed.", "模型列表已刷新。"),
          refreshStatus: true,
          refreshModels: true,
        };
      }
      if (id === "refreshQuota") {
        ctx.reportActionProgress?.(
          id,
          null,
          t("Refreshing quota...", "正在刷新额度..."),
        );
        return await accountsHandler.refreshQuota(ctx, undefined, signal);
      }
      if (id === "toggleQuotaDetails") {
        return runToggleQuotaDetailsFlow(ctx);
      }
      if (id === "dailyCheckin") {
        ctx.reportActionProgress?.(
          id,
          null,
          t("Running daily check-in...", "正在执行每日签到..."),
        );
        const accountId =
          typeof params?.accountId === "string" ? params.accountId : null;
        return await runDailyCheckinFlow(ctx, signal, accountId);
      }
      if (id.startsWith("dailyCheckin:")) {
        ctx.reportActionProgress?.(
          id,
          null,
          t("Running daily check-in...", "正在执行每日签到..."),
        );
        const accountId = id.slice("dailyCheckin:".length).trim();
        return await runDailyCheckinFlow(ctx, signal, accountId);
      }
      if (id === "catTravel") {
        const accountId =
          typeof params?.accountId === "string" ? params.accountId : null;
        const locationId =
          typeof params?.locationId === "number" ? params.locationId : null;
        return await runCatTravelFlow(ctx, signal, {
          accountId,
          mode: "smart",
          locationId,
          skipPicker: params?.skipPicker === true,
        });
      }
      if (id === "catTravelDepart") {
        const accountId =
          typeof params?.accountId === "string" ? params.accountId : null;
        const locationId =
          typeof params?.locationId === "number" ? params.locationId : null;
        return await runCatTravelFlow(ctx, signal, {
          accountId,
          mode: "depart",
          locationId,
          skipPicker: params?.skipPicker === true,
        });
      }
      if (id.startsWith("catTravelDepart:")) {
        const accountId = id.slice("catTravelDepart:".length).trim();
        const locationId =
          typeof params?.locationId === "number" ? params.locationId : null;
        return await runCatTravelFlow(ctx, signal, {
          accountId,
          mode: "depart",
          locationId,
          skipPicker: params?.skipPicker === true,
        });
      }
      if (id === "catTravelClaim") {
        ctx.reportActionProgress?.(
          id,
          null,
          t("Claiming travel reward...", "正在领取猫猫旅行奖励..."),
        );
        const accountId =
          typeof params?.accountId === "string" ? params.accountId : null;
        return await runCatTravelFlow(ctx, signal, {
          accountId,
          mode: "claim",
        });
      }
      if (id.startsWith("catTravelClaim:")) {
        ctx.reportActionProgress?.(
          id,
          null,
          t("Claiming travel reward...", "正在领取猫猫旅行奖励..."),
        );
        const accountId = id.slice("catTravelClaim:".length).trim();
        return await runCatTravelFlow(ctx, signal, {
          accountId,
          mode: "claim",
        });
      }
      if (id.startsWith("editCustomModel:")) {
        const modelId = id.slice("editCustomModel:".length).trim();
        return await runEditCustomModelFlow(ctx, modelId);
      }
      if (id.startsWith("removeCustomModel:")) {
        const modelId = id.slice("removeCustomModel:".length).trim();
        return await runRemoveCustomModelFlow(ctx, modelId);
      }
      return {
        ok: false,
        message: t("Unsupported action.", "不支持此操作。"),
      };
    } catch (err) {
      return {
        ok: false,
        message: signal.aborted
          ? t("Cancelled.", "已取消。")
          : err instanceof Error
            ? err.message
            : String(err),
        refreshStatus: true,
      };
    } finally {
      activeActions.delete(ctx);
    }
  },

  accounts: accountsHandler,

  async createSession(
    ctx: Parameters<typeof baseKernel.createSession>[0] & {
      accountId?: string;
    },
  ) {
    ensureTravelScheduler(ctx.host as ExtendedHost);
    const resolved = await resolveEnvForAccount(
      ctx.host as ExtendedHost,
      ctx.accountId ?? null,
      true,
      ctx.sessionId ?? ctx.instanceId ?? null,
    );
    latestResolvedEnv = resolved;
    if (resolved.slot) {
      const store = accountStoreFor(ctx.host as ExtendedHost);
      publishActiveQuota(ctx.host as ExtendedHost, store, resolved.slot.id);
    }
    const session = await launchEnvStorage.run(resolved, () =>
      baseKernel.createSession(ctx),
    );
    // Bind every session lifecycle method (including prepare/release/restart/select)
    // to this session's resolved account environment so idle release -> wake and
    // restart cycles in BaoCode >= 2.0.22 never bleed across concurrent accounts.
    const wrapped: Record<string, unknown> = { ...session };
    for (const [key, value] of Object.entries(session)) {
      if (typeof value === "function") {
        wrapped[key] = (...args: unknown[]) =>
          launchEnvStorage.run(resolved, () =>
            (value as (...a: unknown[]) => unknown).apply(session, args),
          );
      }
    }
    return wrapped as typeof session;
  },
};
