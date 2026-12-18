/** paths.ts — pi 会话 jsonl 路径定位(env 运行时读取, 测试沙箱用) + ZCode 会话键 */
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

export function piSessionsDir(): string {
  return process.env.CARLIBER_PI_SESSIONS_DIR ?? join(homedir(), ".pi", "agent", "sessions");
}

export function sessionJsonlPath(cwd: string, sessionKey: string): string {
  const safe = "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  return join(piSessionsDir(), safe, `${sessionKey}.jsonl`);
}

/** ZCode 会话键: 路径 hash 防不同目录同名项目撞 key(旧版 basename 撞名); realpath 统一 /var vs /private/var */
export function zcodeSessionKey(cwd: string): string {
  let norm = String(cwd ?? "");
  try { norm = realpathSync(norm); } catch { /* 不存在则用原串 */ }
  norm = norm.replace(/[/\\]+$/, "") || "/";
  return `zcode:${createHash("sha1").update(norm).digest("hex").slice(0, 10)}`;
}
