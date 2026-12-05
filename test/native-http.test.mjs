import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import { createSession, sseEvents } from "../lib/http-session.mjs";
import { loginHTTPAccount } from "../lib/password-auth.mjs";
import { runWebRequest, TextTracker, applyMask } from "../lib/web-client.mjs";
import { startBrowserAuth } from "../lib/browser-auth.mjs";
import { proofToken, proofConfig } from "../lib/sentinel.mjs";
import { parseAccounts } from "../lib/credentials.mjs";
import { formatAccountsTxt } from "../lib/exporter.mjs";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const token = (email) => ["header", Buffer.from(JSON.stringify({ email })).toString("base64url"), "signature"].join(".");
const stream = (events) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
const assistant = (text, extra = {}) => ({ id: "reply", author: { role: "assistant" }, content: { content_type: "text", parts: [text] }, ...extra });

test("HTTP session scopes cookies and strips credentials on redirects", async () => {
  const calls = [];
  const session = createSession({ fetcher: async (url, options) => {
    calls.push({ url, headers: Object.fromEntries(options.headers) });
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: "https://auth.openai.com/next", "set-cookie": "session=private; Secure; Path=/" } });
    if (calls.length === 2) return new Response(null, { status: 302, headers: { location: "https://outside.example/" } });
    return json({ ok: true });
  } });
  await session.request("https://auth.openai.com/start", { headers: { authorization: "Bearer private" } });
  assert.equal(calls[1].headers.cookie, "session=private");
  assert.equal(calls[2].headers.cookie, undefined);
  assert.equal(calls[2].headers.authorization, undefined);
  await session.close();
});

test("password and TOTP authentication uses HTTP bodies", async () => {
  let state;
  const result = await loginHTTPAccount({ email: "native@example.com", password: "private-password", totp: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }, {
    fetcher: async (url, options) => {
      const parsed = new URL(url);
      const body = options.body ? JSON.parse(options.body) : null;
      assert(!url.includes("private-password"));
      if (parsed.pathname.endsWith("/authorize")) { state = parsed.searchParams.get("state"); return new Response("login"); }
      if (parsed.hostname === "sentinel.openai.com") return json({ token: "challenge" });
      if (parsed.pathname.endsWith("/password/verify")) { assert.equal(body.password, "private-password"); return json({ page: { type: "mfa_challenge", payload: { factor_id: "totp-factor" } } }); }
      if (parsed.pathname.endsWith("/mfa/verify")) { assert.match(body.code, /^\d{6}$/); return json({ continue_url: `https://platform.openai.com/auth/callback?code=test-code&state=${state}` }); }
      if (parsed.pathname.endsWith("/oauth/token")) { assert.equal(body.code, "test-code"); assert(body.code_verifier); return json({ access_token: "access", refresh_token: "discard" }); }
      throw new Error("Unexpected HTTP request");
    },
  });
  assert.deepEqual(result.tokens, { access: "access", refresh: "", id: "" });
});

test("password login errors never disclose server bodies", async () => {
  await assert.rejects(loginHTTPAccount({ email: "native@example.com", password: "secret" }, {
    fetcher: async () => new Response("secret access_token=private", { status: 403 }),
  }), (error) => error.message.includes("403") && !/secret|private/.test(error.message));
});

test("SSE parser joins split UTF-8 and ignores malformed events", async () => {
  const bytes = new TextEncoder().encode('data: {"text":"橘猫"}\r\n\r\ndata: bad\n\ndata: [DONE]\n\n');
  let cursor = 0;
  const response = new Response(new ReadableStream({ pull(controller) { if (cursor === bytes.length) controller.close(); else controller.enqueue(bytes.slice(cursor, ++cursor)); } }));
  const events = [];
  for await (const event of sseEvents(response)) events.push(event);
  assert.deepEqual(events, [{ text: "橘猫" }]);
});

test("text tracker excludes input echoes, reasoning and tool output", () => {
  const tracker = new TextTracker(["input"]);
  assert.equal(tracker.feed({ message: assistant("echo", { id: "input" }) }), "");
  assert.equal(tracker.feed({ message: assistant("private reasoning", { id: "thought", channel: "analysis" }) }), "");
  assert.equal(tracker.feed({ v: "more reasoning" }), "");
  assert.equal(tracker.feed({ message: assistant("tool", { id: "tool", recipient: "python" }) }), "");
  assert.equal(tracker.feed({ message: assistant("你好") }), "你好");
  assert.equal(tracker.feed({ o: "append", p: "/message/content/parts/0", v: "世界" }), "世界");
  assert.equal(tracker.emitted, "你好世界");
});

test("text tracker applies visibility changes before append", () => {
  const tracker = new TextTracker();
  tracker.feed({ message: assistant("", { metadata: { is_visually_hidden_from_conversation: true } }) });
  assert.equal(tracker.feed({ o: "patch", v: [
    { p: "/message/content/parts/0", o: "append", v: "visible" },
    { p: "/message/metadata/is_visually_hidden_from_conversation", o: "remove" },
  ] }), "visible");
});

function upstream(extra) {
  return async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/") return new Response('<html data-build="test"><script src="sdk.js"></script></html>');
    if (path.endsWith("chat-requirements/prepare")) return json({ prepare_token: "prepared" });
    if (path.endsWith("chat-requirements/finalize")) return json({ token: "requirements" });
    if (path.endsWith("conversation/prepare")) return json({ conduit_token: "conduit" });
    return extra(url, options);
  };
}

test("native web text yields live deltas and final text", async () => {
  const deltas = [];
  const result = await runWebRequest({ access_token: "access", action: "generate_text", model: "gpt-6-luna", messages: [{ role: "user", content: "hello" }] }, {
    onDelta: (delta) => deltas.push(delta),
    fetcher: upstream(async (_url, options) => {
      if (options.method === "PATCH") return json({});
      assert.equal(JSON.parse(options.body).model, "gpt-6-luna");
      assert.equal(options.headers.get("X-Conduit-Token"), "conduit");
      return stream([{ conversation_id: "conversation", message: assistant("你") }, { o: "append", v: "好" }]);
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, "你好");
  assert.deepEqual(deltas, ["你", "好"]);
});

test("native requests propagate cancellation and bounded timeouts", async () => {
  const hanging = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
  });
  const controller = new AbortController();
  const payload = { action: "generate_image", access_token: "access", prompt: "橘猫" };
  const request = runWebRequest(payload, { fetcher: hanging, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(request, { name: "AbortError" });
  const keepAlive = setTimeout(() => {}, 1000);
  try { assert.equal((await runWebRequest(payload, { fetcher: hanging, timeout: 20 })).http_status, 504); }
  finally { clearTimeout(keepAlive); }
});

test("image edit uploads bytes, excludes input assets and keeps auth off CDN", async () => {
  const png = new PNG({ width: 1, height: 1 });
  png.data.fill(255);
  const bytes = PNG.sync.write(png);
  const result = await runWebRequest({ action: "generate_image", access_token: "private", prompt: "橘猫", model: "gpt-image-2.6-flare", images: [{ b64: bytes.toString("base64"), filename: "cat.png" }] }, {
    fetcher: upstream(async (url, options) => {
      const path = new URL(url).pathname;
      if (new URL(url).hostname.endsWith(".oaiusercontent.com")) {
        assert.equal(options.headers.get("authorization"), null);
        if (options.method === "PUT") { assert.deepEqual(Buffer.from(options.body), bytes); return new Response(null); }
        return new Response(bytes);
      }
      if (path === "/backend-api/files") return json({ file_id: "input", upload_url: "https://files.oaiusercontent.com/upload" });
      if (path.endsWith("/uploaded") || options.method === "PATCH") return json({});
      if (path.endsWith("/output/download")) return json({ download_url: "https://files.oaiusercontent.com/result" });
      if (path === "/backend-api/f/conversation") {
        const body = JSON.parse(options.body);
        assert.equal(body.model, "auto");
        assert.equal(body.messages[0].metadata.attachments[0].id, "input");
        return stream([{ conversation_id: "conversation", message: { author: { role: "tool" }, content: { parts: [{ asset_pointer: "file-service://output" }, { asset_pointer: "file-service://input" }] } } }]);
      }
      throw new Error("Unexpected request " + path);
    }),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0].b64_json, bytes.toString("base64"));
});

test("PNG mask preserves RGB and applies transparent editing region", () => {
  const image = new PNG({ width: 2, height: 1 }); image.data.fill(255);
  const mask = new PNG({ width: 2, height: 1 }); mask.data.fill(255); mask.data[3] = 0;
  const output = PNG.sync.read(applyMask(PNG.sync.write(image), PNG.sync.write(mask)));
  assert.equal(output.data[0], 255);
  assert.equal(output.data[3], 0);
  assert.equal(output.data[7], 255);
});

test("browser OAuth rejects wrong state and saves verified masked account", async () => {
  const saved = [];
  let exchanged = false;
  const flow = await startBrowserAuth({
    port: 0, read: async () => [{ email: "browser@example.com", password: "keep-password", totp: "keep-totp" }],
    save: async (record) => saved.push(record), verify: async () => ({ accepted: true }),
    fetcher: async (url, options) => {
      exchanged = true;
      assert.equal(url, "https://auth.openai.com/oauth/token");
      const params = new URLSearchParams(options.body);
      assert.equal(params.get("code"), "test-code");
      assert.equal(createHash("sha256").update(params.get("code_verifier")).digest("base64url"), new URL(flow.url).searchParams.get("code_challenge"));
      return json({ access_token: token("browser@example.com"), refresh_token: "never-save" });
    },
  });
  const state = new URL(flow.url).searchParams.get("state");
  const controller = new AbortController();
  const finish = flow.callback(undefined, { signal: controller.signal });
  try {
    assert.equal((await fetch(`${flow.callbackURL}?state=wrong&code=test-code`)).status, 400);
    assert.equal(exchanged, false);
    assert.equal((await fetch(`${flow.callbackURL}?state=${state}&code=test-code`)).status, 200);
    const result = await finish;
    assert.equal(result.type, "success");
    assert.match(result.metadata.email, /\*\*\*/);
    assert.equal(saved[0].password, "keep-password");
    assert.equal(JSON.stringify(saved).includes("never-save"), false);
  } finally { controller.abort(); await finish; }
});

test("proof search supports cancellation", async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(proofToken("seed", "00", proofConfig(), { signal: controller.signal }), { name: "AbortError" });
  assert.match(await proofToken("seed", "ff", proofConfig()), /^gAAAAAB/);
});

test("browser-only accounts survive export and native reimport parsing", () => {
  const access = [Buffer.from('{"alg":"RS256"}').toString("base64url"), Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url"), "signature"].join(".");
  const text = formatAccountsTxt([{ email: "browser@example.com", password: "", totp: "", accessToken: access }]);
  const parsed = parseAccounts(text);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.accounts.length, 1);
  assert.equal(parsed.accounts[0].accessToken, access);
  assert.equal(parsed.accounts[0].password, "");
});

test("browser cancellation releases callback port without saving an account", async () => {
  let saved = false;
  const flow = await startBrowserAuth({ port: 0, save: async () => { saved = true; } });
  const controller = new AbortController();
  const finished = flow.callback(undefined, { signal: controller.signal });
  controller.abort();
  assert.equal((await finished).type, "failed");
  assert.equal(saved, false);
  await assert.rejects(fetch(flow.callbackURL));
});

test("media downloads reject unknown hosts before making a request", async () => {
  let leaked = false;
  const result = await runWebRequest({ action: "generate_image", access_token: "private", prompt: "cat", model: "gpt-image-2" }, {
    fetcher: upstream(async (url) => {
      if (new URL(url).hostname !== "chatgpt.com") { leaked = true; throw new Error("external"); }
      if (url.endsWith("/download")) return json({ download_url: "https://attacker.example/output" });
      return stream([{ conversation_id: "conversation", message: { author: { role: "tool" }, content: { parts: [{ asset_pointer: "file-service://output" }] } } }]);
    }),
  });
  assert.equal(result.error_code, "unsafe_media_url");
  assert.equal(leaked, false);
});
