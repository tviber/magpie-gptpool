import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { checked, UpstreamError } from "./http-session.mjs";

export const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");

export function proofConfig(web = true, html = "") {
  const source = html.match(/<script[^>]+src="([^"]+)"/)?.[1] || "https://chatgpt.com/backend-api/sentinel/sdk.js";
  const build = html.match(/data-build="([^"]*)"/)?.[1] || "";
  const clock = performance.now();
  return web
    ? [3000, new Date().toString(), 4294705152, 1, USER_AGENT, source, build, "en-US", "en-US,en", Math.random(), "vendor−Google Inc.", "location", "window", clock, randomUUID(), "", 8, Date.now() - clock, 0, 0, 0, 0, 0, 0, 0]
    : ["1920x1080", new Date().toString(), 4294705152, 1, USER_AGENT, "https://sentinel.openai.com/sentinel/20260124ceb8/sdk.js", null, null, "en-US", 10, "hardwareConcurrency-undefined", "location", "Object", clock, randomUUID(), "", 8, Date.now() - clock];
}

function authHash(text) {
  let hash = 2166136261;
  for (const character of text) hash = Math.imul(hash ^ character.codePointAt(0), 16777619) >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 2246822507) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 3266489909) >>> 0;
  hash ^= hash >>> 16;
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export async function proofToken(seed, difficulty, config, { web = true, signal, limit = 500_000 } = {}) {
  if (!/^[0-9a-f]+$/i.test(difficulty) || difficulty.length > (web ? 128 : 8)) throw new UpstreamError(502, "invalid_proof");
  const target = Buffer.from(difficulty, "hex");
  for (let attempt = 0; attempt < limit; attempt++) {
    if (attempt % 1000 === 0) { signal?.throwIfAborted(); await yieldLoop(); }
    config[3] = attempt;
    config[9] = attempt >> 1;
    const payload = encode(config);
    const valid = web
      ? Buffer.compare(createHash("sha3-512").update(seed + payload).digest().subarray(0, target.length), target) <= 0
      : authHash(seed + payload).slice(0, difficulty.length) <= difficulty;
    if (valid) return "gAAAAAB" + payload + (web ? "" : "~S");
  }
  throw new UpstreamError(503, "proof_exhausted");
}

function challengeToken(encoded, key) {
  const xor = (text, secret) => [...text].map((character, index) => String.fromCharCode(character.charCodeAt(0) ^ secret.charCodeAt(index % secret.length))).join("");
  const instructions = JSON.parse(xor(Buffer.from(encoded, "base64").toString(), key));
  if (!Array.isArray(instructions) || instructions.length > 10000) throw new UpstreamError(503, "invalid_challenge");
  const values = new Map();
  let result = "";
  const get = (index) => values.get(index);
  const stringify = (value) => ({
    "window.Math": "[object Math]", "window.Reflect": "[object Reflect]",
    "window.performance": "[object Performance]", "window.localStorage": "[object Storage]",
    "window.Object": "function Object() { [native code] }",
    "window.Reflect.set": "function set() { [native code] }",
    "window.performance.now": "function () { [native code] }",
    "window.Object.create": "function create() { [native code] }",
    "window.Object.keys": "function keys() { [native code] }",
    "window.Math.random": "function random() { [native code] }",
  })[String(value)] || String(value);
  const invoke = (target, args) => {
    if (typeof target === "function") return target(...args);
    if (target === "window.Math.random") return Math.random();
    if (target === "window.performance.now") return performance.now();
    if (target === "window.Object.create") return new Map();
    if (target === "window.Object.keys") return args[0] instanceof Map ? [...args[0].keys()] : ["STATSIG_LOCAL_STORAGE_INTERNAL_STORE_V4", "STATSIG_LOCAL_STORAGE_STABLE_ID", "client-correlated-secret", "oai/apps/capExpiresAt", "oai-did", "STATSIG_LOCAL_STORAGE_LOGGING_REQUEST", "UiState.isNavigationCollapsed.1"];
    if (target === "window.Reflect.set" && args[0] instanceof Map) args[0].set(String(args[1]), args[2]);
  };
  const operations = {
    1: (destination, source) => values.set(destination, xor(stringify(get(destination)), stringify(get(source)))),
    2: (destination, value) => values.set(destination, value),
    3: (value) => { result = Buffer.from(String(value)).toString("base64"); },
    5: (destination, source) => values.set(destination, Array.isArray(get(destination)) ? [...get(destination), get(source)] : stringify(get(destination)) + stringify(get(source))),
    6: (destination, object, property) => values.set(destination, `${get(object)}.${get(property)}` === "window.document.location" ? "https://chatgpt.com/" : `${get(object)}.${get(property)}`),
    7: (target, ...args) => invoke(get(target), args.map(get)),
    8: (destination, source) => values.set(destination, get(source)),
    14: (destination, source) => values.set(destination, JSON.parse(get(source))),
    15: (destination, source) => values.set(destination, JSON.stringify(get(source))),
    17: (destination, target, ...args) => values.set(destination, invoke(get(target), args.map(get))),
    18: (destination) => values.set(destination, Buffer.from(stringify(get(destination)), "base64").toString()),
    19: (destination) => values.set(destination, Buffer.from(stringify(get(destination))).toString("base64")),
    20: (left, right, target, ...args) => { if (get(left) === get(right)) invoke(get(target), args.map(get)); },
    21: () => {},
    23: (condition, target, ...args) => { if (get(condition) != null) invoke(get(target), args); },
    24: (destination, object, property) => values.set(destination, `${get(object)}.${get(property)}`),
  };
  for (const [opcode, operation] of Object.entries(operations)) values.set(Number(opcode), operation);
  values.set(9, instructions); values.set(10, "window"); values.set(16, key);
  for (const instruction of instructions) {
    if (Array.isArray(instruction)) invoke(get(instruction[0]), instruction.slice(1));
  }
  if (!result) throw new UpstreamError(503, "challenge_required");
  return result;
}

export async function authSentinel(session, device, flow, signal) {
  const config = proofConfig(false);
  const response = await checked(await session.request("https://sentinel.openai.com/backend-api/sentinel/req", {
    method: "POST", body: JSON.stringify({ p: "gAAAAAC" + encode(config), id: device, flow }),
    headers: { "content-type": "text/plain;charset=UTF-8", "user-agent": USER_AGENT, origin: "https://sentinel.openai.com", referer: "https://sentinel.openai.com/backend-api/sentinel/frame.html" },
  }));
  const data = await response.json();
  if (!data.token) throw new UpstreamError(502, "missing_sentinel");
  const proof = data.proofofwork;
  const token = proof?.required ? await proofToken(proof.seed, proof.difficulty || "0", config, { web: false, signal }) : "gAAAAAC" + encode(config);
  await session.jar.setCookie(`oai-sc=0${data.token}; Domain=openai.com; Path=/; Secure`, "https://auth.openai.com");
  return JSON.stringify({ p: token, t: "", c: data.token, id: device, flow });
}

export async function chatRequirements(request, signal) {
  const homepage = await checked(await request("/", { anonymous: true }));
  const config = proofConfig(true, await homepage.text());
  const initial = "gAAAAAC" + encode(config);
  const prepared = await (await checked(await request("/backend-api/sentinel/chat-requirements/prepare", { json: { p: initial } }))).json();
  if (prepared.arkose?.required) throw new UpstreamError(503, "arkose_required");
  const proof = prepared.proofofwork?.required ? await proofToken(prepared.proofofwork.seed, prepared.proofofwork.difficulty, config, { signal }) : "";
  const challenge = prepared.turnstile?.required ? challengeToken(prepared.turnstile.dx, initial) : "";
  const finalized = await (await checked(await request("/backend-api/sentinel/chat-requirements/finalize", {
    json: { prepare_token: prepared.prepare_token, proof_token: proof, turnstile_token: challenge },
  }))).json();
  if (!finalized.token) throw new UpstreamError(502, "missing_sentinel");
  return { "OpenAI-Sentinel-Chat-Requirements-Token": finalized.token, ...(proof ? { "OpenAI-Sentinel-Proof-Token": proof } : {}) };
}
