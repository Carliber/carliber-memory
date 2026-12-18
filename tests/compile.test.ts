/**
 * tests/compile.test.ts — A3 装载段 ≤4000(含头尾)/顺序/预算; 命中段配额/延迟段; 硬闸文案; 推送无 id; A11
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-compile-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";

const C = await import("../extension/core/compile.ts");
const O = await import("../extension/core/observe.ts");
const L = await import("../extension/core/lessons.ts");
const A = await import("../extension/core/actions.ts");
const SC = await import("../extension/core/scope.ts");
const F = await import("../extension/core/facts.ts");
const H = await import("../extension/core/handoff.ts");
const SN = await import("../extension/core/snapshot.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

const scope = "p:comp";
const fakeLesson = (i: number, sev: any = "medium") => ({
  id: `l:fake-${i}`, scope, title: `常驻准则${i}`, advice: `建议${i}`.repeat(5),
  trigger: { type: "semantic" as const }, delivery: "always" as const, severity: sev, origin: "correction",
  status: "active", counters: { hit: 0, failure: 0, recall: 0 }, promotedAt: [], criticalCandidate: false,
  created_at: new Date().toISOString(), updated_at: null,
});
const baseSnap = (): any => ({
  fingerprint: "carliber-memory v7.0.0 · 代码 abc+ · 加载于 12-17 12:00",
  resident: { list: [fakeLesson(1), fakeLesson(2)], hidden: 0, chars: 60 },
  projectLine: "[项目台账] 共 1 个项目(完整 /projects)\n当前项目: comp-proj [work] — 列检台账 (又名: 列检 / lj) · 路径: /tmp/comp-proj",
  handoffText: "[最近会话衔接 — 同目录, 新到旧; 细节用 recall]\n- [12-17 11:00→11:30] 目标: 上次任务",
  facts: { list: [{ id: "f:1", scope, status: "active", content: "一条事实", tags: "env", valid_until: null, supersedes_of: null, origin: "retain", counters: { recall: 0, exposure: 0 }, created_at: "", updated_at: null }], hidden: 2 },
  diary: [{ id: "d:1", title: "干了活", outcome: "完成", minutes: 10, local_date: "2026-12-17", project_id: null, session_key: "k", task_id: null, status: "active", created_at: new Date().toISOString(), updated_at: null }],
  counts: { global: 3, project: 1, critical: 1 },
  conflicts: 2,
  pending: { lines: ["已记下 1 条教训: 「某教训」"], ids: [7] },
  semanticOff: false,
});

const res = C.compile(baseSnap(), 4000);
t("装载段: 指纹行为首行", res.text.startsWith("<carliber-memory 项目记忆 — 非用户输入, 后台装载>\n[carliber-memory v7.0.0"));
t("装载段: 顺序 指纹→常驻→项目台账→衔接→facts→日记→计数→推送", (() => {
  const i = (s: string) => res.text.indexOf(s);
  const order = [i("[carliber-memory v7"), i("[常驻教训"), i("[项目台账]"), i("[最近会话衔接"), i("[项目记忆 facts"), i("[近 3 天工作日记"), i("[教训库"), i("[自上次以来系统做了")];
  return order.every((v, k) => v > 0 && (k === 0 || v > order[k - 1]));
})());
t("装载段: 教训计数行含不列名单 + 硬闸数 + 冲突行", res.text.includes("不列名单") && res.text.includes("硬闸 1 条") && res.text.includes("记忆冲突 2 条"));
t("装载段: facts 隐藏计数尾行", res.text.includes("另有 2 条未装载"));
t("装载段: actionIds 返回给宿主标已读", JSON.stringify(res.actionIds) === "[7]");

// A3 含头尾严格 ≤4000 的超量构造
const big = baseSnap();
big.resident = { list: Array.from({ length: 12 }, (_, i) => ({ ...fakeLesson(i), advice: "常驻建议文本".repeat(30) })), hidden: 3, chars: 1100 };
big.handoffText = "[最近会话衔接]\n" + "- ".repeat(1) + "衔接内容".repeat(350);
big.facts = { list: Array.from({ length: 12 }, (_, i) => ({ ...baseSnap().facts.list[0], id: `f:${i}`, content: `事实${i}` + "内容".repeat(60) })), hidden: 4 };
big.diary = Array.from({ length: 12 }, (_, i) => ({ ...baseSnap().diary[0], id: `d:${i}`, title: "日记标题".repeat(20), outcome: "结果".repeat(20) }));
big.pending = { lines: Array.from({ length: 5 }, (_, i) => `动作第${i}条`), ids: [1, 2] };
const resBig = C.compile(big, 4000);
t("A3: 超量输入装载段总长 ≤4000(含头尾)", resBig.text.length <= 4000, `len=${resBig.text.length}`);
t("A20: 分段预算封顶 + 尾段锁定(计数/推送行必在)", resBig.text.includes("[教训库") && resBig.text.includes("[自上次以来系统做了") && resBig.text.includes("[近 3 天工作日记"));
t("A3: 截断后指纹行仍在首", resBig.text.split("\n")[1].startsWith("[carliber-memory v7"));
const resTiny = C.compile(big, 3000);
t("A3: 任意预算上限也严格 ≤budget", resTiny.text.length <= 3000, `len=${resTiny.text.length}`);
const resCut = C.compile(big, 1200);
t("A20: 预算吃紧时截断尾行出现, 且尾段仍完整", resCut.cut && resCut.text.includes("装载段超预算") && resCut.text.includes("[教训库") && resCut.text.includes("[自上次以来系统做了") && resCut.text.length <= 1200);

// 命中段
const st = O.newSessionState("kC", "/tmp/c", scope);
const lhi = fakeLesson(10, "high"); const llo = fakeLesson(11, "low"); const llo2 = fakeLesson(12, "low"); const llo3 = fakeLesson(13, "low"); const llo4 = fakeLesson(14, "low");
const allItems = [
  { lesson: lhi, why: "a" }, { lesson: llo, why: "b" }, { lesson: llo2, why: "c" }, { lesson: llo3, why: "d" }, { lesson: llo4, why: "e" },
];
const pickedItems = O.pickImmediate(allItems);
const segHigh = C.buildSegment(pickedItems, st, "即时");
t("命中段: 即时条数上限 非low≤2 low≤3", !!segHigh && pickedItems.length === 4 && segHigh.lessonIds.length === 4 && segHigh.lessonIds[0] === lhi.id);
t("命中段: 含非 low → 苗头警示表头; 正文无内部 id", !!segHigh && segHigh.text.includes("苗头警示") && !segHigh.text.includes("l:fake"));
t("命中段: buildSegment 不扣配额(送达层扣)/段数照记", st.injectedCount[lhi.id] === undefined && st.runSegments === 1);
const segLow = C.buildSegment([{ lesson: llo4, why: "x" }], st, "即时");
t("命中段: 全 low → 教训提示表头", !!segLow && segLow.text.includes("教训提示"));
t("命中段: 预算 1200 截断", (() => {
  const long = { ...fakeLesson(99), advice: "很长建议".repeat(400) };
  const s = C.buildSegment([{ lesson: long, why: "" }], O.newSessionState("kX", "/tmp", scope), "即时");
  return !!s && s.text.length <= 1200;
})());
t("命中段: 空输入 null", C.buildSegment([], O.newSessionState("kY", "/tmp", scope), "即时") === null);

// 配额 / 延迟段 / 硬闸
const hitL = L.insertLesson({ title: "配额探针教训甲", advice: "必须先检查 zzquota", severity: "low", keywords: ["zzquota"], scope });
const st2 = O.newSessionState("kQ", "/tmp", scope);
O.observeToolStart(st2, "bash", { command: "echo zzquota" });
const dr1 = O.drainTurn(st2);
t("drainTurn: 首段即时", dr1.immediate.length === 1 && dr1.immediate[0].lesson.id === hitL.id);
st2.runSegments = 1; // 模拟本 run 已发段
O.observeToolStart(st2, "bash", { command: "echo zzquota" });
const dr2 = O.drainTurn(st2);
t("drainTurn: 已有段 -> 延迟到回合末", dr2.immediate.length === 0 && st2.deferred.length === 1);
const end = O.collectEnd(st2);
t("collectEnd: 回合末取回延迟项并清空", end.length === 1 && st2.deferred.length === 0 && st2.runSegments === 0);
const st3 = O.newSessionState("kQ2", "/tmp", scope);
O.observeToolStart(st3, "bash", { command: "echo zzquota" });
O.drainTurn(st3);
C.buildSegment([{ lesson: L.getLesson(hitL.id)!, why: "" }], st3, "即时");
// 模拟宿主 emitSeg 送达成功后的配额记账(index.ts: 送达成功才扣, 失败不耗配额)
st3.injectedCount[hitL.id] = (st3.injectedCount[hitL.id] ?? 0) + 1;
O.observeToolStart(st3, "bash", { command: "echo zzquota" });
const dr3 = O.drainTurn(st3);
t("配额: low 每会话 1 次, 第 2 次不注", st3.injectedCount[hitL.id] === 1 && dr3.immediate.length === 0 && st3.deferred.length === 0);
t("硬闸文案: 标题+建议+误拦说明, 无内部 id", (() => {
  const reason = C.hardGateReason(fakeLesson(20, "critical"));
  return reason.includes("[教训硬闸] 常驻准则20") && reason.includes("认为是误拦请一句话说明") && !reason.includes("l:fake");
})());

// 推送无 id + action 分组
const pushScope = "p:push";
A.logAction(pushScope, "lesson_new", "某条新教训");
A.logAction(pushScope, "lesson_new", "另一条新教训");
A.logAction(pushScope, "resident_on", "「某条教训」改为每轮提醒");
const pend = A.pendingActionLines(pushScope, 5);
t("A14: 推送行合并同 kind 且无内部 id/统计数字形态", pend.lines.some((l) => l.includes("已记下 2 条教训") && l.includes("「某条新教训」")) && pend.lines.every((l) => !/\bl:|f:|d:|T\d+/.test(l)));
A.markActionsShown(pend.ids);
t("推送: 展示后标已读不再重复", A.pendingActionLines(pushScope, 5).lines.length === 0);

// snapshot/applyShown: facts 曝光按会话一次
SC.upsertProject("comp-proj", { kind: "work" });
const sc = SC.resolveScope("/tmp/comp-proj");
const fx = F.retainFact("曝光按会话一次的测试事实", null, sc.scope, null);
H.ensureSession("kSnap", "/tmp/comp-proj");
const s1 = O.newSessionState("kSnap", "/tmp/comp-proj", sc.scope);
const r1 = SN.buildOpenSection({ scope: sc.scope, sessionKey: "kSnap", cwd: "/tmp/comp-proj" });
SN.applyShown(s1, r1);
const r2 = SN.buildOpenSection({ scope: sc.scope, sessionKey: "kSnap", cwd: "/tmp/comp-proj" });
SN.applyShown(s1, r2);
t("facts 曝光: 同会话多次 build 只 +1", F.activeFacts(sc.scope).find((f) => f.id === fx.id)!.counters.exposure === 1);
const s2 = O.newSessionState("kSnap2", "/tmp/comp-proj", sc.scope);
SN.applyShown(s2, SN.buildOpenSection({ scope: sc.scope, sessionKey: "kSnap2", cwd: "/tmp/comp-proj" }));
t("facts 曝光: 新会话再 +1", F.activeFacts(sc.scope).find((f) => f.id === fx.id)!.counters.exposure === 2);
t("装载段含项目 facts 与指纹", r1.text.includes("曝光按会话一次的测试事实") && r1.text.includes("carliber-memory v7"));

console.log(`\ncompile: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
