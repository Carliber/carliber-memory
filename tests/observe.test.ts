/**
 * tests/observe.test.ts — SessionState/规则段四个 builtin/argsRegex/纠正与风险信号/硬闸
 * 每个 builtin 用独立 scope, 避免多内置规则互相干扰。
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cm-observe-"));
process.env.CARLIBER_STATE_DIR = dir;
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";

const O = await import("../extension/core/observe.ts");
const L = await import("../extension/core/lessons.ts");
const T = await import("../extension/core/tasks.ts");
const C = await import("../extension/core/compile.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}
const addBuiltin = (scope: string, title: string, name: string) => {
  const r = L.insertLesson({ title, advice: "遵守内置规则, 必须先检查", severity: "medium", scope, trigger: { type: "builtin", name } });
  if (!r.ok) throw new Error(`insert builtin failed: ${r.reason}`);
  return r.id;
};
const st = (scope: string) => O.newSessionState("kO", "/tmp/obs", scope);
const fileA = join(dir, "a.ts");
const fileB = join(dir, "b.ts");
writeFileSync(fileA, "x"); writeFileSync(fileB, "x");
const fileNew = join(dir, "new-never-existed.ts");

// ---- edit-before-read ----
{
  const scope = "p:ebr";
  addBuiltin(scope, "未读先改内置教训", "edit-before-read");
  const s = st(scope);
  const r1 = O.observeToolStart(s, "edit", { path: fileA });
  t("builtin edit-before-read: 未读改已有文件命中", r1.hits.length === 1);
  const s2 = st(scope);
  O.observeToolStart(s2, "read", { path: fileA });
  const r2 = O.observeToolStart(s2, "edit", { path: fileA });
  t("builtin edit-before-read: read 后 edit 不命中", r2.hits.length === 0);
  const s3 = st(scope);
  const r3 = O.observeToolStart(s3, "write", { path: fileNew });
  t("builtin edit-before-read: write 新建文件不命中", r3.hits.length === 0);
  const r4 = O.observeToolStart(s3, "write", { path: fileB });
  t("builtin edit-before-read: write 已存在未读命中", r4.hits.length === 1);
  const r5 = O.observeToolStart(s3, "edit", { path: fileB });
  t("builtin edit-before-read: 自己刚写的文件视同已读", r5.hits.length === 0);
}

// ---- consecutive-edit ----
{
  const scope = "p:ce";
  addBuiltin(scope, "连续编辑内置教训", "consecutive-edit");
  const s = st(scope);
  O.observeToolStart(s, "read", { path: fileA });
  const e1 = O.observeToolStart(s, "edit", { path: fileA });
  const e2 = O.observeToolStart(s, "edit", { path: fileA });
  const e3 = O.observeToolStart(s, "edit", { path: fileA });
  t("builtin consecutive-edit: 同文件第 3 次才命中", e1.hits.length === 0 && e2.hits.length === 0 && e3.hits.length === 1);
  const s2 = st(scope);
  O.observeToolStart(s2, "edit", { path: fileA });
  O.observeToolStart(s2, "edit", { path: fileA });
  const other = O.observeToolStart(s2, "edit", { path: fileB });
  const other2 = O.observeToolStart(s2, "edit", { path: fileB });
  t("builtin consecutive-edit: 按文件计数, 跨文件不累计", other.hits.length === 0 && other2.hits.length === 0);
}

// ---- analysis-then-edit ----
{
  const scope = "p:ate";
  addBuiltin(scope, "分析类任务先改内置教训", "analysis-then-edit");
  const s = st(scope);
  O.observeUserMessage(s, "为什么这个会失败");
  const r = O.observeToolStart(s, "edit", { path: fileA });
  t("builtin analysis-then-edit: 提问句后改文件命中", r.hits.length === 1);
  const s2 = st(scope);
  O.observeUserMessage(s2, "帮我修复这个 bug");
  const r2 = O.observeToolStart(s2, "edit", { path: fileA });
  t("builtin analysis-then-edit: 行动指令句不命中", r2.hits.length === 0);
  const s3 = st(scope);
  O.observeUserMessage(s3, "分析一下为什么会这样, 然后帮我改好");
  const r3 = O.observeToolStart(s3, "edit", { path: fileA });
  t("builtin analysis-then-edit: 祈使分句混合按指令任务不命中", r3.hits.length === 0);
}

// ---- no-task-ledger ----
{
  const scope = "p:ntl";
  addBuiltin(scope, "台账未登记内置教训", "no-task-ledger");
  const s = st(scope);
  O.observeToolStart(s, "bash", { command: "echo 1" });
  O.observeToolStart(s, "bash", { command: "echo 2" });
  const r2 = O.observeToolStart(s, "bash", { command: "echo 3" });
  t("builtin no-task-ledger: 3 次动作且无任务命中", r2.hits.length === 1);
  // 已接手任务 -> 不再命中
  T.executeTaskAction({ action: "add", title: "本会话接手占位任务", when: "now" }, { key: "kO", cwd: "/tmp/obs" });
  const s2 = st(scope);
  O.observeToolStart(s2, "bash", { command: "echo 1" });
  O.observeToolStart(s2, "bash", { command: "echo 2" });
  const r3 = O.observeToolStart(s2, "bash", { command: "echo 3" });
  t("builtin no-task-ledger: 已接手任务不再命中", r3.hits.length === 0);
  const s3 = st(scope);
  O.observeToolStart(s3, "task", { action: "list" });
  O.observeToolStart(s3, "bash", { command: "echo 1" });
  O.observeToolStart(s3, "bash", { command: "echo 2" });
  const r4 = O.observeToolStart(s3, "bash", { command: "echo 3" });
  t("builtin no-task-ledger: 本会话调过 task 后静默", r4.hits.length === 0);
}

// ---- argsRegex: 原始字符串值递归匹配, 不 stringify ----
{
  const scope = "p:rx";
  const r = L.insertLesson({ title: "条件参数匹配探针", advice: "遵守, 必须先检查", severity: "low", scope, trigger: { type: "argsRegex", tools: ["bash"], pattern: "zzstran" } });
  const s = st(scope);
  const hit = O.observeToolStart(s, "bash", { nested: { cmd: "前缀 zzstran 后缀" }, arr: ["x"] });
  t("argsRegex: 嵌套字符串原始值命中", hit.hits.some((h) => h.id === r.id));
  const s2 = st(scope);
  const miss = O.observeToolStart(s2, "bash", { nested: { zzstran: 1 } });
  t("argsRegex: 仅键名(非字符串值)不命中", !miss.hits.some((h) => h.id === r.id));
  const s3 = st(scope);
  const otherTool = O.observeToolStart(s3, "edit", { path: "/tmp/zzstran" });
  t("argsRegex: 工具不在 tools 白名单不命中", !otherTool.hits.some((h) => h.id === r.id));
}

// ---- 纠正 / 退出码 / 风险信号 ----
{
  const scope = "p:sig";
  const s = st(scope);
  t("纠正信号: 命中词表", O.observeUserMessage(s, "为什么还是不行, 我不是说过吗").correction && s.correctionThisRun);
  t("纠正信号: 普通指令 false", !O.observeUserMessage(s, "继续实现下一个模块").correction);
  t("纠正信号: 又reload了 非纠正", !O.observeUserMessage(s, "又reload了").correction);
  t("纠正信号: 又错了 仍纠正", O.observeUserMessage(s, "又错了").correction);
  O.observeToolEnd(s, "bash", 2);
  t("退出码: 非零 bash 补记 bash! exit=N", s.turnActions.some((a) => a === "bash! exit=2"));
  O.observeToolEnd(s, "bash", 0);
  t("退出码: 0 不记", s.turnActions.filter((a) => a.startsWith("bash! exit=")).length === 1);
  t("风险信号: 不可逆命令", O.riskSignalOf(["bash: rm -rf /tmp/x"]) === "irreversible");
  t("风险信号: 连续失败 ≥2", O.riskSignalOf(["bash! exit=1", "bash! exit=2"]) === "failures");
  t("风险信号: 同命令重试 ≥3", O.riskSignalOf(["bash: pytest -q", "bash: pytest -q", "bash: pytest -q"]) === "failures");
  t("风险信号: 正常动作 null", O.riskSignalOf(["read /tmp/a", "bash: ls"]) === null);
}

// ---- 硬闸: critical + hit + 二次命中 ----
{
  const scope = "p:gate";
  const r = L.insertLesson({ title: "硬闸探针删除表", advice: "先确认再删", severity: "high", keywords: ["drop table"], scope });
  const s = st(scope);
  O.observeToolStart(s, "bash", { command: "drop table users" });
  t("硬闸前置: 首次命中只候选不拦", O.hardGateCheck(s, "bash", { command: "drop table users" }) === null);
  O.observeToolStart(s, "bash", { command: "drop table users" });
  const g = O.hardGateCheck(s, "bash", { command: "drop table orders" });
  t("硬闸前置: 二次真实命中升 critical 后拦截", !!g && g.id === r.id);
  t("硬闸前置: 非 critical/非命中不拦", O.hardGateCheck(s, "bash", { command: "ls" }) === null);
  const reason = g ? C.hardGateReason(g) : "";
  t("硬闸文案无内部 id", !!reason && !reason.includes("l:"));
}

// ---- 状态序列化/恢复 ----
{
  const scope = "p:ser";
  const s = st(scope);
  O.observeUserMessage(s, "用户消息测试");
  O.observeToolStart(s, "bash", { command: "echo hi" });
  const json = O.serializeState(s);
  const s2 = O.restoreState(json, { sessionKey: "kO", cwd: "/tmp/obs", scope });
  t("SessionState 可序列化/恢复", s2.lastUserMessage === "用户消息测试" && s2.turnActions.length === 1 && s2.detector.actionStreak === 1);
  const bad = O.restoreState("{坏json", { sessionKey: "x", cwd: "/tmp", scope });
  t("SessionState 坏快照 -> 全新状态", bad.sessionKey === "x" && bad.turnActions.length === 0);
}

// 会话身份=当前执行任务的项目(用户拍板流程: 需求→模型判断项目→生成任务→执行→划掉): 写文件路径不碰身份; add(now)/continue 随任务, 收口后回落下一活跃任务
{
  const s = O.newSessionState("kIdent", "C:/not-a-project", "none");
  t("身份: 进会话为空(不从 cwd 推)", s.projectId === null);
  O.observeToolStart(s, "write", { path: "E:/project/carliber-memory/extension/core/observe.ts", content: "x" });
  t("身份: 写文件路径不碰身份(身份只随任务)", s.projectId === null);
}

// ---- 跨项目写警告(foreignWriteMessage: 只警告不改身份; 每项目一次; 未注册路径不烦) ----
{
  const SC = await import("../extension/core/scope.ts");
  const dirA = join(dir, "fwA"); const dirB = join(dir, "fwB");
  const pidA = SC.upsertProject("fw-proj-a", { kind: "work", paths: [dirA.replace(/\\/g, "/")] });   // 项目路径正斜杠: 覆盖写入反斜杠的 norm
  const pidB = SC.upsertProject("fw-proj-b", { kind: "work", paths: [dirB] });
  const s = O.newSessionState("kFw", dirA, "none");
  s.projectId = pidA;
  const fA = join(dirA, "a.ts"); const fB = join(dirB, "b.ts");
  O.observeToolStart(s, "edit", { path: fA });
  t("跨项目写: 会话项目内路径 → 不警告", s.pendingForeignMsg === null);
  O.observeToolStart(s, "write", { path: fB });
  t("跨项目写: 别项目路径(写入反斜杠 vs 项目正斜杠) → 警告含项目名+focus 建议+当前项目名", !!s.pendingForeignMsg && s.pendingForeignMsg.includes("fw-proj-b") && s.pendingForeignMsg.includes("project focus") && s.pendingForeignMsg.includes("fw-proj-a"));
  t("跨项目写: 警告不改身份(只提示)", s.projectId === pidA);
  O.observeToolStart(s, "write", { path: join(dirB, "c.ts") });
  t("跨项目写: 同项目第二文件不再警告(每项目一次)", !!s.pendingForeignMsg && !s.pendingForeignMsg.includes("c.ts"));
  O.observeToolStart(s, "write", { path: join(dir, "unregistered", "x.ts") });
  t("跨项目写: 未注册路径不警告", !!s.pendingForeignMsg && !s.pendingForeignMsg.includes("unregistered"));
  const s2 = O.newSessionState("kFw2", dirB, "none");
  O.observeToolStart(s2, "edit", { path: fB });
  t("跨项目写: 会话无项目+路径属已注册项目 → 警告引导 focus", !!s2.pendingForeignMsg && s2.pendingForeignMsg.includes("fw-proj-b") && s2.pendingForeignMsg.includes("会话项目为 无"));
}

console.log(`\nobserve: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
