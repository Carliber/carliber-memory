/**
 * paths.ts — 会话文件定位(无依赖, 供 task.ts / handoff.ts 共用, 避免循环 import)
 * pi 会话目录与 cwd 编码规则(实测 dist/migrations.js): -- + 去开头一个 /或\ + 其余 / \ : → - + --
 * 例: /Users/a/b → --Users-a-b--;  C:\Users\x → --C--Users-x--
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const PI_SESSIONS_DIR = process.env.CARLIBER_PI_SESSIONS_DIR ?? join(homedir(), ".pi", "agent", "sessions"); // env 仅供测试沙箱

export function sessionJsonlPath(cwd: string, sessionKey: string): string {
  const safe = "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  return join(PI_SESSIONS_DIR, safe, `${sessionKey}.jsonl`);
}
