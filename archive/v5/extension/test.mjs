/**
 * test.mjs — carliber-memory 语义固化测试(node test.mjs, 临时 scope 造数→断言→自清理)
 * 覆盖: settleFact 三动作/组裁决不误伤/事务回滚(非 active 目标)/retain 去重/consolidate 三 op/keywords→detector
 *       task 台账(单一进行中/排队分诊/显式接手/归位/提醒器)
 * 不含: 拨号类(网络)与 pi 事件类(需运行时)
 */
import {
  settleFact, resolveConflict, retainFact, applyConsolidation, factsForLoad, factsForLoadBudgeted,
  isLessonDormant, consolidateDue,
  getFactsDb, getLessonsDb, insertLessonDraft, getLesson, setLessonStatus, setLessonResident, listResidentLessons, archiveFact, writeDiary, writeDiaryEntry, buildDetectorJson,
  logReminder, listReminders, feedbackRecent, reminderStats,
} from "./db.ts";
import { applyAdvisorResult, dropDuplicateHits, sanitizeNotes } from "./advisor.ts";
import { noteToolStart, resetDetector, turnHits, hitTriggers, taskLedgerNagDue, isAnalysisPrompt, snapshotDetector, restoreDetector, matchDetail, setLastPrompt } from "./detector.ts";
import { openLedger, executeTaskAction, getTasksDb, getTask, normalizeProjects, taskLedgerSection, fmtTasks, refreshWidget, sessionHasTask, sessionTaskContext, demoteStaleActive, upsertProject } from "./task.ts";
import { classifyProject, resolveByName } from "./classify.ts";

let failed = 0;
const ok = (cond, name) => {
  console.log(`${cond ? "✓" : "✗ FAIL"} ${name}`);
  if (!cond) failed++;
};
const st = (id) => getFactsDb().prepare("SELECT status FROM facts WHERE id=?").get(id)?.status;
const SC = "__test__";

// 幂等: 先清残留(上次失败中途退出时会留)
getFactsDb().prepare("DELETE FROM facts WHERE scope=?").run(SC);
getLessonsDb().prepare("DELETE FROM lessons WHERE scope=?").run(SC);
getLessonsDb().prepare("DELETE FROM reminder_log WHERE session=?").run(SC);

// ---- v5 沙箱: 内核不再依赖真实库数据, detector 断言用的老教训在此造(scope=global, 与真实库同名同型) ----
{
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const AG = join(process.env.CARLIBER_STATE_DIR, "AGENTS.md");
  writeFileSync(AG, "# 空\n");
  process.env.CARLIBER_AGENTS_MD = AG; // 门禁④不依赖真机全局规则
  const ts = new Date().toISOString();
  const seed = (id, title, det, sev = "medium") => getLessonsDb().prepare(
    "INSERT OR IGNORE INTO lessons(id,title,advice,severity,detector_json,status,origin,scope,counters_json,created_at,updated_at,resident,critical_candidate,channel) VALUES (?,?,?,?,?,'active','import','global','{\"hit\":0,\"failure\":0,\"recall\":0}',?,?,0,0,?)",
  ).run(id, title, "x", sev, det, ts, ts, det ? "keyword" : "semantic");
  seed("l:sed-perl-file-edit", "sed -i / perl -pi 脚本改文件", JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: "sed -i|perl -pi" }));
  seed("l:consecutive-edit", "连续编辑同一文件未重读", JSON.stringify({ type: "builtin", name: "consecutive-edit" }));
  seed("l:edit-before-read", "编辑本会话未 read 过的文件", JSON.stringify({ type: "builtin", name: "edit-before-read" }));
  seed("l:analysis-then-edit", "分析/问句任务中发起文件修改", JSON.stringify({ type: "builtin", name: "analysis-then-edit" }));
  seed("l:no-task-ledger", "多步工作未登记任务台账", JSON.stringify({ type: "builtin", name: "no-task-ledger" }));
  seed("l:rm-target-authorization-audit", "rm 删除目标逐条授权对账", JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: "rm -rf" }));
}

// ---- settleFact: new / update / conflict / rejected ----
const f1 = settleFact("端口是1521", "env", SC, "new");
ok(f1.status === "created" && st(f1.id) === "active", "settle new → active");

const dup = settleFact("端口是1521", "env", SC, "new");
ok(dup.status === "dup" && dup.id === f1.id, "settle 重复 → dup+recall++");

const up = settleFact("端口改1522", "env", SC, "update", f1.id);
ok(up.status === "superseded" && st(f1.id) === "superseded" && st(up.id) === "active", "settle update → 旧 superseded 新 active");
ok(getFactsDb().prepare("SELECT supersedes_of FROM facts WHERE id=?").get(up.id)?.supersedes_of === f1.id, "update 新条记组关联");

const f2 = settleFact("数据库在服务器A", "env", SC, "new");
const cf = settleFact("数据库在服务器B", "env", SC, "conflict", f2.id);
ok(cf.status === "conflict" && st(f2.id) === "conflict" && st(cf.id) === "conflict", "settle conflict → 双条挂起");

const rej = settleFact("__reject_probe_1__", null, SC, "update", "f:nonexistent"); // 探针勿用单字母: 会撞全局事实的子串去重(2026-11-25 实测 2 条误报)
ok(rej.status === "rejected", "supersedes 非 active 目标 → rejected(事务回滚不留半写)");
const rej2 = settleFact("__reject_probe_2__", null, SC, "update", cf.id);
ok(rej2.status === "rejected", "supersedes conflict 目标 → rejected");

// ---- 组裁决: 不误伤其他组 ----
const g1 = settleFact("旧口径=X", "env", SC, "new").id;
const g2 = settleFact("新口径=Y", "env", SC, "conflict", g1).id;
const r = resolveConflict(cf.id);
ok(r.resolved === 2 && st(cf.id) === "active" && st(f2.id) === "archived", "resolve 本组: keep active 对立 archived");
ok(st(g1) === "conflict" && st(g2) === "conflict", "resolve 不误伤其他组(仍 conflict)");
const r2 = resolveConflict(g2);
ok(r2.resolved === 2 && st(g2) === "active" && st(g1) === "archived", "第二组独立可裁决");

// ---- retain 去重三分支 ----
const n1 = retainFact("构建用 mvn package", null, SC, null);
ok(n1.status === "created", "retain 新建");
const n2 = retainFact("构建用 mvn package", null, SC, null);
ok(n2.status === "dup" && n2.id === n1.id, "retain 相同 → dup");
const n3 = retainFact("构建用 mvn package -DskipTests", null, SC, null);
ok(n3.status === "dup", "retain 包含 → dup(旧包含新)");
const n4 = retainFact("完全不同的一句", null, SC, null);
ok(n4.status === "created", "retain 不同 → 新建");

// ---- consolidate: merge / supersede / expire ----
const m1 = settleFact("redis密码redis123", "env", SC, "new").id;
const m2 = settleFact("redis密码是redis123456", "env", SC, "new").id;
const alive1 = settleFact("隔离测试条alpha", null, SC, "new").id;
const cr = applyConsolidation([
  { op: "merge", ids: [m1, m2], merged: "redis密码redis123456(容器)" },
  { op: "expire", ids: [alive1] },
  { op: "nonsense", ids: ["f:x"] },
], SC, "test");
ok(cr.applied === 2 && st(m1) === "active" && st(m2) === "archived" && st(alive1) === "expired", "consolidate merge+expire 生效, 未知 op 忽略");
const mergedText = getFactsDb().prepare("SELECT content FROM facts WHERE id=?").get(m1)?.content;
ok(mergedText === "redis密码redis123456(容器)", "merge 文本写入 keep 条(ids 首个 active)");

// ---- advisor: keywords→detector 落库 + sanitize 校验 ----
const before = getLessonsDb().prepare("SELECT COUNT(*) n FROM lessons WHERE scope=?").get(SC).n;
const applied = applyAdvisorResult({
  notes: [],
  drafts: [
    { title: "删除先授权", advice: "先问", severity: "low", keywords: ["rm -rf", "svn delete"] },
    { title: "无词教训", advice: "zz", severity: "low" },
  ],
  counters: [],
}, SC);
ok(applied.draftIds.length === 2 && getLessonsDb().prepare("SELECT COUNT(*) n FROM lessons WHERE scope=?").get(SC).n === before + 2, "drafts 落库");
const dl = getLesson(applied.draftIds[0]);
ok(dl.detector?.type === "argsRegex" && dl.detector.pattern === "rm -rf|svn delete", "keywords→argsRegex(转义 alternation)");
ok(getLesson(applied.draftIds[1]).detector === null, "无 keywords → null 走语义层");

const sane = sanitizeNotes([
  { severity: "high", kind: "lesson-hit", text: "命中", lessonId: applied.draftIds[0] },
  { severity: "high", kind: "lesson-hit", text: "编造", lessonId: "l:fake" },
  { severity: "high", kind: "hack", text: "白名单外" },
]);
ok(sane.length === 1 && sane[0].lessonId === applied.draftIds[0], "sanitize: 编造 lessonId/白名单外 kind 剔除");

// ---- 2026-11-30: advisor 不重复规则段已注入的教训; 起草查重 ----
const dedup = dropDuplicateHits([
  { severity: "medium", kind: "lesson-hit", text: "a", lessonId: "l:sed-perl-file-edit" },
  { severity: "medium", kind: "lesson-hit", text: "b", lessonId: "l:rm-target-authorization-audit" },
  { severity: "medium", kind: "drift", text: "c" },
], new Set(["l:sed-perl-file-edit"]));
ok(dedup.length === 2 && dedup.every((n) => n.lessonId !== "l:sed-perl-file-edit"), "advisor notes: 规则段已注入的教训不再重复 lesson-hit");
const dg1 = applyAdvisorResult({ notes: [], drafts: [{ title: "__查重探针__同一模式再次起草", advice: "x", severity: "low", keywords: ["__cm_dupkw__"] }], counters: [] }, SC);
const dg2 = applyAdvisorResult({ notes: [], drafts: [{ title: "__查重探针__换个说法再起草一次", advice: "x", severity: "low", keywords: ["__cm_dupkw__"] }], counters: [] }, SC);
ok(dg1.draftIds.length === 1 && dg2.draftIds.length === 0 && dg2.rejected.length === 1 && dg2.rejected[0].dupOf === dg1.draftIds[0], "drafts: 同触发词的教训不重复起草(rejected 记近似条)");
const dg3 = applyAdvisorResult({ notes: [], drafts: [{ title: "__查重探针__同一模式再次起草", advice: "y", severity: "low" }], counters: [] }, SC);
ok(dg3.draftIds.length === 0 && dg3.rejected[0]?.dupOf === dg1.draftIds[0], "drafts: 无触发词时按标题相似度查重");

// ---- 手写 diary(工具/命令通道) ----
writeDiary(null, SC, "手写流水测试", "带结论", "manual");
const dRow = getFactsDb().prepare("SELECT task_id, title, outcome FROM diary WHERE status='manual' AND scope=? ORDER BY id DESC LIMIT 1").get(SC);
ok(dRow?.task_id === null && dRow?.title === "手写流水测试" && dRow?.outcome === "带结论", "手写 diary 落库(task_id=null+outcome)");

// ---- buildDetectorJson(公共构造, memorize-lesson 同路径) ----
ok(JSON.parse(buildDetectorJson(["rm -rf", "x"]) ?? "{}").pattern === "rm -rf", "buildDetectorJson: 短词过滤+转义");
ok(buildDetectorJson("not-array") === null, "buildDetectorJson: 非数组 → null");

// ---- detector 链路(注: 用真实教训库的 sed 教训, 只读不改) ----
resetDetector();
noteToolStart("bash", { command: "sed -i 's/a/b/' /tmp/x" });
ok(turnHits.has("l:sed-perl-file-edit"), "noteToolStart: sed -i 命令→turnHits 命中(detector 链路)");
resetDetector();

// ---- 2026-11-30 规则段收窄(本会话实证的假阳性) ----
// consecutive-edit 已归档(2026-12-11 用户拍板去除): 状态机仍内置, 测试临时激活真实行验证, finally 恢复原状态
const TA = `/tmp/__cm_t_${Date.now()}_a.txt`, TB = `/tmp/__cm_t_${Date.now()}_b.txt`;
const ceStatus = getLesson("l:consecutive-edit")?.status ?? null;
if (ceStatus) setLessonStatus("l:consecutive-edit", "active");
try {
  noteToolStart("edit", { path: TA }); noteToolStart("edit", { path: TB }); noteToolStart("edit", { path: TA });
  ok(!turnHits.has("l:consecutive-edit"), "consecutive-edit 按文件计数: 两个文件交替各改不足 3 次 → 不命中");
  turnHits.clear();
  noteToolStart("edit", { path: TA });
  ok(turnHits.has("l:consecutive-edit") && /连续第3次/.test(hitTriggers.get("l:consecutive-edit") ?? ""), "consecutive-edit: 同一文件连续第 3 次编辑命中, 触发摘要带路径与次数");
  noteToolStart("read", { path: TA }); turnHits.clear();
  noteToolStart("edit", { path: TA });
  ok(!turnHits.has("l:consecutive-edit"), "consecutive-edit: read 该文件后计数清零");
} finally {
  if (ceStatus && ceStatus !== "active") setLessonStatus("l:consecutive-edit", ceStatus);
}
resetDetector();
noteToolStart("write", { path: TA });
ok(!turnHits.has("l:edit-before-read"), "edit-before-read: 新建文件不命中");
noteToolStart("write", { path: TA });
ok(!turnHits.has("l:edit-before-read"), "edit-before-read: 本会话写过的文件再写不命中(原把自己刚写的临时脚本当未读)");
noteToolStart("edit", { path: TB });
ok(turnHits.has("l:edit-before-read"), "edit-before-read: 未读未写的文件编辑仍命中");
resetDetector();
const ask = isAnalysisPrompt;
ok(ask("为什么要写 赴北京局参加…你不觉得写赴很不通顺吗"), "analysis-then-edit: 疑问句命中");
ok(ask("分析是否有多余的提醒") && ask("重新检查memory插件,分析是否有多余的提醒"), "analysis-then-edit: 分析/检查类任务命中");
ok(ask("如何修复这个报错") && ask("这个怎么写?") && ask("看看 config 里有什么问题"), "analysis-then-edit: 怎么做类提问命中");
ok(!ask("检查一下并修复这个报错") && !ask("帮我看看这个报错然后修掉") && !ask("全部修复,并加入日志方便之后统计,优化") && !ask("整理日志,生成周报"), "analysis-then-edit: 含行动指令的任务不命中");
ok(!ask("为什么失败了,帮我改好") && !ask("怎么又报错了,修一下"), "analysis-then-edit: 疑问+明确请求动作的句子不命中");
ok(!ask("[审查打断 — advisor 注入, 非用户输入] ⚠ 审查发现错误正在发生") && !ask("[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式"), "analysis-then-edit: 扩展自身注入文本不当作用户 prompt");
ok(!ask("") && !ask("字数太多了"), "analysis-then-edit: 空串/无关指令不命中");

// ---- task 台账: 单一进行中 + 排队分诊 + 显式接手(临时项目 slug=SC, 自清理; 不调 initTaskLedger, 免得结账真实会话) ----
const cleanTasks = () => {
  const d = getTasksDb();
  for (const sql of [
    "DELETE FROM task_sessions WHERE task_id IN (SELECT id FROM tasks WHERE project_id IN (SELECT id FROM projects WHERE slug=?))",
    "DELETE FROM tasks WHERE project_id IN (SELECT id FROM projects WHERE slug=?)",
    "DELETE FROM sessions WHERE project_id IN (SELECT id FROM projects WHERE slug=?)",
    "DELETE FROM projects WHERE slug=?",
  ]) d.prepare(sql).run(SC);
};
cleanTasks(); // 幂等: 先清残留
const run = (p) => executeTaskAction(p, () => {});
const idOf = (s) => Number(/T(\d+)/.exec(s)[1]);
const stOf = (id) => getTask(id)?.status;
const actCount = () => getTasksDb().prepare("SELECT COUNT(*) n FROM tasks WHERE status='active' AND project_id=(SELECT id FROM projects WHERE slug=?)").get(SC).n;

openLedger(`/tmp/${SC}`, "s1");
// T213: 项目不再由 cwd 自动建; 显式注册测试项目, add 时用 project= 显式归类
upsertProject(SC, { kind: "misc" });
const TP = { project: SC };
ok(/when 必填/.test(run({ action: "add", title: "缺分诊" })), "add 缺 when → 拒绝(出现新任务必须分诊)");
const id1 = idOf(run({ action: "add", title: "甲", steps: ["a1", "a2"], when: "later", ...TP }));
ok(stOf(id1) === "queued" && actCount() === 0, "add later → 排队, 项目无进行中");
const id2 = idOf(run({ action: "add", title: "乙", steps: ["b1", "b2"], when: "now", ...TP }));
ok(stOf(id2) === "active" && actCount() === 1, "add now → 进行中(全项目仅 1 条)");
ok(/b1/.test(run({ action: "step", id: id2, stepDone: 1 })), "add now 的创建会话已接手, 可划步");
const id3 = idOf(run({ action: "add", title: "丙", steps: ["c1", "c2"], when: "now", ...TP }));
ok(stOf(id3) === "active" && actCount() === 1 && stOf(id2) === "queued", "再 add now → 新任务进行中, 原进行中回排队(仍只 1 条)");
ok(JSON.parse(getTask(id2).steps)[0].done === true, "被顶替任务保留已划进度");
ok(/排队中/.test(run({ action: "step", id: id2, stepDone: 2 })), "排队任务不能划步");
ok(/c1/.test(run({ action: "step", id: id3, stepDone: 1 })), "进行中任务划步");

openLedger(`/tmp/${SC}`, "s2"); // 新会话: 未接手
ok(/未接手/.test(run({ action: "step", id: id3, stepDone: 2 })), "未接手会话不能划步(显式接手)");
ok(/已接手/.test(run({ action: "continue", id: id3 })), "continue 接手进行中任务");
ok(/归档/.test(run({ action: "step", id: id3, stepDone: 2 })) && stOf(id3) === "done" && actCount() === 0, "划完全部步骤 → 自动归档");
ok(!!getFactsDb().prepare("SELECT id FROM diary WHERE task_id=?").get(`T${id3}`), "归档写 diary 流水(project_id 归属, 不再靠 scope)");
ok(/启动/.test(run({ action: "continue", id: id1 })) && stOf(id1) === "active", "无进行中时接手排队任务 → 启动为进行中");
ok(/已有进行中/.test(run({ action: "continue", id: id2 })), "已有进行中时不能接手另一个排队任务");
ok(/排队中/.test(run({ action: "done", id: id2 })), "排队任务不能直接归档");
ok(/已作废/.test(run({ action: "cancel", id: id2 })) && stOf(id2) === "cancelled", "cancel 作废(留档)");
const lst = run({ action: "list" });
ok(!lst.includes(`T${id2} `) && lst.includes(`T${id1} `), "list 不含已作废任务");

openLedger(`/tmp/${SC}`, "s3"); // 未接手会话: 注入段只有摘要
const secNo = taskLedgerSection();
ok(/他项目进行中/.test(secNo) && !secNo.includes("[ ]"), "未接手会话: 注入段只给一行摘要, 不给清单");
run({ action: "continue", id: id1 });
const secYes = taskLedgerSection();
ok(/本会话在做/.test(secYes) && secYes.includes("[ ] a2"), "接手后: 注入段给清单");

// 归位: 旧模型遗留多条 active → 最近更新的留进行中, 其余转排队
const d = getTasksDb();
const testPid = d.prepare("SELECT id FROM projects WHERE slug=?").get(SC).id; // 归位只传临时项目, 不动真实库
d.prepare("UPDATE tasks SET status='active', updated_at='2026-11-25T00:00:00.000Z' WHERE id=?").run(id1);
const id4 = idOf(run({ action: "add", title: "丁", steps: ["d1"], when: "later", ...TP }));
d.prepare("UPDATE tasks SET status='active', updated_at='2026-11-25T01:00:00.000Z' WHERE id=?").run(id4);
ok(actCount() === 2 && normalizeProjects(testPid) === 1, "normalizeProjects: 2 条进行中 → 归位 1 条");
ok(actCount() === 1 && stOf(id4) === "active" && stOf(id1) === "queued", "归位后最近更新的留进行中, 其余转排队");
// 不带 pid = 全库分支(开账真实路径), 也要走到: 临时项目重置回 2 条 active 后调用
ok(
  d.prepare("UPDATE tasks SET status='active' WHERE id=?").run(id1).changes === 1 &&
    normalizeProjects() >= 1 && actCount() === 1 && stOf(id4) === "active" && stOf(id1) === "queued",
  "normalizeProjects() 不带 pid(全库分支): 临时项目归位, 最近更新的留进行中",
);
ok(normalizeProjects(testPid) === 0, "normalizeProjects 幂等");

// 提醒器: 项目有任务不再让会话静默, 只看本会话是否接手
resetDetector();
for (let i = 0; i < 3; i++) noteToolStart("bash", { command: "ls" });
ok(taskLedgerNagDue() === false, "提醒器: 本会话已接手任务 → 不提醒");
openLedger(`/tmp/${SC}`, "s4");
resetDetector();
for (let i = 0; i < 3; i++) noteToolStart("bash", { command: "ls" });
ok(taskLedgerNagDue() === true, "提醒器: 未接手会话 3 次 bash → 到期(项目有进行中任务也不再静默)");
// widget: 未接手只见摘要行; 接手后见清单; 被顶替的任务从"本会话在做"清出
openLedger(`/tmp/${SC}`, "s5");
let widget = [];
const capture = (_n, lines) => { widget = lines ?? []; };
refreshWidget(capture);
const q1 = d.prepare("SELECT COUNT(*) n FROM tasks WHERE status='queued'").get().n, a1 = d.prepare("SELECT COUNT(*) n FROM tasks WHERE status='active'").get().n;
ok(widget.length === 2 && /本会话未接手|全库进行中 \d+ 个/.test(widget[0]) && widget[1] === `◇ 全库 进行中 ${a1} · 排队 ${q1}`, "widget: 未接手会话 = 一行摘要 + 全库计数(cwd 无默认项目时显示全库进行中)");
run({ action: "continue", id: id4 });
refreshWidget(capture);
ok(widget.length === 3 && widget[0].includes(`T${id4} `) && widget[1] === "  [ ] d1" && widget[2] === `◇ 全库 进行中 ${a1} · 排队 ${q1}`, "widget: 接手后 = 标题 + 清单 + 全库计数");
const id5 = idOf(run({ action: "add", title: "戊", steps: ["e1"], when: "now", ...TP }));
refreshWidget(capture);
ok(!widget.join("\n").includes(`T${id4} `) && sessionHasTask() === true && widget[widget.length - 1] === `◇ 全库 进行中 ${a1} · 排队 ${q1 + 1}`, "widget: 被顶替回排队的任务清出, 本会话在做的是新任务");
ok(/▣|▦|✔|✖/.test(fmtTasks(true)), "/tasks all 输出含状态标记");
// 2026-11-30: advisor 任务口径只给本会话接手任务; 排队超 7 天只计数不列标题
let tctx = sessionTaskContext();
ok(tctx.lines.length === 1 && tctx.lines[0].startsWith(`T${id5} `) && tctx.queued === q1 + 1, "advisor 任务口径: 本会话接手任务 1 条 + 全库排队(排队任务不再冒充活跃任务)");
openLedger(`/tmp/${SC}`, "s7");
tctx = sessionTaskContext();
ok(tctx.lines.length === 0 && tctx.queued === q1 + 1, "advisor 任务口径: 未接手会话 → 空清单");
d.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(new Date(Date.now() - 10 * 86400_000).toISOString(), new Date(Date.now() - 10 * 86400_000).toISOString(), id1);
const secStale = taskLedgerSection();
ok(new RegExp(`排队 ${q1 + 1}`).test(secStale) && /另 \d+ 条超 7 天/.test(secStale) && !secStale.includes(`T${id1} `), "task-ledger 段: 排队超 7 天的只计数不列标题");

// ---- 2026-12-05: 防积压四件(A 分诊行 / B 陈旧降级 / C 取代警告 / D 批量+年龄) ----
// A: 排队超 14 天未动 → 注入段强制分诊行(列 id+标题+天数, 提示拍板)
d.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(new Date(Date.now() - 16 * 86400_000).toISOString(), new Date(Date.now() - 16 * 86400_000).toISOString(), id1);
const secTri = taskLedgerSection();
ok(/⚠ 陈旧待拍板/.test(secTri) && secTri.includes(`T${id1}`) && /16天/.test(secTri) && /continue 接手/.test(secTri), "A: 排队超 14 天未动 → 强制分诊行(拍板 continue/cancel/保留)");
// B: active 停滞 7 天(无 step/continue/接手活动) → 新会话开账自动降级排队
openLedger(`/tmp/${SC}`, "s8");
const idB = idOf(run({ action: "add", title: "陈旧进行中探测", steps: ["x"], when: "now", ...TP }));
const bd = new Date(Date.now() - 8 * 86400_000).toISOString();
d.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(bd, bd, idB);
d.prepare("UPDATE task_sessions SET joined_at = ? WHERE task_id = ?").run(bd, idB);
const demoted = demoteStaleActive(testPid, new Set());
ok(demoted.length === 1 && demoted[0].id === idB && demoted[0].days === 8 && stOf(idB) === "queued" && actCount() === 0, "B: 陈旧进行中(7天无活动) → 自动降级排队, 接手位解锁");
ok(/启动/.test(run({ action: "continue", id: id1 })) && stOf(id1) === "active", "B: 降级后排队任务可接手启动(不再被死 active 挡)");
// C: add 相似标题 → 取代警告(纯提示, 旧行不动)
const idC1 = idOf(run({ action: "add", title: "月度职工数据分析对比检查", steps: ["x"], when: "now", ...TP }));
const resSim = run({ action: "add", title: "月度职工数据分析对比重设计", steps: ["x"], when: "later", ...TP });
ok(/⚠ 疑似与既有任务重叠/.test(resSim) && resSim.includes(`T${idC1}`), "C: bigram Dice 相似 → 取代警告");
const resCon = run({ action: "add", title: "月度职工数据分析对比检查(补充)", steps: ["x"], when: "later", ...TP });
ok(/⚠ 疑似与既有任务重叠/.test(resCon) && resCon.includes(`T${idC1}`), "C: 标题包含(≥4字归一化) → 取代警告");
// D: cancel 批量 + /tasks 显年龄
const idD1 = idOf(run({ action: "add", title: "批量作废一号", steps: ["x"], when: "later", ...TP }));
const idD2 = idOf(run({ action: "add", title: "批量作废二号", steps: ["x"], when: "later", ...TP }));
ok(/已作废/.test(run({ action: "cancel", id: [idD1, idD2] })) && stOf(idD1) === "cancelled" && stOf(idD2) === "cancelled", "D: cancel 传 id 数组批量作废");
ok(/只支持单个/.test(run({ action: "continue", id: [idD1] })), "D: 非 cancel 动作拒绝数组 id");
ok(/\(\d+d 未动\)/.test(fmtTasks(false)), "D: /tasks 未归档任务带未动天数");
cleanTasks();

// ---- 2026-11-30: 注入与拨号日志 ----
// reminderStats 是全局统计(不分 scope), 真实库当日可能有流水 — 记基线做相对断言
const pre = reminderStats(1);
const preTotal = Number(pre.total ?? 0);
const preAdvisor = Number(pre.bySource?.advisor ?? 0);
const noiseRatePair = /^(\d+)\/(\d+)/.exec(String(pre.noiseRate));
const preNoise = Number(noiseRatePair?.[1] ?? 0);
const preMarked = Number(noiseRatePair?.[2] ?? 0);
const r1 = logReminder({ session: SC, project: SC, level: "L3", source: "rule", kind: "lesson", lessonId: "l:sed-perl-file-edit", trigger: "seg=即时 edit «x» 未读" });
logReminder({ session: SC, project: SC, level: "L2", source: "advisor", kind: "drift", text: "探针" });
const lr = listReminders(SC, 10);
ok(lr.length === 2 && lr[0].id === r1 + 1 && lr[0].level === "L2", "reminder_log: 注入流水落库, 按会话取最近, 新的在前");
ok(feedbackRecent(SC, "noise", 1) === 1 && listReminders(SC, 10)[0].feedback === "noise", "feedback: 标注本会话最近 1 条为噪音");
const rst = reminderStats(1);
ok(rst.total === preTotal + 2 && rst.bySource.advisor === preAdvisor + 1 && String(rst.noiseRate).startsWith(`${preNoise + 1}/${preMarked + 1}`) && rst.topLessons.some((x) => x.lesson === "l:sed-perl-file-edit"), "reminderStats: 注入数/来源/噪音率/按教训汇总(相对基线, 容忍真实库当日流水)");

// ---- M10: detector 跨进程快照(ZCode 宿主 hook 逐事件起进程, 状态经宿主层持久化) ----
resetDetector();
setLastPrompt("这个函数为什么错?");
noteToolStart("read", { path: "/a.ts" });
noteToolStart("edit", { path: "/b.ts" });
turnHits.add("l:snap-x");
hitTriggers.set("l:snap-x", "探针触发");
const snap = snapshotDetector();
resetDetector();
ok(turnHits.size === 0 && turnHits.has("l:snap-x") === false, "快照: resetDetector 清空 turnHits");
restoreDetector(snap);
ok(turnHits.has("l:snap-x") && hitTriggers.get("l:snap-x") === "探针触发", "快照恢复: turnHits/hitTriggers 原样灌回");
ok(isAnalysisPrompt("这个为什么报错?") === true, "快照恢复: lastPrompt 保留(analysis-then-edit 判据可用)");
const ebread = { id: "l:snap-t", severity: "high", detector: { name: "edit-before-read" } };
ok(matchDetail(ebread, "edit", { path: "/c.ts" }, false) !== null, "快照恢复: 未读过的新文件 edit 仍命中 edit-before-read");
ok(matchDetail(ebread, "edit", { path: "/a.ts" }, false) === null, "快照恢复: 快照前的 read 仍生效, 不误报");
restoreDetector(null);
const a2eProbe = { id: "l:snap-a", severity: "medium", detector: { name: "analysis-then-edit" } };
ok(turnHits.size === 0 && matchDetail(a2eProbe, "edit", { path: "/d.ts" }, false) === null, "快照: restoreDetector(null) = 全新状态(lastPrompt 清空, analysis-then-edit 不命中)");

// ---- M11: 装载段预算 / 教训休眠 / consolidate 闸门 ----
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
// 预算: updated_at 降序 + 截断 + hidden 计数
getFactsDb().prepare("DELETE FROM facts WHERE scope=?").run(SC);
const fb1 = retainFact("旧短条: " + "甲".repeat(80), null, SC, null);
const fb2 = retainFact("新长条: " + "乙".repeat(2000), null, SC, null);
const fb3 = retainFact("中短条: " + "丙".repeat(80), null, SC, null);
getFactsDb().prepare("UPDATE facts SET updated_at=? WHERE id=?").run(iso(10 * 86400_000), fb1.id);
getFactsDb().prepare("UPDATE facts SET updated_at=? WHERE id=?").run(iso(0), fb2.id);
getFactsDb().prepare("UPDATE facts SET updated_at=? WHERE id=?").run(iso(5 * 86400_000), fb3.id);
const budgeted = factsForLoadBudgeted(SC, 300);
ok(budgeted.list[0]?.id === fb2.id, "预算: 最新一条必收(即便超预算)");
// 注: factsForLoad 含 global, 真实库 global 条数不固定 → 用相对断言(本 scope 两条旧出局 + hidden 覆盖它们)
ok(budgeted.list.length === 1 && budgeted.hidden >= 2 && !budgeted.list.some((f) => f.id === fb1.id || f.id === fb3.id), "预算: 首条吃满预算后截断, 本 scope 更旧两条出局");
ok(factsForLoadBudgeted(SC, 999999).hidden === 0, "预算: 预算足够时零隐藏");

// 来源分流(T277): 用户令写直接 active; agent 自纠默认 pending 待审批
getLessonsDb().prepare("DELETE FROM lessons WHERE scope=?").run(SC);
const lu = insertLessonDraft("用户令写探针", "用户令写指令", "medium", SC, null, "user").id; // v5: 落库返回 {ok,id,status}
ok(getLesson(lu)?.status === "active" && getLesson(lu)?.origin === "user", "来源分流: user 令写直接 active+origin 如实标注");
const la = insertLessonDraft("自纠探针", "自纠指令", "medium", SC, null).id;
ok(getLesson(la)?.status === "active" && getLesson(la)?.origin === "advisor", "来源分流: 缺省(agent 自纠)过门禁即 active(v5 零 pending)");

// 休眠: hit≥20 零失败 30 天无犯错 → true; failure/critical/新锚点 → false
getLessonsDb().prepare("DELETE FROM lessons WHERE scope=?").run(SC);
const dorm = insertLessonDraft("休眠探针", "探针指令", "high", SC, null).id;
setLessonStatus(dorm, "active");
const setL = (id, counters, lastFailureAt, createdAt, severity) =>
  getLessonsDb().prepare("UPDATE lessons SET counters_json=?, last_failure_at=?, created_at=?, severity=? WHERE id=?")
    .run(JSON.stringify(counters), lastFailureAt, createdAt, severity, id);
const L = (id) => getLesson(id);
setL(dorm, { hit: 25, failure: 0, recall: 0 }, null, iso(40 * 86400_000), "high");
ok(isLessonDormant(L(dorm)) === true, "休眠: hit25/零失败/锚点40天前(无 last_failure_at 用 created_at) → 休眠");
setL(dorm, { hit: 25, failure: 1, recall: 0 }, iso(40 * 86400_000), iso(40 * 86400_000), "high");
ok(isLessonDormant(L(dorm)) === false, "休眠: 有失败记录(failure=1) → 苏醒");
setL(dorm, { hit: 25, failure: 0, recall: 0 }, null, iso(40 * 86400_000), "critical");
ok(isLessonDormant(L(dorm)) === false, "休眠: critical 永不休眠");

// 常驻模式(T273): 开关往返 + 装载命中 + 休眠豁免
const res = insertLessonDraft("常驻探针", "常驻指令", "medium", SC, JSON.stringify({ type: "builtin", name: "consecutive-edit" })).id;
setLessonStatus(res, "active");
setL(res, { hit: 25, failure: 0, recall: 0 }, null, iso(40 * 86400_000), "medium");
ok(isLessonDormant(L(res)) === true, "常驻: 满足休眠条件的锚点(用于验证豁免取装载而非休眠判断)");
setLessonResident(res, true);
ok(getLesson(res)?.resident === true, "常驻: 开");
ok(listResidentLessons(SC).list.some((l) => l.id === res && l.advice === "常驻指令"), "常驻: 装载命中(含全文, 休眠条件不拦截)");
setLessonResident(res, false);
ok(!listResidentLessons(SC).list.some((l) => l.id === res), "常驻: 关闭后退出装载");
setL(dorm, { hit: 25, failure: 0, recall: 0 }, null, iso(3 * 86400_000), "high");
ok(isLessonDormant(L(dorm)) === false, "休眠: 新建教训(created_at 3 天前) → 不休眠");
setL(dorm, { hit: 5, failure: 0, recall: 0 }, null, iso(40 * 86400_000), "high");
ok(isLessonDormant(L(dorm)) === false, "休眠: hit 不足 20 → 不休眠");

// 闸门: 无 log 看 active 总量, 有 log 看间隔+新增
getFactsDb().prepare("DELETE FROM consolidation_log WHERE scope=?").run(SC);
getFactsDb().prepare("DELETE FROM facts WHERE scope=?").run(SC);
getFactsDb().prepare("DELETE FROM facts WHERE scope=?").run("global"); // global 混入不影响 scope 精确口径, 但保干净
ok(consolidateDue(SC) === false, "闸门: 无 log 且 active<12 → false");
for (let i = 0; i < 12; i++) retainFact(`闸门造数 ${i}: ${"丁".repeat(20)}`, null, SC, null);
ok(consolidateDue(SC) === true, "闸门: 无 log 且 active≥12 → true");
getFactsDb().prepare("INSERT INTO consolidation_log(ts, scope, ops_json, model, stats_json) VALUES (?,?,?,?,?)")
  .run(iso(2 * 86400_000), SC, "[]", "test", "{}");
ok(consolidateDue(SC) === true, "闸门: 旧 log(2 天前, 出 24h 间隔) 且新增 12≥8 → true");
getFactsDb().prepare("INSERT INTO consolidation_log(ts, scope, ops_json, model, stats_json) VALUES (?,?,?,?,?)")
  .run(iso(0), SC, "[]", "test", "{}");
ok(consolidateDue(SC) === false, "闸门: 新 log(刚梳理过, 24h 内) → false");

// ---- T213 classify: 项目自动归类(纯函数, 不碰库) ----
{
  const CP = [
    { id: 1, name: "zhpt-ju", aliases: ["zhpt", "列检"], description: "运用车间职工上下班道路交通安全管理、私家车统计、台账电子化", paths: ["/Users/tongxl/work/project/zhpt-ju"], kind: "work" },
    { id: 2, name: "carliber-memory", aliases: ["cm"], description: "pi 扩展记忆系统: facts/lessons/任务台账", paths: ["/Users/tongxl/personal-project/carliber-memory"], kind: "personal" },
    { id: 3, name: "rust-pet", aliases: [], description: "桌宠 Tauri 应用", paths: ["/Users/tongxl/personal-project/rust-pet"], kind: "personal" },
  ];
  const cl = (cwd, text, root = null, explicit = null) => classifyProject({ cwd, text, explicit, projects: CP, cwdRoot: root });
  ok(cl("/Users/tongxl/personal-project/rust-pet", "桌宠适配 ZCode", "/Users/tongxl/personal-project/rust-pet").projectId === 3, "classify[回归]: git 根=rust-pet 不被排在前的 zhpt-ju 抢(root 不进所有项目候选)");
  ok(cl("/Users/tongxl/personal-project/rust-pet", "随便").projectId === 3 && cl("/Users/tongxl/personal-project/rust-pet", "随便").confidence === 1, "classify: paths 精确 → 1.00");
  ok(cl("/Users/tongxl", "职工台账电子化存储查询").projectId === 1, "classify: 描述召回率 → zhpt-ju(短标题 vs 长描述 dice 失灵, 用召回)");
  ok(cl("/Users/tongxl", "导入 ssh config 到 Motty").projectId === null, "classify: 都不中 → 无项目(null)");
  ok(cl("/tmp", "任务修复功能更新检查").projectId === null, "classify: 停用词/通用词不乱归");
  ok(cl("/Users/tongxl", "zhpt-ju 同步源改 HTTP").confidence === 1, "classify: 名字完整出现 → 1.00");
  ok(cl("/Users/tongxl", "carliber-memory 改 index.ts", null, "rust-pet").projectId === 3, "classify: 显式别名优先于语义");
  ok(cl("/Users/tongxl", "x", null, "不存在项目").needConfirm === true, "classify: 显式但未注册 → null + needConfirm");
  const deep = cl("/Users/tongxl/work/project/zhpt-ju/src/deep/a/b/c/d/e/f/g/h", "随便", "/Users/tongxl/work/project/zhpt-ju");
  ok(deep.projectId === 1 && deep.confidence >= 0.4, `classify: 深子目录 paths 衰减仍 ≥0.4 (${deep.confidence})`);
  ok(/压过|语义另指/.test(cl("/Users/tongxl/work/project/zhpt-ju", "carliber-memory 改 index.ts", "/Users/tongxl/work/project/zhpt-ju").reason), "classify: 路径与语义冲突时 reason 说明两边");
  ok(resolveByName(CP, "CM").id === 2 && resolveByName(CP, "列检").id === 1, "resolveByName: 大小写不敏感 + 别名");
}
// ---- T213 diary: 工作单元合并(同 task_id → 更新不新建) ----
{
  const m1 = writeDiaryEntry({ taskId: "T__merge_probe__", projectId: null, title: "合并探针一", status: "manual" });
  const m2 = writeDiaryEntry({ taskId: "T__merge_probe__", projectId: null, title: "合并探针二", outcome: "有结论", status: "manual" });
  ok(m1.merged === false && m2.merged === true && m2.id === m1.id, "diary: 第二次同 task_id → merged=true 同 id");
  const rows = getFactsDb().prepare("SELECT id, title, outcome FROM diary WHERE task_id=?").all("T__merge_probe__");
  ok(rows.length === 1 && rows[0].outcome === "有结论", "diary: 同 task_id 两次写 → 合并为 1 条(outcome 补写)");
  ok(getFactsDb().prepare("SELECT local_date FROM diary WHERE id=?").get(rows[0].id).local_date.match(/^\d{4}-\d{2}-\d{2}$/), "diary: local_date 列回填 YYYY-MM-DD");
  getFactsDb().prepare("DELETE FROM diary WHERE task_id=?").run("T__merge_probe__");
}

// ---- 清理(全部测试 scope 数据) ----
getFactsDb().prepare("DELETE FROM facts WHERE scope=?").run(SC);
getFactsDb().prepare("DELETE FROM diary WHERE scope=?").run(SC);
getLessonsDb().prepare("DELETE FROM lessons WHERE scope=?").run(SC);
getLessonsDb().prepare("DELETE FROM reminder_log WHERE session=?").run(SC);
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
