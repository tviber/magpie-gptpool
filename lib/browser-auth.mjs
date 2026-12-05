import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createSession, checked, readBounded } from "./http-session.mjs";
import { accountSlotTag, formatAccountSlotLabel, POOL_MARKER } from "./pool-account.mjs";

const CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const REDIRECT = "http://localhost:1455/auth/callback";
function claims(token) {
  try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()); } catch { return {}; }
}

export async function startBrowserAuth({ save, read, verify, fetcher = fetch, port = 1455, timeout = 600_000 } = {}) {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const parameters = new URLSearchParams({ client_id: CLIENT, response_type: "code", redirect_uri: REDIRECT, scope: "openid profile email offline_access", state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", codex_cli_simplified_flow: "true", id_token_add_organizations: "true", originator: "codex_cli_rs" });
  const controller = new AbortController();
  let resolveResult, settled = false, submitting = false, timer;
  const result = new Promise((resolve) => { resolveResult = resolve; });
  const finish = (value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    controller.abort();
    resolveResult(value);
  };
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "text/plain; charset=utf-8");
    response.setHeader("cache-control", "no-store");
    let callback;
    try { callback = new URL(request.url, REDIRECT); } catch { response.writeHead(400).end("回调地址无效"); return; }
    const received = Buffer.from(callback.searchParams.get("state") || "");
    const expected = Buffer.from(state);
    if (request.method !== "GET" || callback.pathname !== "/auth/callback" || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      response.writeHead(400).end("授权会话不匹配，请返回 Magpie 重试。"); return;
    }
    if (submitting || settled) { response.writeHead(409).end("该授权已处理"); return; }
    const code = callback.searchParams.get("code");
    if (!code) { response.writeHead(400).end("授权未完成"); finish({ type: "failed", error: "浏览器授权未完成" }); return; }
    submitting = true;
    const session = createSession({ fetcher, signal: controller.signal });
    try {
      const exchange = await checked(await session.request("https://auth.openai.com/oauth/token", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: CLIENT, code, code_verifier: verifier, redirect_uri: REDIRECT }).toString(),
      }));
      const tokens = JSON.parse((await readBounded(exchange, 64 * 1024)).toString());
      const access = tokens.access_token;
      if (typeof access !== "string" || !access) throw new Error("missing_token");
      const identity = claims(tokens.id_token || ""), accessIdentity = claims(access);
      const email = String(identity.email || accessIdentity.email || accessIdentity["https://api.openai.com/profile"]?.email || "").trim().toLowerCase();
      if (!email.includes("@") || !(await verify(access, { expectedEmail: email, signal: controller.signal })).accepted) throw new Error("invalid_account");
      const prior = (await read()).find((account) => account.email === email);
      controller.signal.throwIfAborted();
      await save({ email, password: prior?.password || "", totp: prior?.totp || "", accessToken: access });
      response.end("登录成功，账号已加入 GPT 号池。可以关闭此页并返回 Magpie。");
      finish({ type: "success", key: POOL_MARKER, metadata: { email: formatAccountSlotLabel(email), poolSlot: accountSlotTag(email) } });
    } catch {
      response.writeHead(400).end("登录未完成，请返回 Magpie 重试。");
      finish({ type: "failed", error: "浏览器授权或账号验证失败，请重新登录" });
    } finally { await session.close(); }
  });
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  } catch {
    server.close();
    throw new Error("浏览器登录需要本机 1455 回调端口，请结束其他 Codex 登录后重试");
  }
  timer = setTimeout(() => finish({ type: "failed", error: "浏览器登录已超时，请重试" }), timeout);
  timer.unref?.();
  return {
    callbackURL: `http://127.0.0.1:${server.address().port}/auth/callback`,
    url: `https://auth.openai.com/oauth/authorize?${parameters}`,
    method: "auto",
    instructions: "点击「打开网页」在浏览器中登录，完成后自动加入号池；也可复制链接到本机其他浏览器。",
    async callback(_code, { signal } = {}) {
      const cancel = () => finish({ type: "failed", error: "浏览器登录已取消" });
      if (signal?.aborted) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
      try { return await result; } finally { signal?.removeEventListener("abort", cancel); }
    },
  };
}
