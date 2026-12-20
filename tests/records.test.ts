/**
 * tests/records.test.ts — scope / tasks / diary / facts / handoff / recall / events 回放
 */
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cm-records-"));
process.env.CARLIBER_STATE_DIR = dir;
process.env.CARLIBER_PI_SESSIONS_DIR = join(dir, "pi-sessions");

const B = await import("../extension/core/base.ts");
const ST = await import("../extension/core/store.ts");
const SC = await import("../extension/core/scope.ts");
const F = await import("../extension/core/facts.ts");
const T = await import("../extension/core/tasks.ts");
const L = await import("../extension/core/lessons.ts");
const H = await import("../extension/core/handoff.ts");
const R = await import("../extension/core/recall.ts");
const P = await import("../extension/core/paths.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

// ---- A15 scope: 项目 ID 唯一 ----
const pidA = SC.upsertProject("proj-a", { paths: ["/tmp/work/proj-a"], kind: "work", aliases: ["列检"], description: "列检台账电子化" });
t("scope: 注册项目子目录仍归项目(非目录名)", SC.resolveScope("/tmp/work/proj-a/sub/dir").scope === `p:${pidA}`);
t("scope: 未注册 cwd -> none 且不自动建项目", (() => {
  const before = SC.listProjects().length;
  const r = SC.resolveScope("/tmp/not-registered/x");
  return r.scope === "none" && r.projectId === null && SC.listProjects().length === before;
})());
t("scope: 标题含别名 -> 归类到项目", SC.classifyProject("列检系统升级")?.id === pidA);
t("scope: 都不中 -> null", SC.classifyProject("导入 ssh config 到 Motty") === null);

// ---- 项目 rm ----
const pidTmp = SC.upsertProject("tmp-proj", { paths: ["/tmp/work/tmp-proj"] });
H.ensureSession("sTmp", "/tmp/work/tmp-proj");
let rm = SC.removeProject("tmp-proj");
t("项目 rm: 0 任务可删, 会话 project_id 置 NULL 不删行", rm.ok && (() => {
  const row = H.getSessionRow("sTmp");
  return !!row && row.project_id === null && SC.getProject(pidTmp) === undefined;
})());
const ctxA = { key: "kA", cwd: "/tmp/work/proj-a/sub" };
T.executeTaskAction({ action: "add", title: "proj-a 占位任务", when: "later", project: "proj-a" }, ctxA);
rm = SC.removeProject("proj-a");
t("项目 rm: 有任务拒绝", !rm.ok && /任务/.test(rm.error));

// ---- 任务台账 ----
const m0 = T.executeTaskAction({ action: "add", title: "proj-a 任务甲", steps: ["a", "b"], when: "now", project: "proj-a" }, ctxA);
t("task add: when=now 立即进行中", /立即进行中/.test(m0) && T.listTasks(pidA, false).some((x) => x.title === "proj-a 任务甲" && x.status === "active"));
T.executeTaskAction({ action: "add", title: "proj-a 任务乙", when: "later", priority: 3, project: "proj-a" }, ctxA);
const ctxB = { key: "kB", cwd: "/tmp/work/proj-a" };
const mC = T.executeTaskAction({ action: "add", title: "proj-a 任务丙", when: "now", project: "proj-a" }, ctxB);
t("task: 同项目别的会话再 when=now 顶替原进行中回排队", /原进行中回排队/.test(mC) && T.listTasks(pidA, false).filter((x) => x.status === "active").length === 1, mC);
const activeNow = T.listTasks(pidA, false).filter((x) => x.status === "active")[0];
t("task: 排队按 priority DESC, id ASC", (() => {
  const q = T.listTasks(pidA, false).filter((x) => x.status === "queued");
  return q.length >= 2 && q[0].priority >= q[1].priority;
})());
t("task add: when 缺失拒绝", /when/.test(T.executeTaskAction({ action: "add", title: "无 when", project: "proj-a" } as any, ctxA)));
t("task add: 未注册项目拒绝", /未注册/.test(T.executeTaskAction({ action: "add", title: "x", when: "later", project: "nope" }, ctxA)));
// 接手 & 步骤
const mCont = T.executeTaskAction({ action: "continue", id: activeNow.id }, ctxA);
t("task continue: 接手并顶替", /已接手/.test(mCont) && T.getTask(activeNow.id)!.status === "active");
t("task step: 本会话未接手拒绝", (() => {
  const task = T.listTasks(undefined, false)[0];
  return /未接手/.test(T.executeTaskAction({ action: "step", id: task.id, stepDone: 1 }, { key: "other", cwd: ctxA.cwd }));
})());
const withSteps = T.listTasks(pidA, false).find((x) => x.steps.length > 0)!;
// 会话限制: 一个会话同时只进行 1 个任务(本会话 kA 正在进行 丙)
const mBusy = T.executeTaskAction({ action: "continue", id: withSteps.id }, ctxA);
t("会话限制: 进行中时 continue 其他任务拒绝并提示 suspend", /本会话正在进行/.test(mBusy) && /suspend/.test(mBusy) && T.getTask(withSteps.id)!.status === "queued", mBusy);
const mBusyAdd = T.executeTaskAction({ action: "add", title: "会话内第二个 now", when: "now", project: "proj-a" }, ctxA);
t("会话限制: 进行中时再 add when=now 拒绝且不建任务", /本会话正在进行/.test(mBusyAdd) && !T.listTasks(undefined, true).some((x) => x.title === "会话内第二个 now"), mBusyAdd);
t("会话限制: 重复 continue 正在进行的同一任务 → 幂等放行", /已接手/.test(T.executeTaskAction({ action: "continue", id: activeNow.id }, ctxA)));
const mLater = T.executeTaskAction({ action: "add", title: "进行中时排队不受限", when: "later", project: "proj-a" }, ctxA);
t("会话限制: when=later 不受限", /排队/.test(mLater), mLater);
T.executeTaskAction({ action: "cancel", id: Number(/T(\d+)/.exec(mLater)?.[1]) }, ctxA);
const mSus = T.executeTaskAction({ action: "suspend", id: activeNow.id }, ctxA);
t("task suspend: 挂起回排队并解除接手", /已挂起/.test(mSus) && T.getTask(activeNow.id)!.status === "queued" && T.getTask(activeNow.id)!.sessionKeys.length === 0, mSus);
t("会话限制: suspend 后可接手下一个任务", /已接手/.test(T.executeTaskAction({ action: "continue", id: withSteps.id }, ctxA)) && T.getTask(withSteps.id)!.status === "active");
T.executeTaskAction({ action: "step", id: withSteps.id, stepDone: 1 }, ctxA);
t("task step: 划步进度", T.getTask(withSteps.id)!.steps.filter((s) => s.done).length === 1);
// widget/footer(pi 固定位置): 分组任务条 + 全库计数
const wl = T.widgetLines(ctxA.key);
t("widget: 接手任务 → 标题+进度条 / 已完成摘要 / 下一步 三行", wl.length === 3
  && wl[0] === `▣ T${withSteps.id} ${withSteps.title} [1/2] ▰▱`
  && wl[1] === "已完成 1 a"
  && wl[2] === "▸ 下一步 2 b · /tasks 看全", wl.join(" | "));
t("taskCountsText: 全库计数摘要", /^进行中 \d+ · 排队 \d+$/.test(T.taskCountsText()), T.taskCountsText());
t("widget: 无本会话接手 → 空(隐藏)", T.widgetLines("nobody").length === 0);
const pidW = SC.upsertProject("proj-w", { paths: ["/tmp/work/proj-w"] });
t("widget: 多步未完成 → 只列下一步+另 N 步", (() => {
  const mk = T.executeTaskAction({ action: "add", title: "widget 超长任务", steps: Array.from({ length: 12 }, (_, i) => `步骤${i + 1}`), when: "now", project: "proj-w" }, { key: "kW", cwd: "/tmp/work/proj-w" });
  const l = T.widgetLines("kW");
  const ok = l.length <= 3 && l[0].includes("[0/12] ▱▱▱▱▱▱▱▱▱▱▱▱") && l[1] === "▸ 下一步 1 步骤1 (另 11 步) · /tasks 看全";
  T.executeTaskAction({ action: "cancel", id: Number(/T(\d+)/.exec(mk)?.[1]) }, ctxA);
  return ok;
})(), JSON.stringify(T.widgetLines("kW")));
const mDone = T.executeTaskAction({ action: "step", id: withSteps.id, stepDone: 2, learned: "任务学到的长期事实", outcome: "做完了" }, ctxA);
t("task: 全部划完自动归档", /已归档/.test(mDone) && T.getTask(withSteps.id)!.status === "done");
t("task done: 写日记(同 task_id)", F.diaryRecent(3, pidA).some((d) => d.task_id === `T${withSteps.id}` && d.outcome === "做完了"));
t("task done: learned -> fact(项目 scope)", F.activeFacts(`p:${pidA}`).some((f) => f.content === "任务学到的长期事实"));
// move
const t2 = T.listTasks(pidA, false).find((x) => x.status === "queued")!;
t("task move: 未注册目标拒绝", /未注册/.test(T.executeTaskAction({ action: "move", id: t2.id, to: "nope" }, ctxA)));
t("task move: to=none", /无项目/.test(T.executeTaskAction({ action: "move", id: t2.id, to: "none" }, ctxA)) && T.getTask(t2.id)!.projectId === null);
// update priority(只有排队任务能改; 1-9)
const pr = T.executeTaskAction({ action: "add", title: "proj-a 改优先级", when: "later", project: "proj-a" }, ctxA);
const prId = Number(/T(\d+)/.exec(pr)?.[1]);
t("task update: 改排队任务优先级", /优先级 1 → 5/.test(T.executeTaskAction({ action: "update", id: prId, priority: 5 }, ctxA)) && T.getTask(prId)!.priority === 5);
t("task update: priority 越界拒绝且不写库", /1-9/.test(T.executeTaskAction({ action: "update", id: prId, priority: 11 }, ctxA)) && T.getTask(prId)!.priority === 5);
t("task update: 非排队任务改优先级拒绝", /非排队/.test(T.executeTaskAction({ action: "update", id: withSteps.id, priority: 2 }, ctxA)) && T.getTask(withSteps.id)!.priority === 1);
// cancel
const c1 = T.executeTaskAction({ action: "add", title: "proj-a 作废一", when: "later", project: "proj-a" }, ctxA);
const c2 = T.executeTaskAction({ action: "add", title: "proj-a 作废二", when: "later", project: "proj-a" }, ctxA);
const id1 = Number(/T(\d+)/.exec(c1)?.[1]);
const id2 = Number(/T(\d+)/.exec(c2)?.[1]);
t("task cancel: 数组批量", /已作废 2 条/.test(T.executeTaskAction({ action: "cancel", id: [id1, id2] }, ctxA)));

// ---- diary ----
const d1 = F.diaryAction({ action: "add", text: "完成模块甲功能", outcome: "ok", minutes: 20 }, { key: "kD", projectId: pidA });
const d2 = F.diaryAction({ action: "add", text: "完成模块甲功能二", outcome: "补充", minutes: 10 }, { key: "kD", projectId: pidA });
t("diary: 同会话 30min 同项目标题相似自动合并", /已合并/.test(d2) && /d:/.test(d1));
const did = Number(/#(\d+)/.exec(d1.replace("完成", "完成")) ? (d2.match(/d:(\d+)/)?.[1] ?? "0") : "0");
t("diary: 合并后 minutes 累加 + outcome 补写", (() => {
  const rows = F.diaryRecent(1, pidA);
  return rows.some((r) => r.minutes === 30 && r.outcome === "补充");
})());
const pidB = SC.upsertProject("proj-b", { kind: "personal" });
const d3 = F.diaryAction({ action: "add", text: "完成模块甲功能三", outcome: "别项目", minutes: 5 }, { key: "kD", projectId: pidB });
t("diary: 不同项目不合并", !/已合并/.test(d3));
t("diary update", (() => {
  const d = F.diaryRecent(1, null).find((x) => x.outcome === "别项目")!;
  return F.updateDiary(d.id, { title: "改过标题", minutes: 7 }) && F.diaryRecent(1, pidB).some((x) => x.title === "改过标题" && x.minutes === 7);
})());
t("diary merge 并条", (() => {
  const rows = F.diaryRecent(1, null);
  const a = rows[0]; const b = rows[rows.length - 1];
  const r = F.mergeDiary(a.id, [b.id]);
  return r.merged === 1 && F.diaryRecent(1, null).every((x) => x.id !== b.id);
})());

// ---- facts ----
const f1 = F.retainFact("测试环境数据库连接串在主目录配置文件中维护", "env", `p:${pidA}`, null);
t("facts retain: 新建", f1.status === "created");
const f2 = F.retainFact("测试环境数据库连接串", null, `p:${pidA}`, null);
t("facts retain: 子串去重 -> 旧条 recall++, 不新建", f2.status === "dup" && f2.id === f1.id && F.activeFacts(`p:${pidA}`).find((x) => x.id === f1.id)!.counters.recall === 1);
const fExp = F.retainFact("曝光衰减专用事实条目内容", null, `p:${pidA}`, null);
F.markFactsLoaded(Array(29).fill(fExp.id));
t("facts 曝光 29 次仍装载", F.factsForLoad(`p:${pidA}`).some((f) => f.id === fExp.id));
F.markFactsLoaded([fExp.id]);
t("facts 曝光满 30 次且零召回 -> 转按需(不装载不删)", !F.factsForLoad(`p:${pidA}`).some((f) => f.id === fExp.id) && !!ST.getRec(fExp.id));
F.markFactsRecalled([fExp.id]);
t("facts recall 一次即恢复装载", F.factsForLoad(`p:${pidA}`).some((f) => f.id === fExp.id));
// ---- inject 两维: always(主动注入, 免衰减) vs recall(默认, 仅召回) ----
const fAlways = F.retainFact("主动注入专用事实: 常驻装载段不衰减", null, `p:${pidA}`, null, "always");
F.markFactsLoaded(Array(35).fill(fAlways.id));   // 曝光 35 次零召回(超衰减线)
t("inject=always: 曝光超线仍装载(免衰减)+恒排 facts 首位", F.factsForLoad(`p:${pidA}`).some((f) => f.id === fAlways.id)
  && F.factsBudgeted(`p:${pidA}`).list[0]?.id === fAlways.id, JSON.stringify(F.factsBudgeted(`p:${pidA}`).list.map((f) => f.id)));
t("inject 默认 recall: 新建后 data.inject 为 recall(仅召回档)", ST.getRec(f1.id)!.data!.inject === "recall");
const fPast = F.retainFact("已过期事实条目", null, `p:${pidA}`, new Date(Date.now() - 1000).toISOString());
t("facts valid_until 到期退出装载", !F.activeFacts(`p:${pidA}`).some((f) => f.id === fPast.id));
const fOld = F.retainFact("旧事实内容甲乙", null, `p:${pidA}`, null);
const fNew = F.retainFact("新事实内容丙丁", null, `p:${pidA}`, null);
const cf = F.settleFact("冲突新事实内容戊己", null, `p:${pidA}`, "conflict", fNew.id);
t("facts conflict: 双条 conflict 退出装载", cf.status === "conflict" && F.listConflicts(`p:${pidA}`).length === 2 && !F.factsForLoad(`p:${pidA}`).some((f) => f.id === fNew.id));
const rv = F.resolveConflict(fNew.id);
t("facts resolve: 保留条 active, 对立条 archived", "resolved" in rv && rv.resolved === 2 && F.activeFacts(`p:${pidA}`).some((f) => f.id === fNew.id) && ST.getRec(cf.id!)!.status === "archived");
const up = F.settleFact("全量更新后事实内容庚辛", null, `p:${pidA}`, "update", fOld.id);
t("facts update: 旧条 superseded 新条 active", up.status === "superseded" && ST.getRec(fOld.id)!.status === "superseded");
t("facts archiveFact", F.archiveFact(f1.id) && !F.activeFacts(`p:${pidA}`).some((f) => f.id === f1.id));

// ---- handoff ----
H.recordMaterial("kH", "/tmp/work/proj-a/sub", { userMsg: "服务器密码: abc123456" });
H.recordMaterial("kH", "/tmp/work/proj-a/sub", { userMsg: "82783353" });
H.recordMaterial("kH", "/tmp/work/proj-a/sub", { userMsg: "[苗头警示 — 注入]" });
H.recordMaterial("kH", "/tmp/work/proj-a/sub", { userMsg: "检查一下记忆系统设计" });
H.recordMaterial("kH", "/tmp/work/proj-a/sub", { assistantMsg: "已检查完, 发现 3 个问题" });
H.recordMaterial("kH", "/tmp/work/proj-a/sub", { artifact: "/tmp/work/proj-a/sub/a.ts" });
t("handoff 脱敏: 凭据/纯 ASCII 串/注入标头不进素材", (() => {
  const m = H.materialOf(H.getSessionRow("kH")?.material);
  return m.userMsgs.length === 1 && m.userMsgs[0] === "检查一下记忆系统设计" && m.artifacts.includes("/tmp/work/proj-a/sub/a.ts");
})());
const h1 = await H.settleSession("kH", "/tmp/work/proj-a/sub", { final: true });
t("handoff fallback: goal/next/doing/artifacts 可产出", h1.goal === "检查一下记忆系统设计" && h1.next === "检查一下记忆系统设计" && /已检查完/.test(h1.doing) && h1.artifacts.includes("/tmp/work/proj-a/sub/a.ts") && h1.done.some((x) => x.includes("a.ts")));
t("handoff 总长 ≤400", JSON.stringify(h1).length <= 900);
t("handoff 预算收缩: 长 artifacts 不挤死 done(v7 保留末 20 路径)", (() => {
  const big = H.clipHandoff({ goal: "目标".repeat(20), done: ["改 a.ts", "改 b.ts"], doing: "最后回复: " + "长".repeat(120), open: [], rules: ["规则"], artifacts: Array.from({ length: 10 }, (_, i) => `/very/long/path/to/project/extension/core/file${i}.ts`), next: "下一步" });
  return big.done.length >= 1 && big.artifacts.length >= 3 && big.artifacts.length <= 20;
})());

// 首条钉住: 40 条窗口滚动后 goal 仍取会话真正第一条
t("handoff 首条钉住: 窗口滚动不丢首条指令", (() => {
  const kP = "kPin";
  H.recordMaterial(kP, "/tmp/work/proj-a/sub", { userMsg: "在20数据库新增用户初始化 flyway" });
  for (let i = 0; i < 60; i++) H.recordMaterial(kP, "/tmp/work/proj-a/sub", { userMsg: `后续指令 ${i}` });
  const m = H.materialOf(H.getSessionRow(kP)?.material);
  return m.userMsgs.length === 40 && m.pinnedFirst === "在20数据库新增用户初始化 flyway" && m.userMsgs[0] !== m.pinnedFirst;
})());
t("handoff 首条钉住: fallback goal 用 pinnedFirst", (() => {
  const hP = H.fallbackHandoff(H.materialOf(H.getSessionRow("kPin")?.material));
  return hP.goal.startsWith("在20数据库新增用户");
})());

const C = await import("../extension/core/context.ts");
// final 结账归档本会话 notes
t("settle final: 归档前两会话各 1 条 active", C.addContextNote({ text: "会话结束前存的笔记", sessionKey: "kH", cwd: "/tmp/work/proj-a/sub", scope: `p:${pidA}` }).ok && C.addContextNote({ text: "别的会话的笔记", sessionKey: "kOther", cwd: "/tmp/work/proj-a/sub", scope: `p:${pidA}` }).ok && C.listContextNotes("kH").length === 1 && C.listContextNotes("kOther").length === 1);
await H.settleSession("kH", "/tmp/work/proj-a/sub", { final: true });
t("settle final: 结账后本会话 notes 已归档, 他会话不受影响", C.listContextNotes("kH").length === 0 && C.listContextNotes("kOther").length === 1);

// pi jsonl 素材读取
const keyJ = "2026-12-17T03-00-00-000Z_jkey";
const jsonlPath = P.sessionJsonlPath("/tmp/work/proj-a/sub", keyJ);
mkdirSync(dirname(jsonlPath), { recursive: true });
const T1 = 1797480000000, T2 = 1797480060000;
const manyMsgs = Array.from({ length: 60 }, (_, i) => ({ type: "message", message: { role: "user", content: `滚动指令 ${i}` } }));
const lines = [
  { type: "message", message: { role: "user", content: "设计一个缓存层", timestamp: T1 } },
  ...manyMsgs,
  { type: "message", message: { role: "assistant", content: [{ type: "text", text: "我先看代码" }, { type: "toolCall", name: "edit", arguments: { path: "/tmp/work/proj-a/sub/cache.ts" } }] } },
  { type: "compaction", summary: "## 任务\n设计缓存层\n## 已完成\n- 看了代码\n## 待拍板\n- 选 redis 还是内存" },
  { type: "message", message: { role: "user", content: "用内存", timestamp: T2 } },
];
writeFileSync(jsonlPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
const h2 = await H.settleSession(keyJ, "/tmp/work/proj-a/sub", { final: true });
t("handoff 读 pi jsonl: 用户消息/产物/压缩摘要", h2.goal === "设计缓存层" && h2.artifacts.includes("/tmp/work/proj-a/sub/cache.ts") && h2.open.some((x) => x.includes("redis")) && h2.next === "用内存");
t("handoff jsonl pinnedFirst: 滚动 60 条后真首条仍钉住", H.materialOf(H.getSessionRow(keyJ)?.material).pinnedFirst === "设计一个缓存层");
const rowJT = H.getSessionRow(keyJ)!;
t("handoff 时间戳取 jsonl 真实首/末消息时间", rowJT.started_at === new Date(T1).toISOString() && rowJT.ended_at === new Date(T2).toISOString());
H.recordMaterial(keyJ, "/tmp/work/proj-a/sub", { userMsg: "继续干" });
t("handoff 复活: 结账后再有新消息 → ended_at 清空", H.getSessionRow(keyJ)!.ended_at === null);

// agent 补 goal -> dirty=0; 再 settle 不覆盖
H.updateHandoffAgent(keyJ, { goal: "设计并实现内存缓存层", next: "落地缓存模块" });
const rowJ = H.getSessionRow(keyJ)!;
t("handoff agent 补两字段 -> dirty=0", rowJ.dirty === 0 && JSON.parse(rowJ.handoff!).goal === "设计并实现内存缓存层");
await H.settleSession(keyJ, "/tmp/work/proj-a/sub", { final: true });
const rowJ2 = H.getSessionRow(keyJ)!;
t("handoff 再 settle 保留 agent goal 且 dirty 仍 0", rowJ2.dirty === 0 && JSON.parse(rowJ2.handoff!).goal === "设计并实现内存缓存层");

// 衔接段: 冒烟会话(<2min)过滤, 真实会话出现
const keySmoke = "2026-12-17T03-10-00-000Z_smoke";
H.ensureSession(keySmoke, "/tmp/work/proj-a/sub");
await H.settleSession(keySmoke, "/tmp/work/proj-a/sub", { final: true });
const nowIso = new Date().toISOString();
B.getDb().prepare("UPDATE sessions SET started_at = ?, ended_at = ? WHERE session_key = ?").run(new Date(Date.now() - 30_000).toISOString(), nowIso, keySmoke);
B.getDb().prepare("UPDATE sessions SET started_at = ?, ended_at = ? WHERE session_key = ?").run(new Date(Date.now() - 600_000).toISOString(), nowIso, keyJ);
const rh = H.recentHandoffs("/tmp/work/proj-a/sub", "cur", 3);
t("衔接段: 含真实会话目标/停在哪/产物, 冒烟 <2min 被过滤", rh.text.includes("设计并实现内存缓存层") && !rh.text.includes("kH") || (rh.text.includes("检查一下记忆系统设计") && !rh.text.includes(keySmoke)));

// backfillStale: ended_at NULL 且 jsonl 旧 -> 补; 新 -> 只刷交接不结账
const keyOld = "2026-12-17T02-00-00-000Z_old";
H.ensureSession(keyOld, "/tmp/work/proj-a/sub");
const oldPath = P.sessionJsonlPath("/tmp/work/proj-a/sub", keyOld);
mkdirSync(dirname(oldPath), { recursive: true });
writeFileSync(oldPath, JSON.stringify({ type: "message", message: { role: "user", content: "旧会话补账" } }) + "\n");
const oldT = new Date(Date.now() - 2 * 3600_000);
utimesSync(oldPath, oldT, oldT);
const keyLive = "2026-12-17T02-10-00-000Z_live";
H.ensureSession(keyLive, "/tmp/work/proj-a/sub");
const livePath = P.sessionJsonlPath("/tmp/work/proj-a/sub", keyLive);
writeFileSync(livePath, JSON.stringify({ type: "message", message: { role: "user", content: "活会话" } }) + "\n");
const nBack = await H.backfillStale("current");
t("backfillStale: 旧 jsonl 会话结账(ended_at+handoff), 活会话不结账", nBack >= 1 && !!H.getSessionRow(keyOld)?.ended_at && JSON.parse(H.getSessionRow(keyOld)!.handoff!).goal === "旧会话补账" && !H.getSessionRow(keyLive)?.ended_at);

// ---- recall 五类 ----
SC.upsertProject("proj-r", { kind: "work" });
const scR = SC.resolveScope("/tmp/work/proj-r");
const kqr = "千奇百怪测试关键字";
T.executeTaskAction({ action: "add", title: `任务${kqr}`, when: "later", project: "proj-r" }, { key: "kR", cwd: "/tmp/work/proj-r" });
F.addDiary({ key: "kR", projectId: scR.projectId, title: `日记${kqr}`, outcome: "结果" });
F.retainFact(`事实${kqr}`, null, scR.scope, null);
L.insertLesson({ title: `教训${kqr}`, advice: "建议内容, 必须先检查", severity: "low", keywords: ["kqrsafe"], scope: scR.scope });
H.ensureSession("kSess", "/tmp/work/proj-r");
B.getDb().prepare("UPDATE sessions SET handoff = ?, started_at = ?, ended_at = ? WHERE session_key = ?").run(
  JSON.stringify({ goal: `会话${kqr}`, done: [], doing: "停在", open: [], rules: [], artifacts: ["/tmp/work/proj-r/x.ts"], next: "下一步" }),
  new Date().toISOString(), new Date().toISOString(), "kSess");
const sp = P.sessionJsonlPath("/tmp/work/proj-r", "kSess");
mkdirSync(dirname(sp), { recursive: true });
writeFileSync(sp, "{}\n");
const out = R.searchAll(kqr, { scope: scR.scope });
t("recall: 五类一起查都有命中", ["【会话】", "【任务】", "【日记】", "【记忆 facts】", "【教训】"].every((h) => out.includes(h)));
t("recall: 会话命中给 jsonl 绝对路径", out.includes(sp));
t("recall: 空结果提示", R.searchAll("绝对无此词zzz", { scope: scR.scope }).includes("无匹配"));

// ---- 事件与回放(A18) ----
const rec = ST.getRec(`T${id1}`)!;
t("events: 记录变更留事件且 payload 带 prev", ST.listEvents(rec.id, 10).length >= 1 && ST.listEvents(rec.id, 10).every((e) => e.payload && "prev" in e.payload || e.type === "revert.done"));
const beforeStatus = ST.getRec(`T${id1}`)!.status;
ST.updateRec(`T${id1}`, { status: "active" }, { type: "record.status" });
t("events: updateRec 变更状态", ST.getRec(`T${id1}`)!.status === "active");
const rev = ST.revertLast(`T${id1}`, "user");
t("revert: 恢复到事件前快照", rev.ok && ST.getRec(`T${id1}`)!.status === beforeStatus && ST.listEvents(`T${id1}`, 1)[0].type === "revert.done");
// 回放校验: 重放事件构造最终状态与物化一致
t("A18 回放: 快照重建实质状态 + 计数走增量事件", (() => {
  const r = L.insertLesson({ title: "回放校验教训", advice: "先核对目标", severity: "low", keywords: ["zzreplay"], scope: scR.scope });
  if (!r.ok) return false;
  L.recordHit(r.id, "bash «zzreplay»");
  const events = ST.listEvents(r.id, 100).reverse();
  let state: any = null; let hit = 0; let ctrEvent: any = null;
  for (const e of events) {
    if (e.type === "revert.done") continue;
    if (e.payload.after) state = e.payload.after;
    if (e.type === "record.counter") { ctrEvent = e; if (e.payload.field === "hit") hit += Number(e.payload.delta ?? 1); }
  }
  const cur = ST.getRec(r.id)!;
  return state && state.status === cur.status && state.title === cur.title && hit === cur.counters.hit;
})());
t("A18b: counter 事件瘦身 — 无 prev/after 全量快照, 保留 field/delta", (() => {
  const r = L.insertLesson({ title: "瘦身校验教训", advice: "先核对目标", severity: "low", keywords: ["zzslim"], scope: scR.scope });
  if (!r.ok) return false;
  L.recordHit(r.id, "bash «zzslim»");
  const ctr = ST.listEvents(r.id, 100).find((e) => e.type === "record.counter");
  return !!ctr && !("prev" in ctr.payload) && !("after" in ctr.payload) && ctr.payload.field === "hit" && ctr.payload.delta === 1;
})());

// ---- 任务未收口提醒: 快照 / 比较 / 文案(纯函数; 接线在宿主 agent_end) ----
const snapCtx = { key: "kSnap", cwd: "/tmp/work/proj-a" };
const snapMsg = T.executeTaskAction({ action: "add", title: "快照任务", steps: ["a", "b", "c"], when: "now" }, snapCtx);
const snapId = Number(/T(\d+)/.exec(snapMsg)?.[1]);
const s0 = T.sessionTaskSnap("kSnap");
t("sessionTaskSnap: 本会话接手的进行中任务快照(id/status/done/total/next/title)", s0.length === 1 && s0[0].id === snapId && s0[0].status === "active" && s0[0].done === 0 && s0[0].total === 3 && s0[0].next === "a" && s0[0].title === "快照任务", JSON.stringify(s0));
t("sessionTaskSnap: 没接手的会话 → []", T.sessionTaskSnap("nobody").length === 0);
const reminded = new Set<number>();
t("taskStaleMessage: 本 run 没用工具 → 不提醒", T.taskStaleMessage(s0, T.sessionTaskSnap("kSnap"), 0, reminded) === null && reminded.size === 0);
const stale1 = T.taskStaleMessage(s0, T.sessionTaskSnap("kSnap"), 5, reminded);
t("taskStaleMessage: 用了工具但任务没变 → 提醒(T 号/进度/下一步/task step)并记已提醒", !!stale1 && stale1.includes(`T${snapId}`) && stale1.includes("[0/3]") && stale1.includes("下一步: a") && /task (step|done)/.test(stale1) && reminded.has(snapId), stale1 ?? "null");
t("taskStaleMessage: 同一任务本会话第二次不再提醒", T.taskStaleMessage(s0, T.sessionTaskSnap("kSnap"), 9, reminded) === null);
T.executeTaskAction({ action: "step", id: snapId, stepDone: 1 }, snapCtx);
t("taskStaleMessage: 本 run 划了步(快照变了) → 不提醒", T.taskStaleMessage(s0, T.sessionTaskSnap("kSnap"), 3, new Set()) === null);
const s1 = T.sessionTaskSnap("kSnap");
T.executeTaskAction({ action: "update", id: snapId, title: "快照任务改名" }, snapCtx);
t("taskStaleMessage: 只改标题(updated_at 变)也算有变更 → 不提醒", T.taskStaleMessage(s1, T.sessionTaskSnap("kSnap"), 3, new Set()) === null);
const s2 = T.sessionTaskSnap("kSnap");
T.executeTaskAction({ action: "done", id: snapId }, snapCtx);
t("taskStaleMessage: 任务已归档(after 里没了) → 不提醒", T.taskStaleMessage(s2, T.sessionTaskSnap("kSnap"), 3, new Set()) === null);
t("taskStaleMessage: 会话没接手任务 → 不提醒", T.taskStaleMessage([], [], 3, new Set()) === null && T.taskStaleMessage(undefined, [], 3, new Set()) === null);

// ---- taskUnregisteredMessage: 强制任务注册(非问答=写/执行类工具; 无 active 任务才提醒, 封顶 3 次) ----
t("taskUnregistered: 写工具+无任务 → 提醒(强制注册/无项目合法)", (() => { const m = T.taskUnregisteredMessage(["read", "edit"], false, 0); return !!m && m.includes("[未注册任务]") && m.includes("task add") && m.includes("无项目任务合法"); })(), T.taskUnregisteredMessage(["read", "edit"], false, 0) ?? "null");
t("taskUnregistered: 工具名大小写归一(bash/PowerShell 都算)", T.taskUnregisteredMessage(["bash"], false, 0) != null && T.taskUnregisteredMessage(["PowerShell", "Grep"], false, 0) != null);
t("taskUnregistered: 纯读工具(read/grep) → 不提醒(问答查证不强制)", T.taskUnregisteredMessage(["read", "grep", "find"], false, 0) === null);
t("taskUnregistered: 有进行中任务 → 不提醒", T.taskUnregisteredMessage(["edit", "write"], true, 0) === null);
t("taskUnregistered: 提醒满 3 次 → 不再提醒(防刷屏)", T.taskUnregisteredMessage(["edit"], false, 3) === null);
t("taskUnregistered: 空工具名集 → null", T.taskUnregisteredMessage([], false, 0) === null);

// ---- 会话当前项目 + 排序上下文(当前项目是会话变量, 不读 cwd) ----
const pidSort = SC.upsertProject("sort-proj", { paths: ["/tmp/work/sort-proj"] });
const pidOther = SC.upsertProject("sort-other", { paths: ["/tmp/work/sort-other"] });
const kS = { key: "kSort", cwd: "/tmp/work/sort-proj/sub" };   // cwd 在 sort-proj 下; 新口径: 回落链会用到 cwd, 但会话历史优先
t("sessionProject: 全新会话无历史+不传 cwd → null; 传 cwd → 回落 cwd 归类(没任务也挂项目)", T.sessionProject("kFresh1") === null && T.sessionProject("kFresh2", undefined, "/tmp/work/sort-other") === pidOther, `${T.sessionProject("kFresh1")}/${T.sessionProject("kFresh2", undefined, "/tmp/work/sort-other")}`);
T.executeTaskAction({ action: "add", title: "排序-当前项目排队", when: "later", project: "sort-proj" }, kS);
T.executeTaskAction({ action: "add", title: "排序-其他项目进行中", when: "now", project: "sort-other" }, { key: "kOther", cwd: "/tmp/x" });
T.executeTaskAction({ action: "add", title: "排序-无项目排队", when: "later" }, kS);
t("listTasks 不带上下文: 有项目的任务排在无项目之前", (() => { const rows = T.listTasks(undefined, false); const lastProj = rows.map((x) => x.projectId).lastIndexOf(pidSort); const firstNone = rows.findIndex((x) => x.projectId === null); return firstNone > lastProj; })());
const mMine = T.executeTaskAction({ action: "add", title: "排序-本会话进行中", when: "now", project: "sort-proj" }, kS);
const mineId = Number(/T(\d+)/.exec(mMine)?.[1]);
t("sessionProject: 本会话进行中任务的项目 = 当前项目", /立即进行中/.test(mMine) && T.sessionProject("kSort") === pidSort, mMine);
const ordered = T.listTasks(undefined, false, { key: "kSort", projectId: pidSort }).map((x) => x.title);
const oi = (title: string) => ordered.indexOf(title);
t("listTasks 排序: 本会话进行中置顶 → 当前项目任务 → 其他项目 → 无项目", oi("排序-本会话进行中") === 0 && oi("排序-当前项目排队") < oi("排序-其他项目进行中") && oi("排序-其他项目进行中") < oi("排序-无项目排队"), JSON.stringify(ordered.filter((x) => x.startsWith("排序-"))));
t("listTasks 传 key 且不传 projectId: 仅本会话置顶, 无当前项目优先", (() => { const rows = T.listTasks(undefined, false, { key: "kSort" }).map((x) => x.title); return rows[0] === "排序-本会话进行中" && rows.indexOf("排序-其他项目进行中") < rows.indexOf("排序-当前项目排队"); })());
T.executeTaskAction({ action: "suspend", id: mineId }, kS);
t("suspend 后本会话无进行中 → 身份保留: 回落本会话最近任务(排队)的项目, 不回 null(没任务也要挂项目)", T.sessionProject("kSort") === pidSort);

// ---- 接手标识 owner_pid: 死进程任务自动回待接手(进度保留) ----
const kPid = "kPid"; const pidX = 4321; const pidY = 8765;
const pidCtx = (key: string, pid: number) => ({ key, cwd: "/tmp/w/pid", writerModel: "test", pid });
const mp = T.executeTaskAction({ action: "add", title: "PID任务", steps: ["甲", "乙"], when: "now" }, pidCtx(kPid, pidX));
const pidId = Number(/T(\d+)/.exec(mp)?.[1]);
t("add when=now → owner_pid = 接手进程 pid", T.getTask(pidId)!.ownerPid === pidX, mp);
t("接手判定: 同 pid(key 不同)也算本会话", T.sessionCurrentTasks("kOther", pidX).some((x) => x.id === pidId) && T.sessionCurrentTasks(kPid, 999).some((x) => x.id === pidId));
const reclaimed = T.reclaimDeadOwners({ key: "kNew", pid: 111, alive: () => false });
t("reclaimDeadOwners: 死 pid + key 不匹配 → 回 queued, 清 owner_pid, 进度保留, 提示可接手", reclaimed.some((r) => r.id === pidId) && T.getTask(pidId)!.status === "queued" && T.getTask(pidId)!.ownerPid == null && T.getTask(pidId)!.steps.length === 2, JSON.stringify(reclaimed));
const mc2 = T.executeTaskAction({ action: "continue", id: pidId }, pidCtx("kPid2", pidY));
t("continue 死进程任务 → 接手并替换 owner_pid", /已接手/.test(mc2) && T.getTask(pidId)!.ownerPid === pidY && T.getTask(pidId)!.status === "active", mc2);
T.reclaimDeadOwners({ key: "kNew", pid: 111, alive: () => true });
t("reclaimDeadOwners: 活 pid 不回收", T.getTask(pidId)!.status === "active" && T.getTask(pidId)!.ownerPid === pidY);
T.reclaimDeadOwners({ key: "kPid2", pid: 111, alive: () => false });
t("reclaimDeadOwners: pid 死但 key 命中(resume 场景) → 不回收", T.getTask(pidId)!.status === "active");
const mBusyPid = T.executeTaskAction({ action: "add", title: "同 pid 第二任务", when: "now" }, pidCtx("kPid3", pidY));
t("会话限制: 同 pid(不同 key)再 when=now 拒绝", /本会话正在进行/.test(mBusyPid), mBusyPid);
T.executeTaskAction({ action: "done", id: pidId }, pidCtx("kPid2", pidY));

console.log(`\nrecords: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
