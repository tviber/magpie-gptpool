import { strict as assert } from "node:assert";
import { test } from "node:test";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as pluginModule from "../index.mjs";
import { GPTPoolPlugin } from "../index.mjs";
import { CODEX_BASE } from "../lib/codex-pool.mjs";
import { accountSlotTag, formatAccountSlotLabel, POOL_MARKER } from "../lib/pool-account.mjs";
import { exportAccountsToFile, formatAccountsTxt } from "../lib/exporter.mjs";

const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("plugin package has no sidebar page or management action", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.magpie.page, undefined);
  assert.equal(pkg.magpie.actions, undefined);
  assert.equal(pkg.version, "0.0.2");
  assert.equal(pkg.repository.url, "git+https://github.com/tviber/magpie-gptpool.git");
  assert.equal(pkg.files.includes("gui"), false);
  await assert.rejects(access(new URL("../gui", import.meta.url)));
  await assert.rejects(access(new URL("../lib/native-save-dialog.mjs", import.meta.url)));

  const exportedFunctions = Object.keys(pluginModule)
    .filter((key) => typeof pluginModule[key] === "function");
  assert.deepEqual(exportedFunctions.sort(), ["GPTPoolPlugin", "default"]);
  assert.equal(pluginModule.default, GPTPoolPlugin);
});

test("provider exposes native paste/file import, balanced routing, usage and export action", async () => {
  const plugin = await GPTPoolPlugin({ magpie: { cardActions: true } });
  const config = { provider: {} };
  await plugin.config(config);

  assert.equal(config.provider.gptpool.name, "GPT 号池");
  assert.equal(config.provider.gptpool.api, CODEX_BASE);
  assert.equal(plugin.auth.provider, "gptpool");
  assert.equal(plugin.auth.methods.length, 1);
  assert.equal(plugin.auth.methods[0].type, "oauth");
  assert.match(plugin.auth.methods[0].label, /粘贴.*TXT/);
  assert.equal(typeof plugin.auth.import, "function");
  assert.equal(typeof plugin.auth.action, "function");
  assert.equal(plugin.auth.options.find((item) => item.key === "balanced_routing")?.default, true);
  assert.match(plugin.auth.importFrom, /粘贴|选择/);

  const usage = await plugin.auth.usage(async () => ({
    type: "api",
    key: POOL_MARKER,
    metadata: {
      email: formatAccountSlotLabel("user@example.com"),
      poolSlot: accountSlotTag("user@example.com"),
    },
  }));
  assert.equal(usage.actions[0].id, "export_accounts");
  assert.match(usage.actions[0].confirm, /明文/);
  assert.match(usage.actions[0].confirm, /results/);
});

test("image provider catalog always lists GPT Image 2 and every 2.6 variant", async () => {
  const plugin = await GPTPoolPlugin();
  const models = await plugin.provider.models({}, {});
  assert.deepEqual(Object.keys(models), [
    "gpt-image-2",
    "gpt-image-2.6",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
  ]);
  for (const model of Object.values(models)) {
    assert.equal(model.api.npm, "@ai-sdk/openai-compatible");
    assert.equal(model.api.url, CODEX_BASE);
    assert.equal(model.capabilities.output.image, true);
  }
});

test("masked account labels stay unique within Magpie's 120-character metadata limit", () => {
  const domain = `${"a".repeat(180)}.example.com`;
  const first = formatAccountSlotLabel(`first@${domain}`);
  const second = formatAccountSlotLabel(`second@${domain}`);
  assert(first.length <= 120);
  assert(second.length <= 120);
  assert.notEqual(first, second);
  assert.match(first, /s[0-9a-f]{10}$/);
  assert.match(second, /s[0-9a-f]{10}$/);
});

test("auth.import accepts pasted TXT and returns only masked per-account metadata", async () => {
  const saved = [];
  const plugin = await GPTPoolPlugin({}, {
    deps: {
      loginHTTPAccount: async (account) => ({
        tokens: { access: `fresh-${account.email}`, refresh: "", id: "" },
      }),
      verifyAccessToken: async () => ({ accepted: true }),
      savePool: async (record) => { saved.push(record); },
    },
  });

  const pasted = [
    "not-an-email----pw",
    `user@example.com----secret-password----${seed}`,
    `other@example.com----other-password----${seed}`,
  ].join("\n");
  const results = await plugin.auth.import([pasted]);

  assert.equal(saved.length, 2);
  assert.equal(results.filter((item) => item.type === "success").length, 2);
  assert.equal(results.filter((item) => item.type === "failed").length, 1);
  for (const item of results.filter((entry) => entry.type === "success")) {
    assert.equal(item.key, POOL_MARKER);
    assert.match(item.metadata.poolSlot, /^s[0-9a-f]{10}$/);
    assert.match(item.metadata.email, /\*\*\*@example\.com/);
  }
  const output = JSON.stringify(results);
  for (const secret of [
    "user@example.com", "other@example.com", "secret-password", "other-password",
    seed, "fresh-user@example.com", "fresh-other@example.com",
  ]) {
    assert.equal(output.includes(secret), false);
  }
});

test("the import method keeps Magpie's native import link reachable without a sidebar", async () => {
  const plugin = await GPTPoolPlugin();
  const method = plugin.auth.methods[0];
  assert.equal(method.type, "oauth");
  assert.equal(method.labels.zh, "粘贴 TXT 批量导入");

  const flow = await method.authorize(undefined, { signal: new AbortController().signal });
  assert.equal(flow.url, "");
  assert.equal(flow.opened, true);
  assert.match(flow.instructions, /改为从文件导入/);
  assert.equal(typeof flow.callback, "function");

  const controller = new AbortController();
  const finished = flow.callback(undefined, { signal: controller.signal });
  controller.abort();
  const result = await finished;
  assert.equal(result.type, "failed");
  assert.match(result.error, /取消/);
});

test("auth.import does not leak arbitrary login exceptions into Magpie results", async () => {
  const plugin = await GPTPoolPlugin({}, {
    deps: {
      loginHTTPAccount: async () => { throw new Error("token=do-not-leak"); },
      verifyAccessToken: async () => ({ accepted: true }),
      savePool: async () => {},
    },
  });
  const results = await plugin.auth.import([`user@example.com----password----${seed}`]);
  assert.equal(results[0].type, "failed");
  assert.equal(JSON.stringify(results).includes("do-not-leak"), false);
  assert.equal(JSON.stringify(results).includes("user@example.com"), false);
});

test("export format is TXT-compatible and files are written with owner-only permissions", async () => {
  const rows = [
    {
      email: "b@example.com",
      password: "pw-b",
      totp: seed,
      accessToken: "token-b",
    },
    {
      email: "a@example.com",
      password: "pw-a",
      totp: seed,
      accessToken: "token-a",
    },
  ];
  assert.equal(
    formatAccountsTxt(rows),
    `a@example.com----pw-a----${seed}----token-a\n` +
    `b@example.com----pw-b----${seed}----token-b\n`,
  );

  const root = await mkdtemp(join(tmpdir(), "gptpool-export-"));
  try {
    const path = join(root, "accounts.txt");
    const result = await exportAccountsToFile({
      path,
      read: async () => rows,
    });
    assert.equal(result.count, 2);
    assert.equal(await readFile(path, "utf8"), formatAccountsTxt(rows));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("export action returns a short status and never echoes credentials", async () => {
  const selected = {
    email: "user@example.com",
    password: "top-secret-password",
    totp: seed,
    accessToken: "top-secret-token",
  };
  const plugin = await GPTPoolPlugin({ magpie: { cardActions: true } }, {
    deps: {
      readPool: async () => [selected],
      exportAccounts: async ({ read }) => {
        assert.equal((await read()).length, 1);
        return { cancelled: false, count: 1, path: "/private/accounts.txt" };
      },
    },
  });
  const auth = {
    type: "api",
    key: POOL_MARKER,
    metadata: {
      email: formatAccountSlotLabel(selected.email),
      poolSlot: accountSlotTag(selected.email),
    },
  };
  const result = await plugin.auth.action(async () => auth, {}, { id: "export_accounts" });
  assert.equal(result.message, "已导出 1 个账号到 /private/accounts.txt");
  assert.equal(JSON.stringify(result).includes("top-secret"), false);
  assert.equal(JSON.stringify(result).includes("user@example.com"), false);
});

test("default exports follow videogen's owner-only data/results layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "gptpool-results-"));
  const previousHome = process.env.MAGPIE_GTPOOL_HOME;
  const previousOutput = process.env.MAGPIE_GTPOOL_OUTPUT_DIR;
  process.env.MAGPIE_GTPOOL_HOME = root;
  delete process.env.MAGPIE_GTPOOL_OUTPUT_DIR;
  try {
    const rows = [{
      email: "user@example.com",
      password: "pw",
      totp: seed,
      accessToken: "token",
    }];
    const result = await exportAccountsToFile({ read: async () => rows });
    const outputDir = join(root, "results");
    assert.equal(result.count, 1);
    assert.equal(result.path.startsWith(outputDir + "/"), true);
    assert.match(result.path, /gptpool-accounts-\d{8}-\d{6}-[0-9a-f]{6}\.txt$/);
    assert.equal((await stat(outputDir)).mode & 0o777, 0o700);
    assert.equal((await stat(result.path)).mode & 0o777, 0o600);
  } finally {
    if (previousHome === undefined) delete process.env.MAGPIE_GTPOOL_HOME;
    else process.env.MAGPIE_GTPOOL_HOME = previousHome;
    if (previousOutput === undefined) delete process.env.MAGPIE_GTPOOL_OUTPUT_DIR;
    else process.env.MAGPIE_GTPOOL_OUTPUT_DIR = previousOutput;
    await rm(root, { recursive: true, force: true });
  }
});
