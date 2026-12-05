import { createHash } from "node:crypto";
import { safeAccountName } from "./credentials.mjs";

export const POOL_PROVIDER = "gptpool";
export const POOL_MARKER = "gptpool-local-account-v1";
export const POOL_SLOT_RE = /^s[0-9a-f]{10}$/;

export function normalizePoolEmail(email) {
  return String(email || "").trim().toLowerCase();
}

export function accountSlotTag(email) {
  const normalized = normalizePoolEmail(email);
  return "s" + createHash("sha256").update(normalized).digest("hex").slice(0, 10);
}

export function formatAccountSlotLabel(email) {
  const normalized = normalizePoolEmail(email);
  if (!normalized || !normalized.includes("@")) return "GPT 号池账号";
  const suffix = ` · ${accountSlotTag(normalized)}`;
  const prefix = safeAccountName(normalized).slice(0, Math.max(0, 120 - suffix.length));
  return prefix + suffix;
}

export function poolSlotFromAuth(auth) {
  const slot = auth?.metadata?.poolSlot;
  return typeof slot === "string" && POOL_SLOT_RE.test(slot) ? slot : "";
}

export function isPoolRecord(item) {
  return typeof item?.email === "string" && item.email.includes("@") &&
    typeof item?.password === "string" &&
    typeof item?.totp === "string" &&
    typeof item?.accessToken === "string" && item.accessToken.length > 0;
}
