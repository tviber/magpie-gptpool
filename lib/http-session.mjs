import { CookieJar } from "tough-cookie";
import { ProxyAgent, fetch as proxyFetch } from "undici";

export class UpstreamError extends Error {
  constructor(status, code = "upstream_error", retryAfter = null) {
    super(`上游请求失败（${status} / ${code}）`);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function createSession({ fetcher = fetch, proxy = "", signal } = {}) {
  const jar = new CookieJar();
  const agent = proxy && proxy !== "direct" && !globalThis.Bun ? new ProxyAgent(proxy) : null;
  return {
    jar,
    async close() { await agent?.close(); },
    async request(address, options = {}) {
      let url = new URL(address);
      let method = options.method || (options.json === undefined ? "GET" : "POST");
      let body = options.json === undefined ? options.body : JSON.stringify(options.json);
      const headers = new Headers(options.headers);
      if (options.json !== undefined) headers.set("content-type", "application/json");
      const ownSignal = options.signal || signal;
      const timeout = AbortSignal.timeout(options.timeout || 60_000);
      const bounded = ownSignal ? AbortSignal.any([ownSignal, timeout]) : timeout;
      for (let redirect = 0; redirect <= 10; redirect++) {
        bounded.throwIfAborted();
        const cookie = await jar.getCookieString(url.href);
        if (cookie) headers.set("cookie", cookie);
        else headers.delete("cookie");
        const response = await (agent && fetcher === fetch ? proxyFetch : fetcher)(url.href, {
          method, body, headers, signal: bounded, redirect: "manual",
          ...(agent ? { dispatcher: agent } : {}),
          ...(globalThis.Bun && proxy ? { proxy: proxy === "direct" ? "" : proxy } : {}),
        });
        for (const cookieValue of response.headers.getSetCookie()) {
          await jar.setCookie(cookieValue, url.href).catch(() => {});
        }
        if (options.redirect === "manual" || ![301, 302, 303, 307, 308].includes(response.status)) return response;
        const location = response.headers.get("location");
        if (!location) return response;
        const next = new URL(location, url);
        if (next.protocol !== "https:" && !(options.allowLoopback && next.hostname === "localhost")) {
          await response.body?.cancel();
          throw new UpstreamError(502, "unsafe_redirect");
        }
        if (next.origin !== url.origin) {
          if (body && [307, 308].includes(response.status)) {
            await response.body?.cancel();
            throw new UpstreamError(502, "unsafe_body_redirect");
          }
          headers.delete("authorization");
          headers.delete("openai-sentinel-token");
        }
        await response.body?.cancel();
        if (response.status === 303 || ([301, 302].includes(response.status) && method === "POST")) {
          method = "GET";
          body = undefined;
          headers.delete("content-type");
        }
        url = next;
      }
      throw new UpstreamError(502, "too_many_redirects");
    },
  };
}

export async function checked(response) {
  if (response.ok) return response;
  const status = response.status;
  const code = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 429 ? "rate_limited" : "upstream_error";
  const retryAfter = Number(response.headers.get("retry-after")) || null;
  await response.body?.cancel();
  throw new UpstreamError(status, code, retryAfter);
}

export async function readBounded(response, limit = 64 * 1024 * 1024) {
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(parts);
      size += value.byteLength;
      if (size > limit) throw new UpstreamError(502, "output_too_large");
      parts.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function* sseEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "", data = [], eventSize = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (pending.length > 4 * 1024 * 1024) throw new UpstreamError(502, "event_too_large");
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        if (line.startsWith("data:")) {
          eventSize += line.length;
          if (eventSize > 4 * 1024 * 1024) throw new UpstreamError(502, "event_too_large");
          data.push(line.slice(5).trimStart());
        }
        else if (!line && data.length) {
          const raw = data.join("\n");
          data = [];
          eventSize = 0;
          if (raw === "[DONE]") return;
          let parsed;
          try { parsed = JSON.parse(raw); } catch { continue; }
          yield parsed;
        }
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
