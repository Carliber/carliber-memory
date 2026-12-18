/**
 * backfill-handoff.mjs — 存量会话交接回填(设计 v5 §13 P1; 用户 2026-12-17「全做」授权)
 * 对 sessions 表里已有 pi 会话文件、尚无 handoff 的行, 读会话文件生成确定性交接(降基版, 脱敏), dirty=1。
 * 用法: CARLIBER_ALLOW_REAL=1 node extension/backfill-handoff.mjs        # 全部
 *       CARLIBER_ALLOW_REAL=1 node extension/backfill-handoff.mjs --limit 50
 * 只处理会话文件存在的行; 不改 ended_at/summary 以外的东西。大文件流式读取, 每 20 个报一次进度。
 */
import { existsSync } from "node:fs";
import { getTasksDb } from "./task.ts";
import { settleSession } from "./handoff.ts";
import { sessionJsonlPath } from "./paths.ts";

if (process.env.CARLIBER_ALLOW_REAL !== "1") { console.error("真库脚本需显式 CARLIBER_ALLOW_REAL=1"); process.exit(2); }
const limit = Number(/--limit\s+(\d+)/.exec(process.argv.join(" "))?.[1] ?? 0) || Infinity;
const ALL = process.argv.includes("--all"); // 重做全部已结账会话(降级版规则更新后用)
const rows = getTasksDb().prepare(`SELECT session_key k, cwd FROM sessions WHERE ${ALL ? "1=1" : "handoff IS NULL"} AND ended_at IS NOT NULL AND session_key NOT LIKE 'zcode:%' AND cwd IS NOT NULL AND cwd != '' ORDER BY started_at`).all();
const todo = rows.filter((r) => existsSync(sessionJsonlPath(r.cwd, r.k)));
console.log(`待回填 ${Math.min(todo.length, limit)} / 可回填 ${todo.length} / 无交接 ${rows.length}(无会话文件的 ${rows.length - todo.length} 行跳过)`);
let n = 0, fail = 0; const t0 = Date.now();
for (const r of todo.slice(0, limit)) {
  try { await settleSession(r.k, r.cwd, ""); n++; }
  catch (e) { fail++; console.log(`  ✗ ${r.k.slice(0, 24)}: ${String(e && e.message || e).slice(0, 80)}`); }
  if ((n + fail) % 20 === 0) console.log(`  … ${n + fail}/${Math.min(todo.length, limit)} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
const left = (getTasksDb().prepare("SELECT COUNT(*) c FROM sessions WHERE handoff IS NULL AND ended_at IS NOT NULL AND session_key NOT LIKE 'zcode:%' AND cwd IS NOT NULL AND cwd != ''").get()).c;
console.log(`回填完成: 成功 ${n}, 失败 ${fail}, 耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s; 仍无交接 ${left} 行(无会话文件)`);
