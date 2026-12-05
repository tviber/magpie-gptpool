import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { PNG } from "pngjs";
import { imageSize } from "image-size";
import { createSession, checked, readBounded, sseEvents, UpstreamError } from "./http-session.mjs";
import { chatRequirements, USER_AGENT } from "./sentinel.mjs";

const BASE = "https://chatgpt.com";
const sanitizeText = (text) => text.replace(/\ue200[^\ue201]*\ue201/g, "").replace(/\ue200[^\ue201]*$/, "");

export class TextTracker {
  constructor(inputIds = []) {
    this.inputs = new Set(inputIds);
    this.message = {};
    this.text = "";
    this.completed = "";
    this.emitted = "";
    this.path = "";
    this.conversationId = "";
    this.model = "";
  }
  visible() {
    const message = this.message;
    return message.author?.role === "assistant" && !this.inputs.has(message.id) &&
      (!message.channel || message.channel === "final") && (!message.recipient || message.recipient === "all") &&
      !message.metadata?.is_visually_hidden_from_conversation && ["text", "multimodal_text"].includes(message.content?.content_type);
  }
  setMessage(message) {
    if (message.id !== this.message.id) {
      if (this.visible() && this.text) this.completed += this.text + "\n\n";
      this.text = "";
    }
    this.message = structuredClone(message);
    this.path = "/message/content/parts/0";
    this.text = (message.content?.parts || []).filter((part) => typeof part === "string").join("");
    if (message.metadata?.model_slug) this.model = message.metadata.model_slug;
  }
  visibility(operation) {
    const { p: path, o: kind, v: value } = operation;
    if (path === "/message/channel") this.message.channel = kind === "remove" ? "" : value;
    if (path === "/message/recipient") this.message.recipient = kind === "remove" ? "" : value;
    if (path === "/message/metadata") this.message.metadata = value || {};
    if (path === "/message/metadata/is_visually_hidden_from_conversation") {
      this.message.metadata ||= {};
      this.message.metadata.is_visually_hidden_from_conversation = kind !== "remove" && value === true;
    }
  }
  patch(operation) {
    if (operation.p === "" && operation.o === "add" && operation.v?.message) return this.setMessage(operation.v.message);
    this.visibility(operation);
    if (operation.p) this.path = operation.p;
    if (this.path !== "/message/content/parts/0" || !this.visible() || typeof operation.v !== "string") return;
    if (operation.o === "append") this.text += operation.v;
    else if (["add", "replace"].includes(operation.o)) this.text = operation.v;
  }
  feed(event) {
    this.conversationId = event.conversation_id || event.v?.conversation_id || this.conversationId;
    if (event.error) {
      const code = String(event.error.code || "upstream_error");
      throw new UpstreamError(/rate|quota/.test(code) ? 429 : /auth|token/.test(code) ? 401 : 502, "conversation_error");
    }
    if (event.type === "moderation" && event.moderation_response?.blocked) throw new UpstreamError(400, "content_policy_violation");
    if (event.message) this.setMessage(event.message);
    else if (event.v?.message) this.setMessage(event.v.message);
    else if (Array.isArray(event.v)) {
      if (!event.v.some((operation) => operation.v?.message)) event.v.forEach((operation) => this.visibility(operation));
      event.v.forEach((operation) => this.patch(operation));
    } else if (event.o || event.p) this.patch(event);
    else if (typeof event.v === "string" && this.visible() && this.path === "/message/content/parts/0") this.text += event.v;
    const combined = sanitizeText(this.completed + (this.visible() ? this.text : ""));
    if (combined.length > 8 * 1024 * 1024) throw new UpstreamError(502, "output_too_large");
    const delta = combined.startsWith(this.emitted) ? combined.slice(this.emitted.length) : "";
    if (delta) this.emitted = combined;
    return delta;
  }
}

export function applyMask(image, mask) {
  const dimensions = imageSize(image);
  const maskDimensions = imageSize(mask);
  for (const size of [dimensions, maskDimensions]) {
    if (size.type !== "png" || size.width * size.height > 25_000_000) throw new UpstreamError(400, "mask_requires_bounded_png");
  }
  const source = PNG.sync.read(image);
  const overlay = PNG.sync.read(mask);
  for (let row = 0; row < source.height; row++) {
    for (let column = 0; column < source.width; column++) {
      const offset = (row * source.width + column) * 4 + 3;
      const maskX = Math.max(0, Math.min(overlay.width - 1, (column + 0.5) * overlay.width / source.width - 0.5));
      const maskY = Math.max(0, Math.min(overlay.height - 1, (row + 0.5) * overlay.height / source.height - 0.5));
      const left = Math.floor(maskX), top = Math.floor(maskY);
      const right = Math.min(left + 1, overlay.width - 1), bottom = Math.min(top + 1, overlay.height - 1);
      const alpha = (horizontal, vertical) => overlay.data[(vertical * overlay.width + horizontal) * 4 + 3];
      const upper = alpha(left, top) * (1 - maskX + left) + alpha(right, top) * (maskX - left);
      const lower = alpha(left, bottom) * (1 - maskX + left) + alpha(right, bottom) * (maskX - left);
      source.data[offset] = Math.round(source.data[offset] * (upper * (1 - maskY + top) + lower * (maskY - top)) / 255);
    }
  }
  return PNG.sync.write(source);
}

function imagePrompt(payload) {
  const hints = [];
  for (const [key, label] of [["size", "尺寸"], ["quality", "质量"], ["background", "背景"], ["output_format", "格式"]]) {
    if (payload[key] && payload[key] !== "auto") hints.push(`输出图片${label}为 ${payload[key]}。`);
  }
  if (payload.output_format === "gif") {
    hints.push("输出真正的多帧 GIF 动画，不要输出分镜拼图或静态帧。");
    if (payload.frame_count) hints.push(`帧数约为 ${payload.frame_count} 帧。`);
    if (payload.frame_duration_ms) hints.push(`每帧时长约为 ${payload.frame_duration_ms} 毫秒。`);
  }
  return [payload.prompt.trim(), ...hints].join("\n");
}

export function assetReferences(value, excluded = new Set()) {
  const files = new Set(), sediments = new Set();
  function walk(item) {
    if (typeof item === "string") {
      for (const match of item.matchAll(/file-service:\/\/([\w-]+)/g)) if (!excluded.has(match[1])) files.add(match[1]);
      for (const match of item.matchAll(/sediment:\/\/([\w-]+)/g)) if (!excluded.has(match[1])) sediments.add(match[1]);
    } else if (item && typeof item === "object") {
      if (item.author?.role === "user") return;
      for (const nested of Object.values(item)) walk(nested);
    }
  }
  walk(value);
  files.delete("file_upload");
  return { files: [...files], sediments: [...sediments] };
}

function mediaURL(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new UpstreamError(502, "invalid_media_url"); }
  const host = url.hostname;
  const permitted = host === "chatgpt.com" || [".oaiusercontent.com", ".blob.core.windows.net", ".oaistatic.com"].some((suffix) => host.endsWith(suffix));
  if (!permitted || url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) throw new UpstreamError(502, "unsafe_media_url");
  return url;
}

export async function runWebRequest(payload, { fetcher = fetch, signal, timeout = 240_000, onDelta } = {}) {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeout);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (!payload.access_token) return { ok: false, http_status: 401, error_code: "unauthorized", error: "Missing access_token" };
  const session = createSession({ fetcher, proxy: payload.proxy, signal: bounded });
  const device = randomUUID(), sessionId = randomUUID();
  const request = (path, options = {}) => session.request(BASE + path, {
    ...options,
    headers: {
      "user-agent": USER_AGENT, origin: BASE, referer: BASE + "/",
      ...(!options.anonymous ? { authorization: `Bearer ${payload.access_token}`, "oai-device-id": device, "oai-session-id": sessionId, "oai-language": "zh-CN" } : {}),
      ...options.headers,
    },
  });
  const json = async (path, options) => (await checked(await request(path, options))).json();
  const media = async (raw, options = {}) => {
    const url = mediaURL(raw);
    return checked(await session.request(url.href, {
      ...options, redirect: "manual",
      headers: { ...(url.hostname === "chatgpt.com" ? { authorization: `Bearer ${payload.access_token}`, referer: BASE + "/" } : {}), ...options.headers },
    }));
  };
  let conversationId = "";
  let completed = false;
  try {
    if (payload.action === "check_image_quota") {
      const data = await json("/backend-api/conversation/init", { json: { gizmo_id: null, requested_default_model: null, conversation_id: null, timezone_offset_min: -480 } });
      const limit = data.limits_progress?.find((item) => item.feature_name === "image_gen");
      let plan = null;
      try {
        const accounts = await json("/backend-api/accounts/check/v4-2023-04-27?timezone_offset_min=-480");
        plan = accounts.accounts?.default?.account?.plan_type || null;
      } catch (error) { if (error.status === 401) throw error; }
      return { ok: true, quota: Math.max(0, Number(limit?.remaining) || 0), has_image_limit: !!limit, restore_at: limit?.reset_after || null, plan_type: plan, default_model_slug: data.default_model_slug, checked_at: Math.floor(Date.now() / 1000) };
    }
    const isImage = payload.action === "generate_image";
    if (isImage && !payload.prompt?.trim()) throw new UpstreamError(400, "invalid_request");
    const model = isImage ? (payload.model === "gpt-image-2" ? "gpt-5-5" : "auto") : payload.model;
    const prompt = isImage ? imagePrompt(payload) : "";
    const uploads = [];
    for (const [index, image] of (payload.images || []).entries()) {
      let bytes = Buffer.from(image.b64 || image.data_base64 || image.b64_json || "", "base64");
      if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new UpstreamError(400, "invalid_image");
      const mask = payload.masks?.[index] || (payload.masks?.length === 1 ? payload.masks[0] : null);
      if (mask) bytes = applyMask(bytes, Buffer.from(mask.b64 || mask.data_base64 || mask.b64_json || "", "base64"));
      const dimensions = imageSize(bytes);
      const mime = `image/${dimensions.type === "jpg" ? "jpeg" : dimensions.type}`;
      const filename = image.file_name || image.filename || `image-${index}.${dimensions.type}`;
      const upload = await json("/backend-api/files", { json: { file_name: filename, file_size: bytes.length, use_case: "multimodal", width: dimensions.width, height: dimensions.height } });
      if (!upload.file_id) throw new UpstreamError(502, "missing_file_id");
      const put = await media(upload.upload_url, { method: "PUT", headers: { "content-type": mime, "x-ms-blob-type": "BlockBlob", "x-ms-version": "2020-04-08" }, body: bytes });
      await put.body?.cancel();
      await json(`/backend-api/files/${encodeURIComponent(upload.file_id)}/uploaded`, { json: {} });
      uploads.push({ id: upload.file_id, name: filename, mimeType: mime, size: bytes.length, width: dimensions.width, height: dimensions.height });
    }
    const messages = isImage ? [{
      id: randomUUID(), author: { role: "user" },
      content: { content_type: uploads.length ? "multimodal_text" : "text", parts: [...uploads.map((item) => ({ content_type: "image_asset_pointer", asset_pointer: `file-service://${item.id}`, width: item.width, height: item.height, size_bytes: item.size })), prompt] },
      metadata: { system_hints: ["picture_v2"], attachments: uploads },
    }] : (payload.messages || []).filter((item) => String(item.content || "").trim()).map((item) => ({
      id: randomUUID(), author: { role: item.role === "developer" ? "system" : item.role },
      content: { content_type: "text", parts: [String(item.content)] }, metadata: {},
    }));
    if (!messages.length) throw new UpstreamError(400, "invalid_request");
    const requirements = await chatRequirements(request, bounded);
    const common = { action: "next", parent_message_id: randomUUID(), model, timezone_offset_min: -480, timezone: "Asia/Shanghai", conversation_mode: { kind: "primary_assistant" }, system_hints: isImage ? ["picture_v2"] : [], supports_buffering: true, supported_encodings: ["v1"], client_contextual_info: { app_name: "chatgpt.com" } };
    if (payload.thinking_effort && !["none", "minimal"].includes(payload.thinking_effort)) common.thinking_effort = payload.thinking_effort === "max" ? "xhigh" : payload.thinking_effort;
    const prepared = await json("/backend-api/f/conversation/prepare", { headers: requirements, json: { ...common, client_prepare_state: "success", partial_query: messages.at(-1) } });
    const stream = await checked(await request("/backend-api/f/conversation", {
      timeout, headers: { ...requirements, accept: "text/event-stream", ...(prepared.conduit_token ? { "X-Conduit-Token": prepared.conduit_token } : {}) },
      json: { ...common, messages, client_prepare_state: "sent", history_and_training_disabled: true, enable_message_followups: true },
    }));
    const tracker = new TextTracker(messages.map((message) => message.id));
    const excluded = new Set(uploads.map((item) => item.id));
    const files = new Set(), sediments = new Set();
    const collect = (event) => {
      const refs = assetReferences(event, excluded);
      refs.files.forEach((id) => files.add(id));
      refs.sediments.forEach((id) => sediments.add(id));
    };
    for await (const event of sseEvents(stream)) {
      bounded.throwIfAborted();
      const delta = tracker.feed(event);
      conversationId = tracker.conversationId;
      if (isImage) collect(event);
      else if (delta) onDelta?.(delta, { model: tracker.model || model });
    }
    if (!isImage) {
      if (!tracker.emitted) throw new UpstreamError(502, "empty_response");
      completed = true;
      return { ok: true, text: tracker.emitted, conversation_id: conversationId, model: tracker.model || model };
    }
    const pollEnd = Date.now() + Math.min(300_000, (payload.poll_timeout_secs || 150) * 1000);
    while (!files.size && !sediments.size && conversationId && Date.now() < pollEnd) {
      await delay((payload.poll_interval_secs ?? 3) * 1000, undefined, { signal: bounded });
      collect(await json(`/backend-api/conversation/${encodeURIComponent(conversationId)}`));
    }
    if (!files.size && !sediments.size) throw new UpstreamError(504, "no_image_generated");
    const urls = new Set();
    for (const file of files) {
      for (const path of [`/backend-api/files/${encodeURIComponent(file)}/download`, `/backend-api/files/download/${encodeURIComponent(file)}`]) {
        try {
          const result = await json(path);
          if (result.download_url || result.url) { urls.add(result.download_url || result.url); break; }
        } catch (error) { if (error.status !== 404) throw error; }
      }
    }
    for (const sediment of sediments) {
      if (!conversationId) continue;
      const result = await json(`/backend-api/conversation/${encodeURIComponent(conversationId)}/attachment/${encodeURIComponent(sediment)}/download`);
      if (result.download_url || result.url) urls.add(result.download_url || result.url);
    }
    const data = [];
    let total = 0;
    for (const url of urls) {
      const downloaded = await readBounded(await media(url));
      total += downloaded.length;
      if (total > 64 * 1024 * 1024) throw new UpstreamError(502, "output_too_large");
      const dimensions = imageSize(downloaded);
      data.push({ b64_json: downloaded.toString("base64"), media_type: `image/${dimensions.type === "jpg" ? "jpeg" : dimensions.type}`, revised_prompt: payload.prompt });
    }
    if (!data.length) throw new UpstreamError(502, "no_image_generated");
    completed = true;
    return { ok: true, created: Math.floor(Date.now() / 1000), data };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return { ok: false, http_status: deadline.aborted ? 504 : error.status || 502, error_code: deadline.aborted ? "timeout" : error.code || "upstream_error", error: deadline.aborted ? "请求超时" : error instanceof UpstreamError ? error.message : "网页请求失败；请检查网络或重新登录", ...(error.retryAfter ? { retry_after: error.retryAfter } : {}) };
  } finally {
    if (completed && conversationId && payload.cleanup_conversation !== false) {
      try { const cleanup = await request(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, { method: "PATCH", json: { is_visible: false }, timeout: 5000 }); await cleanup.body?.cancel(); } catch {}
    }
    await session.close();
  }
}
