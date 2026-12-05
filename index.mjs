/**
 * Magpie provider-only GPT account pool.
 *
 * Accounts are brought in through Magpie's native import sheet
 * (`auth.import`): paste a TXT or choose a file, with no plugin sidebar.
 * Credentials stay in the encrypted local vault; each imported account is
 * registered as its own Magpie provider account.
 */
import { CODEX_BASE, discoverPoolModels, poolFetch, verifyAccessToken } from "./lib/codex-pool.mjs";
import { loginHTTPAccount } from "./lib/password-auth.mjs";
import { exportAccountsToFile } from "./lib/exporter.mjs";
import { runBatch } from "./lib/importer.mjs";
import {
  POOL_MARKER,
  POOL_PROVIDER,
  POOL_SLOT_RE,
  accountSlotTag,
  formatAccountSlotLabel,
  poolSlotFromAuth,
} from "./lib/pool-account.mjs";
import { readPoolStats, sanitizeStatsMessage } from "./lib/pool-stats.mjs";
import { listPool, upsertPool } from "./lib/pool-vault.mjs";
import { startBrowserAuth } from "./lib/browser-auth.mjs";

const IMPORT_METHOD_LABEL = "粘贴 TXT 批量导入";
const IMPORT_INSTRUCTIONS =
  "无需浏览器：点击下方「改为从文件导入…」，在输入框粘贴账号 TXT 或选择文件，即可批量导入。";

const DEFAULT_DEPS = Object.freeze({
  runBatch,
  loginHTTPAccount,
  verifyAccessToken,
  savePool: upsertPool,
  readPool: listPool,
  readStats: readPoolStats,
  discoverPoolModels,
  poolFetch,
  exportAccounts: exportAccountsToFile,
});

function untilAborted(signal) {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function importMethod() {
  return {
    type: "oauth",
    label: IMPORT_METHOD_LABEL,
    labels: {
      zh: IMPORT_METHOD_LABEL,
      "zh-TW": "貼上 TXT 批次匯入",
    },
    async authorize(_inputs, { signal } = {}) {
      if (signal?.aborted) return { type: "failed", error: "批量导入已取消" };
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: IMPORT_INSTRUCTIONS,
        async callback(_code, { signal: callbackSignal } = {}) {
          await untilAborted(callbackSignal);
          return { type: "failed", error: "已取消登录；请重新选择 GPT 号池的批量导入" };
        },
      };
    },
  };
}

function safeImportError(error, aborted = false) {
  if (aborted || error?.name === "AbortError") return "批量导入已取消";
  const message = String(error?.message || "");
  if (/TXT|账号|格式|文本文档|超过 1 MiB|代理|导入|取消/.test(message))
    return sanitizeStatsMessage(message, 240) || "批量导入失败";
  return "批量导入失败；请检查 TXT 格式、账号密码、2FA、网络或代理";
}

function importResults(result) {
  const out = [];
  for (const item of Array.isArray(result?.results) ? result.results : []) {
    if (item?.type === "success" && POOL_SLOT_RE.test(String(item.slotTag || ""))) {
      out.push({
        type: "success",
        key: POOL_MARKER,
        metadata: {
          email: String(item.label || "GPT 号池账号").slice(0, 120),
          poolSlot: item.slotTag,
        },
      });
      continue;
    }
    if (item?.type === "failed") {
      out.push({
        type: "failed",
        accountId: String(item.label || item.email || (item.line ? `第 ${item.line} 行` : "账号")).slice(0, 120),
        error: sanitizeStatsMessage(item.reason || "账号未导入", 240) || "账号未导入",
      });
    }
    if (out.length >= 100) break;
  }
  return out;
}

export const GPTPoolPlugin = async (input = {}, options = {}) => {
  const deps = { ...DEFAULT_DEPS, ...(options?.deps && typeof options.deps === "object" ? options.deps : {}) };
  let catalog = null;
  let catalogAt = 0;
  let catalogTask = null;
  const balancedRouting = () =>
    typeof input?.magpie?.option === "function"
      ? input.magpie.option(POOL_PROVIDER, "balanced_routing")
      : true;
  const cardActions = input?.magpie?.cardActions === true;

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[POOL_PROVIDER] ??= {
        name: "GPT 号池",
        npm: "@ai-sdk/openai",
        api: CODEX_BASE,
        models: {},
      };
      cfg.provider[POOL_PROVIDER].name = "GPT 号池";
    },

    auth: {
      provider: POOL_PROVIDER,
      maxConcurrency: 2,
      methods: [importMethod(), {
        type: "oauth",
        label: "打开浏览器登录",
        labels: { zh: "打开浏览器登录", "zh-TW": "開啟瀏覽器登入" },
        async authorize(_inputs, { signal } = {}) {
          signal?.throwIfAborted();
          return startBrowserAuth({
            save: async (record) => {
              await deps.savePool(record);
              catalog = null;
              catalogAt = 0;
              catalogTask = null;
            },
            read: deps.readPool,
            verify: deps.verifyAccessToken,
          });
        },
      }],
      importFrom: "选择或粘贴 GPT 号池账号 TXT（每行用 ---- 分隔：邮箱、密码、2FA 密钥、可选 access_token）",
      importFroms: {
        zh: "选择或粘贴 GPT 号池账号 TXT（每行用 ---- 分隔：邮箱、密码、2FA 密钥、可选 access_token）",
        "zh-TW": "選擇或貼上 GPT 號池帳號 TXT（每行用 ---- 分隔：電子郵件、密碼、2FA 金鑰、可選 access_token）",
      },

      options: [{
        key: "balanced_routing",
        label: "账号均衡调度",
        labels: {
          zh: "账号均衡调度",
          "zh-TW": "帳號均衡調度",
        },
        default: true,
        placement: "top",
        description: "开启后按账号当前占用、最近使用和健康状态在号池内均衡选择；关闭后优先使用当前 Provider 账号，失败后再转移。两种模式都会跳过冷却账号并自动故障转移。",
      }],

      async import(texts, { signal } = {}) {
        const raw = (Array.isArray(texts) ? texts : [])
          .filter((text) => typeof text === "string" && text.trim())
          .join("\n");
        if (!raw.trim()) {
          return [{ type: "failed", accountId: "账号 TXT", error: "没有可导入的文本" }];
        }
        try {
          const result = await deps.runBatch({
            file: "pasted-accounts.txt",
            text: raw,
            consent: true,
            skipInvalid: true,
            mode: "pool",
            signal,
            login: deps.loginHTTPAccount,
            verifyToken: deps.verifyAccessToken,
            savePool: deps.savePool,
            checkQuota: null,
          });
          const out = importResults(result);
          if (out.length) {
            if (out.some((item) => item.type === "success")) {
              catalog = null;
              catalogAt = 0;
              catalogTask = null;
            }
            return out;
          }
          return [{ type: "failed", accountId: "账号 TXT", error: "没有识别到可导入的账号" }];
        } catch (error) {
          return [{
            type: "failed",
            accountId: "批量导入",
            error: safeImportError(error, signal?.aborted),
          }];
        }
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api") return {};
        return {
          baseURL: CODEX_BASE,
          apiKey: POOL_MARKER,
          fetch: (request, init) => deps.poolFetch(request, init, {
            read: deps.readPool,
            preferredSlot: poolSlotFromAuth(auth),
            balanced: balancedRouting(),
          }),
        };
      },

      async usage(getAuth) {
        const auth = await getAuth().catch(() => null);
        const slot = poolSlotFromAuth(auth);
        let rows = [];
        try { rows = await deps.readPool(); } catch {}
        const row = slot
          ? rows.find((item) => typeof item?.email === "string" && accountSlotTag(item.email) === slot)
          : null;
        const label = row?.email
          ? formatAccountSlotLabel(row.email)
          : String(auth?.metadata?.email || "GPT 号池账号").slice(0, 120);

        if (!rows.length) {
          return {
            user: label,
            plan: "GPT 号池",
            error: "本机号池中没有账号，请在 Providers 中粘贴导入 TXT",
            windows: [],
            ...(cardActions ? {
              actions: [{
                id: "export_accounts",
                label: "导出本机账号 TXT",
                confirm: "导出的 TXT 会写入本机号池的 results 目录，含明文邮箱、密码、2FA 密钥和访问令牌。仅保存到可信设备。",
              }],
            } : {}),
          };
        }

        let stats = null;
        try { stats = await deps.readStats(); } catch {}
        const record = slot ? stats?.accounts?.[slot] : null;
        const windows = [{
          name: "本机号池",
          display: `${rows.length} 个账号`,
        }];
        if (record && typeof record.imageQuota === "number") {
          windows.unshift({
            name: "生图额度",
            balance: record.imageQuota,
            unit: "次",
            display: `剩余 ${record.imageQuota} 次`,
            ...(record.limitedUntil || record.restoreAt
              ? { resetsAt: record.limitedUntil || record.restoreAt }
              : {}),
          });
        }
        if (record) {
          windows.push({
            name: "本机调用",
            display: `成功 ${record.successCalls || 0} · 失败 ${record.failCalls || 0}`,
          });
        }

        return {
          user: label,
          plan: "GPT 号池",
          ...(record?.quotaError ? { error: sanitizeStatsMessage(record.quotaError, 180) } : {}),
          windows,
          ...(cardActions ? {
            actions: [{
              id: "export_accounts",
              label: "导出本机账号 TXT",
              confirm: "导出的 TXT 会写入本机号池的 results 目录，含明文邮箱、密码、2FA 密钥和访问令牌。仅保存到可信设备。",
            }],
          } : {}),
        };
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        if (id !== "export_accounts") throw new Error("不支持的账号卡片操作");
        const auth = await getAuth().catch(() => null);
        if (!auth) throw new Error("账号未登录");
        const result = await deps.exportAccounts({
          read: deps.readPool,
          signal,
        });
        if (result?.cancelled) return { message: "已取消导出" };
        if (!result?.count) return { message: "本机号池中没有可导出的账号" };
        return { message: `已导出 ${result.count} 个账号到 ${result.path}` };
      },
    },

    provider: {
      id: POOL_PROVIDER,
      async models(_provider, { auth, signal } = {}) {
        if (catalog && Date.now() - catalogAt < 60_000) return catalog;
        if (catalogTask) return catalogTask;
        catalogTask = deps.discoverPoolModels({
          read: deps.readPool,
          preferredSlot: poolSlotFromAuth(auth),
          balanced: balancedRouting(),
          signal,
        }).then((value) => {
          catalog = value;
          catalogAt = Date.now();
          return value;
        }).finally(() => {
          catalogTask = null;
        });
        return catalogTask;
      },
    },
  };
};

export default GPTPoolPlugin;
