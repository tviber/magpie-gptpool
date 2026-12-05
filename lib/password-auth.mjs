import { createHash, randomBytes, randomUUID } from "node:crypto";
import { totpCode } from "./credentials.mjs";
import { createSession, checked } from "./http-session.mjs";
import { authSentinel, USER_AGENT } from "./sentinel.mjs";

export async function loginHTTPAccount(account, { signal, proxy = "", fetcher = fetch } = {}) {
  if (!account?.email || !account?.password) throw new Error("HTTP 登录需要邮箱和密码；浏览器授权的账号请重新打开浏览器登录");
  signal?.throwIfAborted();
  const session = createSession({ fetcher, proxy, signal });
  const device = randomUUID();
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const base = "https://auth.openai.com";
  const redirect = "https://platform.openai.com/auth/callback";
  const client = "app_2SKx67EdpoN0G6j64rFvigXD";
  const headers = { "user-agent": USER_AGENT, origin: base, referer: base + "/email-verification", "oai-device-id": device };
  try {
    await session.jar.setCookie(`oai-did=${device}; Path=/; Secure`, base);
    const parameters = new URLSearchParams({
      client_id: client, audience: "https://api.openai.com/v1", redirect_uri: redirect,
      response_type: "code", response_mode: "query", scope: "openid profile email offline_access",
      state, nonce: randomBytes(32).toString("base64url"), login_hint: account.email,
      screen_hint: "login_or_signup", max_age: "0", device_id: device,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const authorized = await checked(await session.request(`${base}/api/accounts/authorize?${parameters}`, { headers }));
    await authorized.body?.cancel();
    headers["openai-sentinel-token"] = await authSentinel(session, device, "password_verify", signal);
    let result = await (await checked(await session.request(base + "/api/accounts/password/verify", { headers, json: { password: account.password } }))).json();
    if (result.page?.type === "mfa_challenge") {
      const factor = result.page.payload?.factor_id || result.page.payload?.factors?.[0]?.id;
      if (!factor || !account.totp) throw new Error("HTTP 登录需要有效的 2FA 密钥");
      headers["openai-sentinel-token"] = await authSentinel(session, device, "verify_mfa", signal);
      result = await (await checked(await session.request(base + "/api/accounts/mfa/verify", {
        headers, json: { id: factor, type: "totp", code: totpCode(account.totp) },
      }))).json();
    }
    const callback = new URL(result.continue_url || base);
    if (callback.origin !== "https://platform.openai.com" || callback.pathname !== "/auth/callback" ||
        (callback.searchParams.has("state") && callback.searchParams.get("state") !== state)) throw new Error("HTTP 登录返回的回调无效");
    const code = callback.searchParams.get("code");
    if (!code) throw new Error("HTTP 登录未返回授权码；请使用浏览器登录");
    const tokens = await (await checked(await session.request(base + "/api/accounts/oauth/token", {
      headers: { "user-agent": USER_AGENT, origin: "https://platform.openai.com" },
      json: { client_id: client, code_verifier: verifier, grant_type: "authorization_code", code, redirect_uri: redirect },
    }))).json();
    if (typeof tokens.access_token !== "string" || !tokens.access_token) throw new Error("HTTP 登录没有返回可用 access_token");
    return { email: account.email, tokens: { access: tokens.access_token, refresh: "", id: "" } };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new Error(`HTTP 登录失败${error.status ? `（${error.status}）` : ""}；请检查账号、2FA，或使用浏览器登录`);
  } finally { await session.close(); }
}
