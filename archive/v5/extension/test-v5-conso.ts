/**
 * facts 侧单测(v5 §6): 梳理闸门 · 三 op 应用 · 曝光衰减(机制不是上限) · 召回即恢复 · 装载排序
 */
import { consolidateDue, applyConsolidation, factsForLoad, factsForLoadBudgeted, markFactsLoaded, retainFact, settleFact, searchFacts, FACT_EXPOSURE_MAX, getFactsDb } from "./db.ts";

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
const SC = "v5conso";
const fdb = getFactsDb();
fdb.prepare("DELETE FROM consolidation_log WHERE scope=?").run(SC);

// ===== 闸门 =====
t("闸门: 无 log 且 active<12 → false", consolidateDue(SC) === false);
const ids: string[] = [];
for (let i = 0; i < 12; i++) ids.push(settleFact(`梳理探针事实第${i}号内容`, null, SC, "new").id!);
t("闸门: active≥12 首触 → true", consolidateDue(SC) === true);
fdb.prepare("INSERT INTO consolidation_log(ts, scope, ops_json, model, stats_json) VALUES (?,?,?,?,?)").run(new Date().toISOString(), SC, "[]", "test", "{}");
t("闸门: 24h 内梳理过 → false", consolidateDue(SC) === false);
fdb.prepare("DELETE FROM consolidation_log WHERE scope=?").run(SC);
fdb.prepare("INSERT INTO consolidation_log(ts, scope, ops_json, model, stats_json) VALUES (?,?,?,?,?)").run(new Date(Date.now() - 2 * 86400000).toISOString(), SC, "[]", "test", "{}");
t("闸门: 旧 log + 新增≥8 → true", consolidateDue(SC) === true);

// ===== 三 op =====
const m1 = settleFact("旧口径为甲方案", "decision", SC, "new").id!;
const m2 = settleFact("另一条独立的决策记录乙", "decision", SC, "new").id!;
const e1 = settleFact("临时窗口本周五关闭", "env", SC, "new").id!;
const r = applyConsolidation([
  { op: "merge", ids: [m1, m2], merged: "旧口径为甲方案(含补充)" },
  { op: "expire", ids: [e1] },
  { op: "unknown", ids: [m1] },
], SC, "test");
const st = (id: string) => (fdb.prepare("SELECT status FROM facts WHERE id=?").get(id) as { status: string } | undefined)?.status;
const mergedText = (fdb.prepare("SELECT content FROM facts WHERE id=?").get(m1) as { content: string }).content;
t("merge+expire 生效, 未知 op 忽略", r.applied === 2 && st(e1) === "expired" && [st(m1), st(m2)].includes("active") && [st(m1), st(m2)].includes("archived") && mergedText === "旧口径为甲方案(含补充)");
t("梳理审计落 consolidation_log", (fdb.prepare("SELECT COUNT(*) n FROM consolidation_log WHERE scope=?").get(SC) as { n: number }).n >= 1);

// ===== 曝光衰减 =====
const A = retainFact("衰减探针A项目专用配置项", null, SC, null).id;
retainFact("衰减探针B全局通用配置项", null, "global", null);
const C = retainFact("衰减探针C偶尔被用配置项", null, SC, null).id;
t("初始: 全部装载", ["A", "B", "C"].every((k) => factsForLoad(SC).some((f) => f.content.includes(`衰减探针${k}`))));
for (let i = 0; i < FACT_EXPOSURE_MAX; i++) markFactsLoaded([{ id: A }, { id: C }]);
t(`曝光≥${FACT_EXPOSURE_MAX} 且零召回 → 转按需(不装载, 不删)`, !factsForLoad(SC).some((f) => f.id === A) && st(A) === "active");
t("global 条目不衰减", factsForLoad(SC).some((f) => f.scope === "global" && f.content.includes("衰减探针B")));
(await import("./recall.ts")).searchAll("衰减探针C", { scope: SC });
t("被召回一次即恢复装载", factsForLoad(SC).some((f) => f.id === C));
t("衰减条目仍可 recall 搜到", searchFacts("衰减探针A项目专用").some((f) => f.id === A));
t("衰减条目同文 retain → dup(不重复新建)", retainFact("衰减探针A项目专用配置项", null, SC, null).status === "dup");
const sorted = factsForLoadBudgeted(SC, 100000).list;
t("装载排序: 高召回在前", sorted.findIndex((f) => f.id === C) < sorted.findIndex((f) => f.id === ids[0]));
t("曝光计数落 counters_json", (JSON.parse((fdb.prepare("SELECT counters_json c FROM facts WHERE id=?").get(A) as { c: string }).c).exposure ?? 0) === FACT_EXPOSURE_MAX);

for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
