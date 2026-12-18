/**
 * cleanup-v5.mjs — 一次性真库清理(设计 v5 §14-6; 用户 2026-12-17「全做」授权)
 * 用法: dry-run  node extension/cleanup-v5.mjs --dry
 *       真跑    CARLIBER_ALLOW_REAL=1 node extension/cleanup-v5.mjs --apply   (三库 .backup 备份先行)
 * 清理项(2026-12-17 实测证据见 docs/DESIGN-v5.md §0 Q8/Q11):
 *   ① tmp* 壳项目(0 任务, 测试产物)及其 sessions 行
 *   ② 无对应 pi 会话文件、也非 zcode:* 的污染 sessions 行(无沙箱测试产物; 1237 行里 712 行曾被标「(异常结束)」)
 *   ③ tongxl 壳项目: 任务归属 → 无项目(project_id NULL), 再删壳
 *   ④ 摘要含口令明文的会话行 → 摘要置为「(已清理: 含敏感信息)」
 *   ⑤ call_log 脏行(kind='0.0'/'1.0', 旧版 logCall 少传参数所致)
 */
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { readdirSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DIR = process.env.CARLIBER_STATE_DIR ?? join(homedir(), ".local", "state", "carliber-memory");
const APPLY = process.argv.includes("--apply");
if (APPLY && process.env.CARLIBER_ALLOW_REAL !== "1") { console.error("真跑需显式 CARLIBER_ALLOW_REAL=1"); process.exit(2); }

// 真跑前先走一次 v5 开库迁移(交接列 / pending→active / channel 回填), 否则后续 SQL 引用的列不存在
if (APPLY) {
  (await import("./task.ts")).getTasksDb();
  (await import("./store.ts")).getLessonsDb();
  (await import("./db.ts")).getFactsDb();
}
const SESS = join(homedir(), ".pi", "agent", "sessions");
const realKeys = new Set(readdirSync(SESS).flatMap((d) => {
  try { return readdirSync(join(SESS, d)).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)); } catch { return []; }
}));
const open = (name) => new DatabaseSync(join(DIR, name), { readOnly: !APPLY });
const T = open("tasks.db"); const L = open("lessons.db");
const n = (x) => String(x).padStart(5);
const log = (step, msg) => console.log(`${APPLY ? "[应用]" : "[预演]"} ${step} ${msg}`);

// 备份先行
if (APPLY) {
  const dst = join(DIR, "backups", `v5-cleanup-${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`);
  mkdirSync(dst, { recursive: true });
  for (const db of ["tasks.db", "facts.db", "lessons.db"]) execFileSync("sqlite3", [join(DIR, db), `.backup ${join(dst, db)}`]);
  console.log(`[备份] 三库快照 → ${dst}`);
}

// ① tmp* 壳项目
const shells = T.prepare("SELECT id, name FROM projects WHERE name LIKE 'tmp%' AND id NOT IN (SELECT project_id FROM tasks WHERE project_id IS NOT NULL)").all();
log("①tmp 壳项目", `${shells.length} 个: ${shells.map((s) => s.name).slice(0, 6).join(", ")}${shells.length > 6 ? " …" : ""}`);
if (APPLY && shells.length) {
  const ids = shells.map((s) => s.id);
  T.prepare(`DELETE FROM sessions WHERE project_id IN (${ids.map(() => "?").join(",")})`).run(...ids);
  T.prepare(`DELETE FROM projects WHERE id IN (${ids.map(() => "?").join(",")})`).run(...ids);
}

// ② 污染 sessions 行
const all = T.prepare("SELECT session_key k FROM sessions").all();
const dirty = all.filter((r) => !realKeys.has(r.k) && !String(r.k).startsWith("zcode:"));
log("②污染 sessions 行", `${dirty.length} 行(总 ${all.length}, 真实会话文件 ${realKeys.size} 个)`);
if (APPLY && dirty.length) {
  T.prepare("DELETE FROM sessions WHERE session_key IN (" + dirty.map(() => "?").join(",") + ")").run(...dirty.map((r) => r.k));
}

// ③ tongxl 壳项目: 任务归属 → 无项目
const shell2 = T.prepare("SELECT id, name FROM projects WHERE name = 'tongxl'").all();
for (const s of shell2) {
  const cnt = (T.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id=?").get(s.id)).c;
  const scnt = (T.prepare("SELECT COUNT(*) c FROM sessions WHERE project_id=?").get(s.id)).c;
  log(`③${s.name} 壳项目`, `${cnt} 条任务 → 无项目; ${scnt} 行会话归属 → 无项目; 删壳`);
  if (APPLY) {
    T.prepare("UPDATE tasks SET project_id=NULL WHERE project_id=?").run(s.id);
    T.prepare("UPDATE sessions SET project_id=NULL WHERE project_id=?").run(s.id);
    T.prepare("DELETE FROM projects WHERE id=?").run(s.id);
  }
}

// ④ 含口令明文的摘要
// 只认「凭据词 + 紧跟 6 位以上口令形态字符串」; 讨论口吻(「密码是怎么加密」)与 [历史回填] 行不动
const LEAK = /(密码|口令|password|passwd|token)\s*[:：=是为]?\s*[A-Za-z0-9.@#!$%^&*_-]{6,}/i;
const cand = T.prepare("SELECT session_key k, summary s FROM sessions WHERE summary LIKE '%密码%' OR summary LIKE '%口令%' OR summary LIKE '%password%'").all();
const leak = cand.filter((x) => LEAK.test(x.s ?? "") && !/^\[历史回填\]/.test(x.s ?? "")).map((x) => ({ k: x.k, s: (x.s ?? "").slice(0, 24) }));
log("④含凭据形态摘要", `${leak.length} 行: ${leak.map((x) => `${x.k.slice(0, 16)}… «${x.s.replace(/[A-Za-z0-9.]{6,}/g, "***")}…»`).join(" | ")}`);
if (APPLY && leak.length) T.prepare("UPDATE sessions SET summary='(已清理: 含敏感信息)', handoff=NULL WHERE session_key IN (" + leak.map(() => "?").join(",") + ")").run(...leak.map((x) => x.k));

// ⑤ call_log 脏行
const bad = (L.prepare("SELECT COUNT(*) c FROM call_log WHERE kind IN ('0.0','1.0')").get()).c;
log("⑤call_log 脏行", `${bad} 行(kind=0.0/1.0)`);
if (APPLY && bad) L.prepare("DELETE FROM call_log WHERE kind IN ('0.0','1.0')").run();

console.log(APPLY ? "完成。" : "预演结束(未写库)。确认后: CARLIBER_ALLOW_REAL=1 node extension/cleanup-v5.mjs --apply");
