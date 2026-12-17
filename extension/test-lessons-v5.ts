/**
 * lessons-v5 共享层单测(设计 §8 验收 1-5)
 * 运行: CARLIBER_STATE_DIR=$(mktemp -d) node extension/test-lessons-v5.mjs
 */
import {
  lessonGate, resolveDraftStatus, insertLessonDraft, setLessonResident, listResidentLessons, RESIDENT_LIMIT,
  listIndexLessons, setLessonStatus, getLesson, injectionQuota, listPendingBrief, pendingReportDue,
  buildDetectorJson, getLessonsDb, listActiveLessons,
} from "./store.ts";
import { newSessionState, quotaAllows, drainTurn, buildSegment, agentEndSegment, pickImmediate, buildOpenSection } from "./inject.ts";

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
const SCOPE = "v5test";
// ===== 1. 门禁 6 例 =====
const P = (p: string) => JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: p });
t("门禁①空 pattern 拒", !lessonGate("t", "advice", P(""), SCOPE, "medium").ok);
t("门禁①不可编译拒", !lessonGate("t", "advice", P("[unclosed"), SCOPE, "medium").ok);
t("门禁②裸泛词拒", !lessonGate("t", "advice", P("write|x"), SCOPE, "medium").ok);
t("门禁③advice 空/超 3 行拒", !lessonGate("t", "", P("svn delete"), SCOPE, "medium").ok && !lessonGate("t", "a\nb\nc\nd", P("svn delete"), SCOPE, "medium").ok);
const okA = insertLessonDraft("svn 删除前逐条对账授权", "先列目标再删", "medium", SCOPE, P("svn delete"), "advisor");
t("门禁 正常放行+精准 medium→active", okA.ok && okA.status === "active", JSON.stringify(okA));
t("门禁④同 pattern 重复拒", !lessonGate("另一个标题", "别的建议", P("svn delete"), SCOPE, "medium").ok);
t("门禁④标题近似拒", !lessonGate("svn 删除前逐条对账授权!", "x", P("git rm"), SCOPE, "medium").ok);
// 门禁拒绝留痕 gate_log
const gateBefore = Number(getLessonsDb().prepare("SELECT COUNT(*) n FROM gate_log").get().n);
insertLessonDraft("裸泛词条目", "x", "medium", SCOPE, P("write|y"), "advisor");
const gateAfter = Number(getLessonsDb().prepare("SELECT COUNT(*) n FROM gate_log").get().n);
t("门禁拒→gate_log 留痕且不落 lessons", gateAfter === gateBefore + 1 && !listActiveLessons(SCOPE).some((l) => l.title === "裸泛词条目"));

// ===== 2. 分流 4 例 =====
t("分流 user→active", resolveDraftStatus("high", null, "user") === "active");
t("分流 high→pending", resolveDraftStatus("high", P("pkill -f"), "advisor") === "pending");
t("分流 语义层→pending", resolveDraftStatus("medium", null, "advisor") === "pending");
t("分流 精准 medium→active", resolveDraftStatus("medium", P("redis-cli del"), "advisor") === "active");
const rIrr = insertLessonDraft("rm -rf 前逐条列出删除目标并核对授权范围", "先 ls 再删", "high", SCOPE, P("rm -rf"), "advisor");
const lIrr = rIrr.ok ? getLesson(rIrr.id) : undefined;
t("不可逆候选 critical_candidate 标记", !!lIrr && lIrr.criticalCandidate && lIrr.status === "pending");
// 攒账检查放在升格前(high pending 在列)
const pend0 = listPendingBrief(SCOPE);
t("攒账 pending 含 high 候选", pend0.some((p) => p.severity === "high" && rIrr.ok && p.id === rIrr.id));
t("pendingReportDue 判定", pendingReportDue(pend0) === (pend0.length >= 5 || pend0.some((p) => p.ageHours >= 24)));
if (lIrr) {
  setLessonStatus(lIrr.id, "active");
  t("批准即升 critical(硬闸生效)", getLesson(lIrr.id)!.severity === "critical");
}

// ===== 3. 常驻 FIFO =====
const resIds: string[] = [];
for (let i = 0; i < RESIDENT_LIMIT + 2; i++) {
  const r = insertLessonDraft(`常驻测试教训 ${i} 号`, "建议", "low", SCOPE, P(`unique-token-${i}`), "user");
  if (r.ok) { resIds.push(r.id); setLessonResident(r.id, true); }
}
const resident = listResidentLessons(SCOPE);
t(`常驻 FIFO: 钉 ${RESIDENT_LIMIT + 2} 条→只剩 ${RESIDENT_LIMIT}`, resident.length === RESIDENT_LIMIT, `实际 ${resident.length}`);
t("常驻 FIFO: 最老的被挤(第一个钉的不在列)", !resident.some((l) => l.id === resIds[0]), `resident ids: ${resident.map((l) => l.id.slice(-3)).join(",")}`);
// 再钉一条新的 → 应挤掉当前最老(resIds[0]、[1] 在首轮 14 条钉入时已被 FIFO 挤掉, 当前最老=resIds[2])
const rNew = insertLessonDraft("常驻新来者", "建议", "low", SCOPE, P("newcomer-token"), "user");
let evictedId: string | null = null;
if (rNew.ok) evictedId = setLessonResident(rNew.id, true);
t("常驻 FIFO: 再钉 1 条→返回被挤的是当前最老(resIds[2])", evictedId === resIds[2], `evicted=${evictedId?.slice(-3)} expect=${resIds[2]?.slice(-3)}`);
t("常驻 FIFO: 被挤者 resident=0 仍 active", !getLesson(resIds[2])!.resident && getLesson(resIds[2])!.status === "active");

// ===== 4. 配额 =====
const s = newSessionState();
const lowL = { id: "low-x", severity: "low" } as never;
const hiL = { id: "hi-x", severity: "high" } as never;
t("配额 low 首次放行", quotaAllows(s, lowL));
buildSegment([{ l: lowL, why: "" }], s, "即时");
t("配额 low 第 2 次拒", !quotaAllows(s, lowL));
t("配额 high 第 3 次放行", (() => { for (let i = 0; i < 2; i++) buildSegment([{ l: hiL, why: "" }], s, "即时"); s.runSegments = 0; return quotaAllows(s, hiL); })());
buildSegment([{ l: hiL, why: "" }], s, "即时");
t("配额 high 第 4 次拒", !quotaAllows(s, hiL));

// ===== 5. 索引 =====
// 先造 20 条本项目 high(非 resident)让索引溢出
for (let i = 0; i < 20; i++) {
  const r = insertLessonDraft(`索引填充 high 教训 ${i} 号`, "建议", "high", SCOPE, P(`idx-fill-${i}`), "user");
  if (r.ok) setLessonStatus(r.id, "active");
}
const idx = listIndexLessons(SCOPE, 5);
t("索引 ≤limit 且 overflow 可见", idx.list.length === 5 && idx.overflow >= 1, `list=${idx.list.length} overflow=${idx.overflow}`);
const globalCrit = insertLessonDraft("全局严重教训", "x", "high", "global", P("git push --force"), "advisor");
if (globalCrit.ok) { setLessonStatus(globalCrit.id, "active"); }
const idx2 = listIndexLessons(SCOPE, 15);
t("global critical 排最前", idx2.list[0]?.severity === "critical" && idx2.list[0]?.scope === "global");

// ===== 6. drainTurn 节流(必须调 buildSegment 才记账) =====
const s2 = newSessionState();
const realLow = resIds[resIds.length - 1]; // 常驻 low 教训(仍 active)
const lowLesson = getLesson(realLow)!;
const hits = new Set([realLow]); const trig = new Map([[realLow, "bash 测试"]]);
const d1 = drainTurn(s2, SCOPE, hits, trig);
const seg1 = buildSegment(d1.now, s2, "即时");
t("drainTurn 首轮即时发且 buildSegment 记账", d1.now.length === 1 && hits.size === 0 && !!seg1 && s2.injectedCount[realLow] === 1);
const hits2 = new Set([realLow]);
const d2 = drainTurn(s2, SCOPE, hits2, new Map([[realLow, "x"]]));
t("drainTurn 低配额已满→不发不延迟", d2.now.length === 0 && d2.deferred.length === 0, `now=${d2.now.length} deferred=${d2.deferred.length}`);
const endSeg = agentEndSegment(s2, SCOPE);
t("agentEndSegment 无延迟→空", endSeg.length === 0);
// 配额耗尽在装载段可见
const noDeps = { facts: () => ({ list: [], hidden: 0 }), diary: () => [], fmtTime: () => "" };
const open0 = buildOpenSection(SCOPE, s2, noDeps) ?? "";
t("装载段提示配额耗尽教训", open0.includes("已达注入上限") && open0.includes(realLow));

// ===== 7. 攒账(已在第 2 段升格前断言) =====

// ===== 8. 装载段含①② =====
const pend = listPendingBrief(SCOPE);
const open = buildOpenSection(SCOPE, s2, noDeps) ?? "";
const expectPendingBlock = pendingReportDue(pend);
t("装载段含常驻+索引" + (expectPendingBlock ? "+攒账" : "(pending 未达报告阈值, 无攒账段)"), open.includes("[常驻教训") && open.includes("[教训索引") && (expectPendingBlock ? open.includes("[教训待审") : !open.includes("[教训待审")));

for (const line of out) console.log(line);
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
getLessonsDb().close();
process.exit(failed ? 1 : 0);
