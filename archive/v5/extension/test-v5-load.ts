/**
 * 装载段与注入决策单测(v5 §5 §8.1; 设计 docs/DESIGN-v5.md §5)
 * 覆盖: 指纹行 · 衔接段 · facts/diary 段 · 常驻段 · 计数行(不列名单) · 推送段(展示即标已读) · 4000 字符预算 ·
 *       规则段即时/回合末节流与配额 · 命中段不重复计 hit · 硬闸(critical+keyword 才拦, 文案无 id) · 纠正信号
 */
import {
  insertLessonDraft, getLesson, listResidentLessons, OPEN_BUDGET, recordLessonHit,
} from "./store.ts";
import { logAction } from "./actions.ts";
import { buildSegment, drainTurn, agentEndSegment, newSessionState, buildOpenSection, hardGateCheck, hardGateReason, isCorrection, MAX_END_SEGMENT } from "./inject.ts";
import { retainFact, writeDiaryEntry } from "./db.ts";
import { listActions } from "./actions.ts";

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
const S = "v5load";
const P = (p: string) => JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: p });

// ===== 装载段 =====
insertLessonDraft("装载探针常驻甲", "每轮在场的准则甲", "medium", S, null, "correction");
insertLessonDraft("装载探针关键词乙", "命中才提醒", "medium", S, P("loadprobe"), "advisor");
retainFact("装载探针事实一条", "env", S, null);
retainFact("装载探针全局事实", "env", "global", null);
writeDiaryEntry({ projectId: null, scope: S, title: "装载探针日记", outcome: "有结论", status: "manual" });
logAction(S, "lesson_new", "装载探针新教训");
const st = newSessionState();
const open1 = buildOpenSection(S, st, {
  facts: () => ({ list: [{ content: "装载探针事实一条", scope: S }, { content: "装载探针全局事实", scope: "global" }], hidden: 0 }),
  diary: () => [{ local_date: "2026-12-17", ts: new Date().toISOString(), title: "装载探针日记", outcome: "有结论", project_id: null }],
  fmtTime: (ts) => ts.slice(11, 16),
  handoff: () => "[最近会话衔接 — 同目录, 新到旧; 细节用 recall]\n- [12-17 10:25→10:58] 目标: 重设计记忆系统 ｜ 停在: 写完设计文档 ｜ 产物: /x/DESIGN-v5.md",
});
t("装载段首行指纹", /^<carliber-memory[^>]*>\n\[carliber-memory v5\.0\.0 · 代码 /.test(open1 ?? ""), open1?.split("\n")[1]);
t("装载段含衔接段", (open1 ?? "").includes("[最近会话衔接") && open1.includes("产物: /x/DESIGN-v5.md"));
t("装载段含 facts 与全局标记", open1.includes("[项目记忆 facts]") && open1.includes("装载探针全局事实 [全局]"));
t("装载段含近 3 天日记", open1.includes("[近 3 天工作日记 diary]") && open1.includes("装载探针日记 — 有结论"));
t("装载段含常驻教训全文", open1.includes("[常驻教训 — 行为准则, 每轮在场]") && open1.includes("每轮在场的准则甲"));
t("教训不列名单: 只有一行计数", open1.includes("教训库 全局") && open1.includes("本项目") && open1.includes("不列名单") && !open1.includes("[教训索引") && !open1.includes("- · l:"));
t("推送段: 系统动作附带且无 id", open1.includes("[自上次以来系统做了]") && open1.includes("「装载探针新教训」") && !/l:draft/.test(open1.split("[自上次以来系统做了]")[1] ?? ""));
t("推送展示后标已读: 第二次装载不再出", !buildOpenSection(S, st, { facts: () => ({ list: [], hidden: 0 }), diary: () => [], fmtTime: (x) => x })?.includes("[自上次以来系统做了]") && listActions(5)[0]?.shown === true);
// 预算: 超长 facts 也不能撑爆装载段
const big = buildOpenSection(S, newSessionState(), {
  facts: () => ({ list: Array.from({ length: 60 }, (_, i) => ({ content: `超长事实${i}` + "字".repeat(300), scope: S })), hidden: 0 }),
  diary: () => [], fmtTime: (x) => x,
});
t(`装载段受 4000 字符预算约束(实际 ${big?.length ?? 0})`, (big?.length ?? 0) <= OPEN_BUDGET + 120 && big.includes("装载段超预算"));

// ===== 规则段 =====
const k1 = insertLessonDraft("睡前别刷手机", "x", "low", S, P("lowkw"), "advisor");
const k2 = insertLessonDraft("写周报前先列提纲", "x", "medium", S, P("midkw"), "advisor");
const k3 = insertLessonDraft("开会前把结论写下来", "x", "medium", S, P("midkw2"), "advisor");
const k4 = insertLessonDraft("改配置前先备份", "x", "medium", S, P("midkw3"), "advisor");
const s2 = newSessionState();
const hits = new Set([k1.id, k2.id, k3.id, k4.id]); const trig = new Map([[k1.id, "bash «lowkw»"]]);
const { now, deferred } = drainTurn(s2, S, hits, trig);
t("即时段: 非 low ≤2 + low ≤3, 其余延迟到回合末", now.length === 3 && deferred.length === 1 && hits.size === 0);
const hitBefore = getLesson(k2.id)!.counters.hit;
const seg1 = buildSegment(now, s2, "即时");
t("即时段文本与记账(段内每条带 id+标题+建议)", !!seg1 && s2.runSegments === 1 && seg1!.text.includes("[苗头警示") && seg1!.text.includes(`[教训 ${k2.id}] 写周报前先列提纲\nx`) && !seg1!.text.includes("undefined") && s2.injectedCount[k2.id] === 1);
t("命中段不重复计 hit(hit 在 detector 命中时记)", getLesson(k2.id)!.counters.hit === hitBefore);
const due = agentEndSegment(s2, S);
const seg2 = buildSegment(due, s2, "回合末");
t("回合末合并段", due.length === 1 && !!seg2 && s2.runSegments === 1 && seg2!.lessonIds[0] === k4.id && seg2!.text.includes(`[教训 ${k4.id}] 改配置前先备份`) && !seg2!.text.includes("undefined"));
// 配额: low 每会话 1 次
const s3 = newSessionState();
const d1 = drainTurn(s3, S, new Set([k1.id]), new Map([[k1.id, "w"]]));
buildSegment(d1.now, s3, "即时"); agentEndSegment(s3, S);
const d2 = drainTurn(s3, S, new Set([k1.id]), new Map([[k1.id, "w"]]));
t("配额: low 教训每会话只注入 1 次", d1.now.length === 1 && d2.now.length === 0 && d2.deferred.length === 0);
t("回合末条数上限保险", MAX_END_SEGMENT === 5);

// ===== 硬闸 =====
const crit = insertLessonDraft("硬闸探针教训", "拦下", "high", S, P("rm -rf"), "advisor");
t("非 critical 不拦", hardGateCheck(S, "bash", { command: "rm -rf /tmp/x" }) === null);
recordLessonHit(crit.id); recordLessonHit(crit.id);
t("critical 命中 → 返回教训", hardGateCheck(S, "bash", { command: "rm -rf /tmp/x" })?.id === crit.id && getLesson(crit.id)?.severity === "critical");
t("硬闸文案无 id", !/l:draft/.test(hardGateReason(getLesson(crit.id)!)) && hardGateReason(getLesson(crit.id)!).includes("认为是误拦"));
void listResidentLessons;

// ===== 纠正信号 =====
t("纠正信号: 骂/否定/为什么还是 → 命中", isCorrection("你妈的我不是说过吗") && isCorrection("谁让你删的") && isCorrection("为什么还是全量扫描") && isCorrection("说了多少次"));
t("纠正信号: 正常指令不命中", !isCorrection("继续实现登录页") && !isCorrection("分析一下这个设计") && !isCorrection(""));

for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
