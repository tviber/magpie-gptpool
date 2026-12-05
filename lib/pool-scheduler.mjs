/**
 * Process-local fair scheduler for a local account pool.
 *
 * The scheduler combines least-active selection, least-recently-selected
 * ordering, opt-in cooldowns and caller-provided rate-limit state. It keeps
 * no credentials and never persists state.
 */
import { accountSlotTag, normalizePoolEmail } from "./pool-account.mjs";

const active = new Map();
const lastSelected = new Map();
const cooldownUntil = new Map();
let cursor = 0;

function emailOf(account) {
  return normalizePoolEmail(account?.email);
}

function slotOf(accountOrEmail) {
  return typeof accountOrEmail === "string"
    ? accountSlotTag(accountOrEmail)
    : accountSlotTag(accountOrEmail?.email || "");
}

function activeCount(account) {
  return active.get(emailOf(account)) || 0;
}

function selectedAt(account) {
  return lastSelected.get(emailOf(account)) || 0;
}

function cooling(account, now) {
  const key = emailOf(account);
  const until = cooldownUntil.get(key) || 0;
  if (until && until <= now) {
    cooldownUntil.delete(key);
    return 0;
  }
  return until;
}

export function markPoolCooldown(account, retryAfter = null, { now = Date.now(), defaultMs = 60_000 } = {}) {
  const key = emailOf(typeof account === "string" ? { email: account } : account);
  if (!key.includes("@")) return 0;
  const seconds = Number(retryAfter);
  const waitMs = Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds, 3600) * 1000
    : defaultMs;
  const until = now + waitMs;
  cooldownUntil.set(key, until);
  return until;
}

export function clearPoolCooldown(account) {
  cooldownUntil.delete(emailOf(typeof account === "string" ? { email: account } : account));
}

export function orderPoolAccounts(accounts, {
  preferredSlot = "",
  balanced = true,
  rateLimited = () => false,
  now = Date.now(),
} = {}) {
  const list = Array.isArray(accounts)
    ? accounts.filter((account) => typeof account?.email === "string" && account.email.includes("@"))
    : [];
  if (list.length < 2) return list.slice();

  const start = cursor++ % list.length;
  const rotation = [...list.slice(start), ...list.slice(0, start)];
  const rank = new Map(rotation.map((account, index) => [account, index]));
  const preferredIndex = preferredSlot
    ? list.findIndex((account) => slotOf(account) === preferredSlot)
    : -1;

  const score = (account) => ({
    limited: rateLimited(account) || Boolean(cooling(account, now)) ? 1 : 0,
    active: activeCount(account),
    selected: selectedAt(account),
    preferred: slotOf(account) === preferredSlot ? 0 : 1,
    rank: rank.get(account) ?? Number.MAX_SAFE_INTEGER,
  });

  return list.slice().sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    return sa.limited - sb.limited ||
      (!balanced && preferredIndex >= 0 ? sa.preferred - sb.preferred : 0) ||
      sa.active - sb.active ||
      sa.selected - sb.selected ||
      sa.preferred - sb.preferred ||
      sa.rank - sb.rank;
  });
}

export function acquirePoolAccount(account, { now = Date.now() } = {}) {
  const key = emailOf(account);
  if (!key) return;
  active.set(key, (active.get(key) || 0) + 1);
  lastSelected.set(key, now);
}

export function releasePoolAccount(account) {
  const key = emailOf(account);
  if (!key) return;
  const next = (active.get(key) || 0) - 1;
  if (next > 0) active.set(key, next);
  else active.delete(key);
}

export function releasePoolAccountWhenDone(response, account) {
  if (!response || !response.body || typeof response.body.getReader !== "function") {
    releasePoolAccount(account);
    return response;
  }

  const reader = response.body.getReader();
  let released = false;
  let timer = null;
  const release = () => {
    if (released) return;
    released = true;
    if (timer) clearTimeout(timer);
    releasePoolAccount(account);
  };
  timer = setTimeout(release, 10 * 60 * 1000);
  timer.unref?.();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(part.value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      try { await reader.cancel(reason); } catch {}
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function resetPoolScheduler() {
  active.clear();
  lastSelected.clear();
  cooldownUntil.clear();
  cursor = 0;
}

export function poolSchedulerSnapshot() {
  return {
    active: Object.fromEntries(active),
    lastSelected: Object.fromEntries(lastSelected),
    cooldownUntil: Object.fromEntries(cooldownUntil),
    cursor,
  };
}
