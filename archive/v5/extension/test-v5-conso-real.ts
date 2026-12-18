/**
 * test-v5-conso-real.ts — 真库只读体检探针(不进 run-tests; 2026-12-17 起教训梳理为纯确定性, 无「真实拨号梳理」可测)
 * 用法: CARLIBER_ALLOW_REAL=1 node extension/test-v5-conso-real.ts   # 只读: 三库规模/通道分布/梳理闸门/最近系统动作
 */
import { getLessonsDb, lessonStats, lessonSweepDue, listActions } from "./store.ts";
import { factsForLoadRaw, factsForLoad, getFactsDb } from "./db.ts";
import { getTasksDb } from "./task.ts";

getLessonsDb();
const scope = process.cwd().split("/").pop() ?? "";
console.log("== 真库只读体检 ==");
console.log("教训:", JSON.stringify(lessonStats(scope)));
console.log("梳理闸门到期:", lessonSweepDue(scope));
const facts = factsForLoadRaw(scope);
console.log(`facts(${scope}): active ${facts.length} 条, 装载 ${factsForLoad(scope).length} 条(其余转按需), 总字符 ${facts.reduce((s, f) => s + f.content.length, 0)}`);
console.log("facts 全局:", factsForLoadRaw("global").length, "条");
const t = getTasksDb();
console.log("任务:", JSON.stringify(t.prepare("SELECT status, COUNT(*) n FROM tasks GROUP BY status").all()));
console.log("会话:", JSON.stringify(t.prepare("SELECT COUNT(*) n, SUM(handoff IS NOT NULL) withHandoff, SUM(ended_at IS NULL) open FROM sessions").all()));
console.log("最近系统动作:", listActions(8).map((a) => `${a.ts.slice(5, 16)} [${a.scope || "全局"}] ${a.text}`).join("\n  "));
