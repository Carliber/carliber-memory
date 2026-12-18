/**
 * settle.mjs — 会话退出结账脚本(独立 node 进程, 被 pi 宿主 spawn)
 * 用法: node settle.mjs <session_key> <cwd>
 * v5(docs/DESIGN-v5.md §4.3): 1) 读会话 jsonl 生成确定性交接(100% 可产出, 脱敏) 并补 ended_at
 *                            2) 67 qwen4 判别式升级一次; 失败保留降级版(dirty=1), 不抛出静默退出
 * 认 CARLIBER_STATE_DIR(测试沙箱); 旧版「只看尾部 60 行拨 glm 写一句话」已废(48% 异常占位 + 1 条含口令明文)。
 */
import { settleSession, upgradeHandoffFor } from "./handoff.ts";

const [sessionKey, cwd = ""] = process.argv.slice(2);
if (!sessionKey) process.exit(0);
try {
  await settleSession(sessionKey, cwd, "");
} catch { /* 会话文件不可读等: 下次开账 backfillStale 补 */ }
try {
  await Promise.race([upgradeHandoffFor(sessionKey), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 45_000))]);
} catch { /* 保留降级版 */ }
process.exit(0);
