/**
 * build.ts — 运行态指纹(设计 v5 §12.1 / Q9)
 *
 * 装载段首行 = `carliber-memory v5.0.0 · 代码 <git 短哈希>[+] · 加载于 MM-DD HH:mm`。
 * 进程启动后算一次并缓存; /reload 或重启必变。改扩展代码后的验收 = 核对这一行。
 * 2026-12-17 实测: 用户常用 pi 进程 20h38m 未重启, 当天 5 个 commit 从未在用户实际使用的进程里运行过。
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const VERSION = "5.0.0";
const ROOT = join(import.meta.dirname, "..");
let cached: string | null = null;

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
}

export function buildTag(): string {
  if (cached) return cached;
  let rev = "nogit";
  let dirty = false;
  try {
    rev = git(["rev-parse", "--short", "HEAD"]).trim();
    dirty = git(["status", "--porcelain"]).trim().length > 0;
  } catch { /* 无 git 环境: 只报版本号 */ }
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    .format(new Date()).slice(5);
  cached = `carliber-memory v${VERSION} · 代码 ${rev}${dirty ? "+" : ""} · 加载于 ${local}`;
  return cached;
}
