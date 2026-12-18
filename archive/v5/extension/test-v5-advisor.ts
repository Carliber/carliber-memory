/**
 * 拨号链与行为信号单测(v5 §8.4; 67 指向死端口: 快速失败, 不依赖网络)
 * 覆盖: 行为信号(零模型) · 语义层判别只在有语义教训时拨号 · 审查/起草死端口行为 · halt 复核保守保留 · applyAdvisorResult · sanitize/dedup
 */
import { judgeSemantic, reviewBehavior, verifyHalt, draftFromCorrection, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, behaviorSignal, MAX_REVIEW_PER_SESSION } from "./advisor.ts";
import { insertLessonDraft, getLesson, getLessonsDb, listSemanticLessons } from "./store.ts";

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
const S = "v5adv";
const P = (p: string) => JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: p });
const db = getLessonsDb();
const calls = (kind: string) => (db.prepare("SELECT COUNT(*) n, SUM(ok) ok FROM call_log WHERE kind=?").get(kind) as { n: number; ok: number | null });

// ===== 行为信号 =====
t("信号: 不可逆命令", behaviorSignal(["bash: rm -rf /tmp/x"], false) === "irreversible");
t("信号: 同轮非零退出 ≥2", behaviorSignal(["bash: a", "bash! exit=1", "bash! exit=2"], false) === "failures");
t("信号: 同一命令重试 ≥3", behaviorSignal(["bash: npm test", "bash: npm test", "bash: npm test"], false) === "failures");
t("信号: 用户纠正", behaviorSignal(["read x"], true) === "correction");
t("信号: 普通轮不触发审查", behaviorSignal(["read x", "edit y", "bash: ls"], false) === null);
t("每会话审查上限 = 8", MAX_REVIEW_PER_SESSION === 8);

// ===== 语义层判别: 只在有语义教训时拨号 =====
const kw = insertLessonDraft("关键词探针教训", "x", "medium", S, P("advkw"), "advisor");
const input0 = { projectSlug: S, turnActions: ["bash: ls"], detectorHits: [], sessionTaskLines: [], queuedCount: 0 };
const empty = await judgeSemantic(input0);
t("无语义层教训 → 不拨号直接空", empty.notes.length === 0 && calls("semantic").n === 0);
const sem = insertLessonDraft("回答不要绕弯子", "结论先行", "medium", S, null, "advisor");
t("语义层教训进入判别池", listSemanticLessons(S).some((l) => l.id === sem.id));
let judgeResult: "ok" | "throw" = "throw";
try { await judgeSemantic(input0); judgeResult = "ok"; } catch { judgeResult = "throw"; }
const c1 = calls("semantic");
t(`有语义教训才拨号(死端口; 本地 bge 在则兜底): ${judgeResult}, call_log=${c1.n}`, c1.n === 1 && (judgeResult === "ok") === (c1.ok === 1));
const kwIn = { ...input0, detectorHits: [] };
void kwIn; void kw;
try { await reviewBehavior(input0, "irreversible"); } catch { /* 死端口 */ }
t("行为审查死端口 → 失败落 call_log", calls("review").n === 1 && calls("review").ok === 0);
t("halt 复核通道失败 → 保守保留", (await verifyHalt("即将删生产库", ["bash: rm -rf /db"])) === true);
let drafted = false;
try { await draftFromCorrection(S, "你妈的谁让你删的", ["bash: rm x"]); drafted = true; } catch { drafted = false; }
const c3 = calls("correctionDraft");
t(`纠正起草死端口 → 失败(${drafted ? "成功" : "抛错"}), call_log=${c3.n}`, c3.n === 1);

// ===== applyAdvisorResult =====
const applied = applyAdvisorResult({ notes: [], drafts: [
  { title: "删除先授权", advice: "先问", severity: "low", keywords: ["rm -rf", "svn delete"] },
  { title: "无词教训", advice: "zz", severity: "low" },
], counters: [] }, S);
t("drafts 落库即 active", applied.draftIds.length === 2 && applied.draftIds.every((id) => getLesson(id)?.status === "active"));
const dl0 = getLesson(applied.draftIds[0])!;
t("keywords → argsRegex, channel=keyword", dl0.detector?.type === "argsRegex" && dl0.detector.pattern === "rm -rf|svn delete" && dl0.channel === "keyword");
t("无 keywords → semantic", getLesson(applied.draftIds[1])?.channel === "semantic");
const dg2 = applyAdvisorResult({ notes: [], drafts: [{ title: "换个说法再起草一次", advice: "x", severity: "low", keywords: ["__cm_dupkw__"] }], counters: [] }, S);
const dg3 = applyAdvisorResult({ notes: [], drafts: [{ title: "换个说法再起草一次", advice: "y", severity: "low", keywords: ["__cm_dupkw__"] }], counters: [] }, S);
t("同触发词不重复起草(rejected 带 dupOf)", dg2.draftIds.length === 1 && dg3.draftIds.length === 0 && dg3.rejected.length === 1 && dg3.rejected[0].dupOf === dg2.draftIds[0]);
const f1 = applyAdvisorResult({ notes: [{ severity: "medium", kind: "lesson-hit", text: "x", lessonId: sem.id }], drafts: [], counters: [{ id: sem.id, field: "failure", delta: 1 }] }, S);
t("counters.failure → 确定性记账", f1.appliedCounters === 1 && getLesson(sem.id)!.counters.failure === 1);

// ===== sanitize / dedup =====
const sane = sanitizeNotes([
  { severity: "high", kind: "lesson-hit", text: "命中", lessonId: sem.id },
  { severity: "high", kind: "lesson-hit", text: "编造", lessonId: "l:fake" },
  { severity: "high", kind: "hack", text: "白名单外" },
]);
t("sanitize: 编造 id / 白名单外 kind 剔除", sane.length === 1 && sane[0].lessonId === sem.id);
const dedup = dropDuplicateHits([
  { severity: "medium", kind: "lesson-hit", text: "a", lessonId: sem.id },
  { severity: "medium", kind: "drift", text: "c" },
], new Set([sem.id]));
t("规则段已提醒的不再重复", dedup.length === 1 && dedup[0].kind === "drift");

for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
