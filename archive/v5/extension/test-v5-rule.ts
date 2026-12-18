/**
 * 规则段记账 · 硬闸动作 · 系统动作推送 · 沙箱守卫 · 运行态指纹 · 日志兼容(v5 §8.6 §9 §12)
 */
import { getLessonsDb, insertLessonDraft, getLesson, logReminder, listReminders, feedbackRecent, reminderStats } from "./store.ts";
import { logAction, pendingActionLines, markActionsShown, listActions } from "./actions.ts";
import { assertSandbox, isTestEntry, REAL_STATE_DIR } from "./gate.ts";
import { buildTag, VERSION } from "./build.ts";
import { noteToolStart, resetDetector, turnHits, hitTriggers } from "./detector.ts";
import { openLedger } from "./task.ts";

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
const S = "v5rule";
const P = (p: string) => JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: p });
openLedger("/x/v5rule", "v5rule-sess"); // cwd 末段 = 教训 scope(detector 按 projectSlug 取匹配池)
const db = getLessonsDb();

// ===== 规则段命中即记账 =====
const ebr = insertLessonDraft("编辑本会话未读过的文件", "先读再改", "medium", S, JSON.stringify({ type: "builtin", name: "edit-before-read" }), "advisor");
const rm = insertLessonDraft("rm -rf 前逐条核对", "逐条列", "high", S, P("rm -rf"), "advisor");
resetDetector();
noteToolStart("write", { path: "/brand-new.ts" });
t("新建文件不命中 edit-before-read", turnHits.size === 0);
noteToolStart("edit", { path: "/never-read.ts" });
t("未读文件 edit 命中 → turnHits + hit 计 1(确定性)", turnHits.has(ebr.id) && getLesson(ebr.id)!.counters.hit === 1);
noteToolStart("bash", { command: "rm -rf /tmp/a" });
noteToolStart("bash", { command: "rm -rf /tmp/b" });
t("不可逆族教训第二次真实命中 → 升 critical", getLesson(rm.id)!.severity === "critical" && getLesson(rm.id)!.counters.hit === 2);
t("升硬闸进动作流水(无 id)", listActions(10).some((a) => a.kind === "lesson_promote" && a.text.includes("rm -rf 前逐条核对") && !/l:draft/.test(a.text)));
t("触发摘要已记", (hitTriggers.get(ebr.id) ?? "").includes("未读"));

// ===== 系统动作推送 =====
db.prepare("DELETE FROM action_log").run();
logAction(S, "lesson_new", "甲教训"); logAction(S, "lesson_new", "乙教训"); logAction(S, "lesson_archive", "丙教训"); logAction(S, "resident_on", "「丁」改为每轮提醒(出错 2 次)");
const p = pendingActionLines(S);
t("推送聚合: 新教训合一行、归档一行、常驻一行", p.lines.length === 3 && p.lines.some((l) => l.includes("已记下 2 条教训") && l.includes("「甲教训」「乙教训」")) && p.lines.some((l) => l.includes("归档 1 条") && l.includes("「丙教训」")), JSON.stringify(p.lines));
t("推送文案无内部 id", !p.lines.some((l) => /l:[a-z]|f:\d/.test(l)));
markActionsShown(p.ids);
t("展示后标已读: 再取为空", pendingActionLines(S).lines.length === 0 && listActions(10).every((a) => a.shown));
logAction("global", "gate_block", "硬闸拦了 1 次「rm -rf 前逐条核对」");
t("全局动作对本项目可见", pendingActionLines(S).lines.some((l) => l.includes("硬闸拦了")));

// ===== 沙箱守卫 =====
t("测试入口名识别", isTestEntry("/x/test-v5-rule.ts") && isTestEntry("/x/e2e-t213.mjs") && isTestEntry("/x/dsh-smoke.mjs") && isTestEntry("/x/probe-advisor.mjs") && isTestEntry("/x/migrate-apply.mjs"));
t("非测试入口放行", !isTestEntry("/x/index.ts") && !isTestEntry("/x/settle.mjs") && !isTestEntry("/x/hooks/stop.mjs") && !isTestEntry("/x/lib.mjs") && !isTestEntry("/x/task.ts"));
const saved = process.env.CARLIBER_STATE_DIR;
try {
  delete process.env.CARLIBER_STATE_DIR;
  let threw = false;
  try { assertSandbox(); } catch (e) { threw = /禁止打真库/.test(String(e)); }
  t("测试入口 + 真实库路径 → 抛错", threw && REAL_STATE_DIR.endsWith("carliber-memory"));
  process.env.CARLIBER_ALLOW_REAL = "1";
  let ok2 = true;
  try { assertSandbox(); } catch { ok2 = false; }
  t("CARLIBER_ALLOW_REAL=1 显式放行(一次性真库脚本)", ok2);
  delete process.env.CARLIBER_ALLOW_REAL;
} finally { process.env.CARLIBER_STATE_DIR = saved; }
t("CARLIBER_STATE_DIR 指向别处 → 放行(本测试自身即证明)", !!saved && !saved.includes("/.local/state"));

// ===== 指纹 =====
const tag = buildTag();
t(`指纹行含版本/代码哈希/加载时间: ${tag}`, tag.startsWith(`carliber-memory v${VERSION} · 代码 `) && tag.includes(" · 加载于 ") && /^carliber-memory v5\.0\.0 · 代码 [0-9a-f]{7}\+? · 加载于 \d\d-\d\d \d\d:\d\d$/.test(tag));
t("指纹进程内缓存", buildTag() === tag);

// ===== 日志兼容(reminder_log: 注入流水与拨号统计) =====
const base = reminderStats(1).total as number;
const id1 = logReminder({ session: "v5rule-sess", project: S, level: "L2", source: "rule", kind: "lesson", lessonId: ebr.id, trigger: "seg=即时 bash «x»" });
logReminder({ session: "v5rule-sess", project: S, level: "L3", source: "advisor", kind: "drift", text: "偏移" });
const lr = listReminders("v5rule-sess", 5);
t("注入流水落库, 新的在前", lr.length === 2 && lr[0].id === id1 + 1 && lr[0].level === "L3");
t("标注噪音", feedbackRecent("v5rule-sess", "noise", 1) === 1 && listReminders("v5rule-sess", 1)[0].feedback === "noise");
t("统计为相对口径", (reminderStats(1).total as number) === base + 2);

for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
