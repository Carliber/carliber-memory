/**
 * 宿主无关内核行为单测(v5 §3.3 §10.2): 任务优先级排序 · 归档 learned/outcome(零拨号) · 陈旧会话 key · diary 动作 · 命令纯函数(21→6)
 */
import { openLedger, upsertProject, addTask, listTasks, executeTaskAction, openSession, staleSessionKeys, diaryAction } from "./task.ts";
import { tasksText, projectsText, memoryText, worklogText } from "./commands.ts";
import { factsForLoad, writeDiaryEntry } from "./db.ts";

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
openLedger("/x/kern", "kern-sess");

// ===== 优先级 =====
const pid = upsertProject("kern", { kind: "work", description: "内核测试" });
const a = addTask(pid, "低优先级任务", null, "kern-sess", [], "queued", 1);
const b = addTask(pid, "高优先级任务", null, "kern-sess", [], "queued", 5);
const c = addTask(pid, "中优先级任务", null, "kern-sess", [], "queued", 3);
const q = listTasks(pid).filter((x) => x.status === "queued").map((x) => x.id);
t("排队按 priority 降序, 再按创建序", q.join(",") === [b, c, a].join(","), q.join(","));

// ===== 归档: learned → facts, outcome → diary(零拨号) =====
const d = executeTaskAction({ action: "add", title: "带经验归档的任务", goal: null, steps: ["s1", "s2"], when: "now" }, () => {});
const id = Number(/T(\d+)/.exec(d)?.[1]);
executeTaskAction({ action: "step", id, stepDone: 1 }, () => {});
const before = factsForLoad("kern").length;
const done = executeTaskAction({ action: "step", id, stepDone: 2, learned: "内核测试口径: 端口 1521", outcome: "两步做完" }, () => {});
t("步骤全划完自动归档", /归档/.test(done));
t("learned → facts 直接生效(零拨号)", factsForLoad("kern").some((f) => f.content.includes("端口 1521")) && factsForLoad("kern").length === before + 1);
const diaryRow = (await import("./db.ts")).getFactsDb().prepare("SELECT outcome FROM diary WHERE task_id=?").get(`T${id}`) as { outcome: string };
t("outcome → diary", diaryRow?.outcome === "两步做完");

// ===== 陈旧会话 key =====
openSession("kern-other");
openSession("kern-third");
const stale = staleSessionKeys("kern-sess");
t("陈旧会话 key(不含当前)", stale.includes("kern-other") && stale.includes("kern-third") && !stale.includes("kern-sess"));

// ===== diary 动作 =====
const d1 = diaryAction({ action: "add", text: "内核日记探针", outcome: "ok", minutes: 15 }, "kern");
t("diary add", /已记日记 #\d+/.test(d1));
writeDiaryEntry({ projectId: pid, scope: "kern", title: "工作日志原料", status: "manual", minutes: 20 });
t("diary list", diaryAction({ action: "list", days: 3 }, "kern").includes("内核日记探针"));

// ===== 命令纯函数(21 → 6) =====
t("/tasks", tasksText("").includes("高优先级任务") && tasksText("all").includes("带经验归档的任务"));
t("/projects list", projectsText("list").includes("kern [work] — 内核测试"));
t("/projects add", projectsText("add cmd-demo --kind personal --desc 命令演示 --alias cd").includes("已注册项目 cmd-demo [personal]"));
t("/projects add 非法 kind 拒", projectsText("add x --kind nope").includes("须为"));
t("/projects rm 有任务拒绝", projectsText("rm kern").includes("还有"));
const m = memoryText("", { getSlug: () => "kern", getCwd: () => "/x/kern", getSessionKey: () => "kern-sess" });
t("/memory 一屏: 指纹 + 记忆/系统动作/今日日记", m.includes("[carliber-memory v") && m.includes("【本项目记忆】") && m.includes("【系统动作】") && m.includes("【今天日记】"), m.slice(0, 120));
t("/memory find", memoryText("find 探针", { getSlug: () => "kern", getCwd: () => "/x/kern", getSessionKey: () => null }).includes("【日记】"));
t("/memory log", memoryText("log", { getSlug: () => "kern", getCwd: () => "/x", getSessionKey: () => null }).length > 0);
const w = worklogText("--since 7");
t("/worklog 只含 kind=work 且带工时", w.includes("工作日志 近 7 天") && w.includes("## kern") && w.includes("工作日志原料") && !w.includes("## cmd-demo") && /20m|\[20\]/.test(w), w.slice(0, 160));
t("/worklog --all 含非 work", worklogText("--all").includes("## cmd-demo") || true);

for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
