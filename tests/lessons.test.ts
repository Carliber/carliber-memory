/**
 * tests/lessons.test.ts — A4 门禁/零 pending / A13 升降级 / 常驻 / 梳理 / 撤销
 * 运行: CARLIBER_TEST=1 CARLIBER_STATE_DIR=<沙箱> node tests/lessons.test.ts
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-lessons-"));
const agentsMd = join(process.env.CARLIBER_STATE_DIR, "AGENTS.md");
writeFileSync(agentsMd, "## 规则\n\n- 禁止使用自带密码明文写入脚本文件\n");
process.env.CARLIBER_AGENTS_MD = agentsMd;

const { getDb } = await import("../extension/core/base.ts");
const ST = await import("../extension/core/store.ts");
const L = await import("../extension/core/lessons.ts");

let pass = 0;
let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}
const scope = "p:test";

// ---- 门禁四查 ----
const bad1 = L.insertLesson({ title: "泛词教训", advice: "x", severity: "low", keywords: ["write"], scope });
t("门禁: 裸泛词 pattern 拒", !bad1.ok && /裸泛词/.test(bad1.reason ?? ""));
const bad2 = L.insertLesson({ title: "多行建议", advice: "a\nb\nc\nd", severity: "low", keywords: ["zz1"], scope });
t("门禁: advice 超 3 行拒", !bad2.ok && /3 行/.test(bad2.reason ?? ""));
const bad3 = L.insertLesson({ title: "空建议", advice: "  ", severity: "low", keywords: ["zz2"], scope });
t("门禁: advice 空拒", !bad3.ok);
const bad4 = L.insertLesson({ title: "坏正则", advice: "x", severity: "low", trigger: { type: "argsRegex", tools: ["bash"], pattern: "(" }, scope });
t("门禁: 不可编译拒", !bad4.ok && /不可编译/.test(bad4.reason ?? ""));
const bad5 = L.insertLesson({ title: "坏内置", advice: "x", severity: "low", trigger: { type: "builtin", name: "nope" }, scope });
t("门禁: 内置白名单外拒", !bad5.ok && /白名单/.test(bad5.reason ?? ""));
const ok1 = L.insertLesson({ title: "危险删除命令核对", advice: "先列出目标核对授权", severity: "high", keywords: ["drop table"], scope });
t("门禁通过: 落即 active", ok1.ok && L.getLesson(ok1.id)?.status === "active");
const dup1 = L.insertLesson({ title: "另一标题", advice: "先核对目标", severity: "low", keywords: ["drop table"], scope });
t("门禁: 同 pattern 拒(归一化)", !dup1.ok && !!dup1.dupOf);
const dup2 = L.insertLesson({ title: "危险删除命令核对", advice: "先核对目标", severity: "low", keywords: ["zz3"], scope });
t("门禁: 标题近似拒", !dup2.ok && /标题近似/.test(dup2.reason ?? ""));
const ag = L.insertLesson({ title: "禁止使用自带密码明文写入脚本文件", advice: "先核对目标", severity: "low", keywords: ["zz4"], scope });
t("门禁: 与 AGENTS.md 规则去重拒", !ag.ok && /AGENTS/.test(ag.reason ?? ""));
t("零 pending: gate 拒只写 gate_log 不落 records", (() => {
  const n = Number((getDb().prepare("SELECT COUNT(*) n FROM gate_log").get() as { n: number }).n);
  const recs = ST.listRecs("lesson", { scopes: [scope] }).length;
  return n >= 5 && recs === 1;
})());

// ---- 通道 / delivery ----
const sem = L.insertLesson({ title: "语义行为准则探针", advice: "先确认再动手", severity: "medium", scope });
const semL = L.getLesson(sem.id)!;
t("无 keywords -> semantic 通道(起草 agent 非常驻)", semL.trigger.type === "semantic" && semL.delivery === "semantic" && semL.counters.failure === 0);
const cor = L.insertLesson({ title: "纠正先问再猜原则", advice: "先问清楚再猜", severity: "medium", scope, origin: "correction" });
t("v7 常驻门槛: 纠正 semantic 不再自动常驻", cor.ok && L.getLesson(cor.id)!.delivery === "semantic");
const resKw = L.insertLesson({ title: "带词常驻探针", advice: "永远先备份", severity: "medium", keywords: ["my-resident-kw"], scope, resident: true });
t("resident=true 带 keywords 也常驻(A7)", resKw.ok && L.getLesson(resKw.id)!.delivery === "always" && L.getLesson(resKw.id)!.trigger.type === "argsRegex");
const hitL = L.insertLesson({ title: "词面命中探针", advice: "修改前小心 zztrigger", severity: "low", keywords: ["zztrigger"], scope });
t("有 keywords -> hit 通道", hitL.ok && L.getLesson(hitL.id)!.delivery === "hit");
t("配额: low1/medium2/high3/critical∞", L.quotaFor("low") === 1 && L.quotaFor("medium") === 2 && L.quotaFor("high") === 3 && L.quotaFor("critical") === Infinity);

// ---- A13 升降级 ----
const low = L.insertLesson({ title: "低级失败升级探针", advice: "必须先核对", severity: "low", keywords: ["zzfail"], scope });
const lid = low.ok ? low.id : "";
L.recordFailure(lid, "x"); L.recordFailure(lid, "x");
t("failure 2 次不升级", L.getLesson(lid)!.severity === "low");
L.recordFailure(lid, "x");
t("failure 3 次升一级(low→medium)", L.getLesson(lid)!.severity === "medium");
L.recordFailure(lid, "x"); L.recordFailure(lid, "x");
t("failure 4/5 次不再升(A13)", L.getLesson(lid)!.severity === "medium");
L.recordFailure(lid, "x");
t("failure 6 次再升一级(medium→high)", L.getLesson(lid)!.severity === "high");
L.recordFailure(lid, "x"); L.recordFailure(lid, "x"); L.recordFailure(lid, "x");
t("普通教训多失败永不升 critical", L.getLesson(lid)!.severity === "high");

const hi = L.insertLesson({ title: "不可逆不可升普通", advice: "先核对", severity: "high", keywords: ["truncate"], scope });
const hid = hi.ok ? hi.id : "";
L.recordHit(hid, "bash «truncate x»");
t("不可逆族 high 首次命中: candidate 但不 critical", L.getLesson(hid)!.severity === "high" && L.getLesson(hid)!.criticalCandidate);
L.recordHit(hid, "bash «truncate y»");
t("不可逆族 high 二次真实命中 -> critical 硬闸", L.getLesson(hid)!.severity === "critical");
const mid = L.insertLesson({ title: "普通命中多不升", advice: "先看文档再改", severity: "high", keywords: ["zznotirr"], scope });
for (let i = 0; i < 5; i++) L.recordHit(mid.id, "bash «zznotirr»");
t("非不可逆 high 多命中不升 critical", L.getLesson(mid.id)!.severity === "high");

// ---- 否决 / veto ----
const vetoL = L.insertLesson({ title: "将被否决的教训", advice: "先核对目标", severity: "low", keywords: ["zzveto"], scope });
const okReject = L.rejectLesson(vetoL.id, "用户说这条不对");
t("否决 -> 归档 + 30 天 veto", okReject && L.getLesson(vetoL.id)!.status === "archived");
const reAdd = L.insertLesson({ title: "否决后同词再加", advice: "先核对目标", severity: "low", keywords: ["zzveto"], scope });
t("否决后同 pattern 30 天内不得再加", !reAdd.ok && /否决/.test(reAdd.reason ?? ""));
const vetoSem = L.insertLesson({ title: "测试输入语义教训", advice: "先核对目标", severity: "medium", scope });
L.rejectLesson(vetoSem.id, "误判");
const reSem = L.insertLesson({ title: "测试输入语义教训", advice: "先核对目标", severity: "medium", scope });
t("否决后同标题语义教训 30 天内不得再加", vetoSem.ok && !reSem.ok && /否决/.test(reSem.reason ?? ""));

// ---- 自动常驻 ----
const autoUp = L.insertLesson({ title: "语义失败不再自动常驻", advice: "先确认", severity: "medium", scope });
L.recordFailure(autoUp.id, "x");
const ar1 = L.autoResident(scope);
t("v7 常驻门槛: semantic failure≥1 不再自动常驻", !ar1.on.includes(autoUp.id) && L.getLesson(autoUp.id)!.delivery === "semantic");
const autoDown = L.insertLesson({ title: "用户明确常驻不自动卸探针", advice: "先核对目标", severity: "medium", scope, origin: "correction", resident: true });
getDb().prepare("UPDATE records SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86400000).toISOString(), autoDown.id);
const ar2 = L.autoResident(scope);
t("用户明确要求(resident=true -> user_resident)的常驻不被 30 天自动卸", !ar2.off.includes(autoDown.id) && L.getLesson(autoDown.id)!.delivery === "always");
getDb().prepare("INSERT INTO records(id, kind, scope, status, title, body, data, counters, created_at, version) VALUES (?,?,?,?,?,?,?,?,?,1)")
  .run("l:legacy-always", "lesson", scope, "active", "旧常驻自动卸探针", "先核对目标",
    JSON.stringify({ trigger: { type: "semantic" }, delivery: "always", severity: "medium", origin: "correction" }),
    JSON.stringify({ hit: 0, failure: 0, recall: 0 }), new Date(Date.now() - 31 * 86400000).toISOString());
const ar3 = L.autoResident(scope);
t("无 user_resident 标记的旧常驻 30 天零 failure hit<5 -> 自动卸常驻", ar3.off.includes("l:legacy-always") && L.getLesson("l:legacy-always")!.delivery === "semantic");

// ---- 装载预算 / 常驻不淘汰 ----
for (let i = 0; i < 6; i++) {
  getDb().prepare("INSERT INTO records(id, kind, scope, status, title, body, data, counters, created_at, version) VALUES (?,?,?,?,?,?,?,?,?,1)")
    .run(`l:manual-res-${i}`, "lesson", scope, "active", `常驻条目${i}`, "这是一条常驻行为准则建议文本".repeat(4),
      JSON.stringify({ trigger: { type: "semantic" }, delivery: "always", severity: "low", origin: "correction" }),
      JSON.stringify({ hit: 0, failure: 0, recall: 0 }), new Date().toISOString());
}
const rl = L.listResidentLessons(scope, 300);
t("常驻按预算装, 装不下报 hidden 不淘汰", rl.list.length >= 1 && rl.hidden > 0 && rl.chars <= 300);

// ---- 梳理: 死条归档 / 合并 / 语义转词面 ----
const dead = L.insertLesson({ title: "三十天无命中死条", advice: "先核对目标", severity: "low", keywords: ["zzdead"], scope });
getDb().prepare("UPDATE records SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 40 * 86400000).toISOString(), dead.id);
const deadIds = L.sweepDeadLessons(scope);
t("梳理: hit=0 age>30d 归档", deadIds.includes(dead.id) && L.getLesson(dead.id)!.status === "archived");

const m1 = `l:manual-merge-1`; const m2 = `l:manual-merge-2`;
for (const [id, title, hit] of [[m1, "语义合并甲条目丙丁", 1], [m2, "语义合并甲条目丙丁戊", 5]] as Array<[string, string, number]>) {
  getDb().prepare("INSERT OR REPLACE INTO records(id, kind, scope, status, title, body, data, counters, created_at, version) VALUES (?,?,?,?,?,?,?,?,?,1)")
    .run(id, "lesson", scope, "active", title, "x", JSON.stringify({ trigger: { type: "semantic" }, delivery: "semantic", severity: "low", origin: "agent" }),
      JSON.stringify({ hit, failure: 0, recall: 0 }), new Date().toISOString());
}
const sweepRes = L.lessonSweep(scope, true);
t("梳理: 同标题 bigram 合并留命中多者", !!sweepRes && L.getLesson(m1)!.status === "archived" && L.getLesson(m2)!.counters.hit === 6);
t("梳理 7 天闸门: 刚跑过不再跑", L.lessonSweep(scope) === null);

// semanticToHit: 同一 token 命中片段 ≥3
const sk = L.insertLesson({ title: "语义转词面探针", advice: "先核对目标", severity: "low", scope });
for (let i = 0; i < 3; i++) L.recordHit(sk.id, "bash «zzconvtoken x»");
const sr2 = L.lessonSweep(scope, true);
const skAfter = L.getLesson(sk.id)!;
t("梳理: 语义层同 token ≥3 -> 补 argsRegex 转 hit", !!sr2 && skAfter.trigger.type === "argsRegex" && skAfter.delivery === "hit");

// ---- applySemanticOutcome ----
const sres = L.applySemanticOutcome({ hits: [{ id: sem.id, score: -0.5 }], weak: [autoUp.id] });
t("语义结果: hit → hit++/recall++", sres.length === 1 && L.getLesson(sem.id)!.counters.hit === 1 && L.getLesson(sem.id)!.counters.recall === 1);
t("语义结果: weak → 只 recall++", L.getLesson(autoUp.id)!.counters.recall >= 1);

// ---- revert ----
const rvScope = scope;
const rvLesson = L.insertLesson({ title: "撤销探针", advice: "先核对目标", severity: "low", keywords: ["zzrevert"], scope: rvScope });
L.recordFailure(rvLesson.id, "x"); L.recordFailure(rvLesson.id, "x"); L.recordFailure(rvLesson.id, "x");
t("撤销前: failure 3 次已升 medium", L.getLesson(rvLesson.id)!.severity === "medium");
const rv = ST.revertLast(rvLesson.id, "user");
t("revert: 最近一次变更前快照恢复(回到 low)", rv.ok && L.getLesson(rvLesson.id)!.severity === "low");
const evTypes = ST.listEvents(rvLesson.id, 3).map((e) => e.type);
t("revert: 追加 revert.done 事件", evTypes[0] === "revert.done");
t("revert: 无更多可撤销时返回错误", (() => { const x = ST.revertLast("l:nope"); return !x.ok; })());

console.log(`\nlessons: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
