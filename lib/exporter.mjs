import { chmod, mkdir, writeFile } from "node:fs/promises";
import { safeAccountName } from "./credentials.mjs";
import { isPoolRecord } from "./pool-account.mjs";
import { defaultAccountsExportPath, poolOutputDir } from "./pool-paths.mjs";
import { listPool } from "./pool-vault.mjs";

function validField(value, label) {
  if (typeof value !== "string" || /[\r\n\0]/.test(value))
    throw new Error(`${label}含有不支持导出的字符`);
  return value;
}

export function formatAccountsTxt(rows) {
  const records = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isPoolRecord(row)) continue;
    const email = validField(row.email, "邮箱").trim().toLowerCase();
    const password = validField(row.password, "密码");
    const totp = validField(row.totp, "2FA 密钥");
    const accessToken = validField(row.accessToken, "访问令牌");
    if (!email || !accessToken) continue;
    if (/-{3,}/.test(password) || /-{3,}/.test(totp)) {
      throw new Error(`${safeAccountName(email)} 的密码或 2FA 密钥含有“----”，无法无损导出`);
    }
    records.push({ email, password, totp, accessToken });
  }
  records.sort((a, b) => a.email.localeCompare(b.email));
  return records.length
    ? records.map((r) => r.password
      ? `${r.email}----${r.password}----${r.totp}----${r.accessToken}`
      : JSON.stringify({ email: r.email, access_token: r.accessToken })).join("\n") + "\n"
    : "";
}

export async function writeAccountsTxt(path, text) {
  if (typeof path !== "string" || !path.trim()) throw new Error("没有选择导出文件");
  if (!text) throw new Error("本机号池中没有可导出的账号");
  await writeFile(path, text, { mode: 0o600, encoding: "utf8" });
  try { await chmod(path, 0o600); } catch {}
  return path;
}

export async function exportAccountsToFile({
  path = "",
  read = listPool,
  signal,
} = {}) {
  const rows = await read();
  const text = formatAccountsTxt(rows);
  if (!text) return { cancelled: false, count: 0, path: "" };
  if (signal?.aborted) return { cancelled: true, count: 0, path: "" };
  let target = path;
  if (!target) {
    const outputDir = poolOutputDir();
    await mkdir(outputDir, { recursive: true, mode: 0o700 });
    try { await chmod(outputDir, 0o700); } catch {}
    target = defaultAccountsExportPath();
  }
  await writeAccountsTxt(target, text);
  return {
    cancelled: false,
    count: text.trimEnd().split("\n").filter(Boolean).length,
    path: target,
  };
}
