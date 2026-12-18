// T213 端到端: 假 pi 捕获 registerCommand/registerTool, 直接调 handler 验新命令
import { registerMemoryCommands } from "./commands.ts";
import * as TL from "./task.ts";
import { getFactsDb } from "./db.ts";

const cmds = {};
const tools = {};
const notes = [];
const fakePi = {
  registerCommand: (name, def) => { cmds[name] = def; },
  registerTool: (def) => { tools[def.name] = def; },
  on: () => {},
};
const ctx = { hasUI: true, ui: { notify: (m) => notes.push(m) } };
registerMemoryCommands(fakePi, { getSlug: () => "work", getCwd: () => "/Users/tongxl/work", getSessionKey: () => "e2e-s1" });
const call = async (name, args) => { notes.length = 0; await cmds[name].handler(args, ctx); return notes.join("\n"); };
const mem = (args) => call("memory", args);

let bad = 0;
const ok = (c, n) => { console.log((c ? "✓ " : "✗ FAIL ") + n); if (!c) bad++; };
ok(Object.keys(cmds).sort().join(",") === "memory,projects,tasks,worklog", "命令面 21 → 4 个查看类命令(/tasks /projects /memory /worklog): " + Object.keys(cmds).sort().join(","));

// 开账: cwd=~/work (无默认项目)
TL.openLedger("/Users/tongxl/work", "e2e-s1");

// ---- project 注册 ----
let r = await call("projects", "list");
ok(/无项目|^.*\[.*\]/.test(r), "project list 可调: " + r.slice(0, 60).replace(/\n/g, " | "));
r = await call("projects", "add zhpt-e2e --kind work --desc 运用车间职工台账电子化 --alias 列检,ju --path /Users/tongxl/work/project/zhpt-ju");
ok(/已注册项目 zhpt-e2e \[work\]/.test(r) && /别名:列检,ju/.test(r) && /路径:1条/.test(r), "project add 带 kind/desc/alias/path: " + r);
r = await call("projects", "add cm-e2e --kind personal --desc 记忆系统扩展");
ok(/已注册项目 cm-e2e/.test(r), "project add 第二个");
r = await call("projects", "add zhpt-e2e --kind work");
ok(/已更新项目 zhpt-e2e/.test(r), "project add 同名 → 更新不报错: " + r);
r = await call("projects", "add bad\\name");
ok(/只允许字母数字/.test(r), "project add 非法名拒绝");
r = await call("projects", "add x --kind nope");
ok(/--kind 须为/.test(r), "project add 非法 kind 拒绝");
r = await call("projects", "list");
ok(/zhpt-e2e \[work\] — 运用车间/.test(r) && /cm-e2e \[personal\]/.test(r), "project list 显示 kind+desc");

// ---- task 自动归类 (无默认项目, cwd=~/work) ----
const run = (p) => TL.executeTaskAction(p, () => {});
r = run({ action: "add", title: "列检台账电子化存储查询", when: "later" });
const idSem = Number(/T(\d+)/.exec(r)[1]);
ok(/→ zhpt-e2e \(语义/.test(r), "task add 标题含别名 → 语义归类 zhpt-e2e: " + r.slice(0, 90));
r = run({ action: "add", title: "cm-e2e 改 index.ts", when: "later" });
const idName = Number(/T(\d+)/.exec(r)[1]);
ok(/→ cm-e2e/.test(r), "task add 标题含项目名 → cm-e2e");
r = run({ action: "add", title: "导入 ssh config 到 Motty", when: "later" });
const idNone = Number(/T(\d+)/.exec(r)[1]);
ok(/【无项目】/.test(r), "task add 都不中 → 无项目: " + r.slice(0, 70));
ok(TL.getTask(idNone).project_id === null, "无项目任务 project_id=NULL 落库");
r = run({ action: "add", title: "随便", when: "later", project: "列检" });
const idAlias = Number(/T(\d+)/.exec(r)[1]);
ok(/显式指定「zhpt-e2e」/.test(r), "task add project=别名 → 显式 1.0");
r = run({ action: "add", title: "随便", when: "later", project: "不存在" });
ok(/不存在/.test(r) && /T(\d+)/.test(r) === false, "task add project=未注册 → 拒绝");

// ---- move ----
r = run({ action: "move", id: idNone, to: "cm-e2e" });
ok(/已移至 cm-e2e/.test(r) && TL.getTask(idNone).project_id === TL.resolveProjectId("cm-e2e"), "task move 无项目 → cm-e2e");
r = run({ action: "move", id: idNone, to: "none" });
ok(/已移至 无项目/.test(r) && TL.getTask(idNone).project_id === null, "task move → none");
r = run({ action: "move", id: idNone, to: "没注册" });
ok(/未注册/.test(r), "task move 未注册目标拒绝");

// ---- list 跨项目分组 ----
r = run({ action: "list" });
ok(/\[zhpt-e2e\]/.test(r) && /\[cm-e2e\]/.test(r) && /\[无项目\]/.test(r), "task list 跨项目按组: " + r.split("\n").filter((l) => l.startsWith("[")).join(" "));
r = run({ action: "list", project: "列检" });
ok(/\[zhpt-e2e\]/.test(r) && !/cm-e2e 改/.test(r), "task list project=别名 过滤");

// ---- 多项目同会话接手 ----
r = run({ action: "continue", id: idSem });
ok(/已接手/.test(r), "接手 zhpt-e2e 任务");
r = run({ action: "continue", id: idName });
ok(/已接手/.test(r), "同会话再接手 cm-e2e 任务(不同项目, 互不排斥)");
const sec = TL.taskLedgerSection();
ok(/←本会话在做 \[zhpt-e2e\]/.test(sec) && /←本会话在做 \[cm-e2e\]/.test(sec), "注入段: 本会话在做 2 个不同项目任务");
let w = []; TL.refreshWidget((_n, l) => { w = l; });
ok(w.filter((l) => /\[zhpt-e2e\]|\[cm-e2e\]/.test(l)).length === 2, "widget: 跨项目 2 条");

// ---- diary 工具 ----
const diary = (p) => ({ content: [{ text: TL.diaryAction(p, "") }] });
const T = (r) => r.content[0].text;
let d1 = diary({ action: "add", text: "e2e 日记合并探针一", project: "列检" });
ok(/已记日记 #\d+: e2e 日记合并探针一/.test(T(d1)), "diary add 指定项目别名: " + T(d1));
const d1id = Number(/#(\d+)/.exec(T(d1))[1]);
ok(getFactsDb().prepare("SELECT project_id FROM diary WHERE id=?").get(d1id).project_id === TL.resolveProjectId("zhpt-e2e"), "diary 落 project_id");
let d2 = diary({ action: "add", text: "e2e 日记合并探针二", project: "列检", outcome: "有结论", minutes: 30 });
const d2id = Number(/#(\d+)/.exec(T(d2))[1]);
ok(/已合并到/.test(T(d2)) && d2id === d1id, "diary 同会话 30min 内标题相似 → 合并同条: " + T(d2));
const row = getFactsDb().prepare("SELECT outcome, minutes, local_date FROM diary WHERE id=?").get(d1id);
ok(row.outcome === "有结论" && row.minutes === 30 && /^\d{4}-\d{2}-\d{2}$/.test(row.local_date), "diary 合并后 outcome+minutes 补写, local_date=YYYY-MM-DD: " + JSON.stringify(row));
let d3 = diary({ action: "add", text: "完全无关的另一件事", project: "cm-e2e" });
const d3id = Number(/#(\d+)/.exec(T(d3))[1]);
ok(d3id !== d1id, "diary 不同项目不合并");
d3 = diary({ action: "update", id: d3id, text: "改过的标题", minutes: 15 });
ok(/已更新/.test(T(d3)) && getFactsDb().prepare("SELECT title, minutes FROM diary WHERE id=?").get(d3id).title === "改过的标题", "diary update 改标题+工时");
let d4 = diary({ action: "add", text: "完全无关的另一件事补充", project: "cm-e2e" });
const d4id = Number(/#(\d+)/.exec(T(d4))[1]);
d4 = diary({ action: "merge", id: d3id, ids: [d4id] });
ok(/已将 1 条并入/.test(T(d4)) && !getFactsDb().prepare("SELECT id FROM diary WHERE id=?").get(d4id), "diary merge 并条删源");
d4 = diary({ action: "list", days: 1, project: "cm-e2e" });
ok(/改过的标题 \(15min\)/.test(T(d4)), "diary list 按项目, 带工时: " + T(d4).slice(0, 60));

// ---- /memory 一屏与 find(v5: diary 管理命令已删, 能力在 diary 工具; 这里验证收敛后的两个入口) ----
r = await mem("");
ok(/\[carliber-memory v5/.test(r) && /【最近会话】|【系统动作】/.test(r), "/memory 一屏: 指纹 + 系统动作: " + r.split("\n")[0]);
r = await mem("find 探针");
ok(/【日记】/.test(r) && /e2e 日记合并探针/.test(r), "/memory find 五类检索命中日记: " + r.split("\n")[0]);
getFactsDb().prepare("UPDATE diary SET title='命令改的' WHERE id=?").run(d3id);

// ---- worklog ----
r = await call("worklog", "--since 1");
ok(/工作日志 近 1 天/.test(r) && /## zhpt-e2e/.test(r) && !/## cm-e2e/.test(r), "worklog 只含 kind=work 项目: " + r.split("\n").slice(0, 2).join(" | "));
ok(/\[30m\]/.test(r), "worklog 工时汇总(合并后的 30min 条目)");
r = await call("worklog", "--since 1 --all");
ok(/## cm-e2e/.test(r), "worklog --all 含非 work");

// ---- project rm 守卫 ----
r = await call("projects", "rm zhpt-e2e");
ok(/还有 \d+ 条任务/.test(r), "project rm 有任务拒绝");
r = await call("projects", "rm 没有的");
ok(/无项目/.test(r), "project rm 不存在");

// ---- 清理 ----
const t = TL.getTasksDb();
for (const slug of ["zhpt-e2e", "cm-e2e"]) {
  const p = t.prepare("SELECT id FROM projects WHERE slug=?").get(slug);
  t.prepare("DELETE FROM task_sessions WHERE task_id IN (SELECT id FROM tasks WHERE project_id=?)").run(p.id);
  t.prepare("DELETE FROM tasks WHERE project_id=?").run(p.id);
  t.prepare("DELETE FROM sessions WHERE project_id=?").run(p.id);
  t.prepare("DELETE FROM projects WHERE id=?").run(p.id);
}
for (const id of [idNone]) { t.prepare("DELETE FROM task_sessions WHERE task_id=?").run(id); t.prepare("DELETE FROM tasks WHERE id=?").run(id); }
getFactsDb().prepare("DELETE FROM diary WHERE title LIKE 'e2e %' OR title IN ('改过的标题','命令改的')").run();
console.log(bad ? `\n${bad} FAILED` : "\nE2E ALL PASS");
process.exit(bad ? 1 : 0);
