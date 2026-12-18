/**
 * settle.mjs — 会话退出结账(独立 node 进程, 被 pi 宿主 spawn)
 * 用法: node settle.mjs <session_key> <cwd>
 * 生成确定性降级版交接(100% 可产出, 脱敏) + 补 ended_at; 认 CARLIBER_STATE_DIR; 零模型。
 */
import { settleSession } from "./core/handoff.ts";

const [sessionKey, cwd = ""] = process.argv.slice(2);
if (!sessionKey) process.exit(0);
try {
  await settleSession(sessionKey, cwd, { final: true });
} catch { /* 会话文件不可读等: 下次开账 backfillStale 补 */ }
process.exit(0);
