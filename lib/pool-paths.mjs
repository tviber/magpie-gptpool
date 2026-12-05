import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const POOL_HOME_ENV = "MAGPIE_GTPOOL_HOME";
export const POOL_OUTPUT_ENV = "MAGPIE_GTPOOL_OUTPUT_DIR";
export const POOL_DATA_DIRNAME = ".magpie-gptpool";
export const POOL_RESULTS_DIRNAME = "results";

export function poolDir() {
  return resolve(process.env[POOL_HOME_ENV] || join(homedir(), POOL_DATA_DIRNAME));
}

export function poolOutputDir() {
  const configured = String(process.env[POOL_OUTPUT_ENV] || "").trim();
  if (!configured) return join(poolDir(), POOL_RESULTS_DIRNAME);
  if (!isAbsolute(configured))
    throw new Error(`${POOL_OUTPUT_ENV} 必须是绝对路径`);
  return resolve(configured);
}

export function defaultAccountsExportPath(now = new Date()) {
  const date = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const stamp = date.toISOString()
    .replace(/[-:]/g, "")
    .replace("T", "-")
    .replace(/\.\d{3}Z$/, "");
  return join(poolOutputDir(), `gptpool-accounts-${stamp}-${randomBytes(3).toString("hex")}.txt`);
}
