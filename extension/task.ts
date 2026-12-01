/**
 * task.ts — 任务台账(M5 自 carliber-task 平移并入; 2026-11-25 模型重构: 单一进行中 + 排队分诊 + 显式接手)
 * 三表真源 = ~/.local/state/carliber-memory/tasks.db(2026-11-21 从 ledger.db 平移对账 22/219/106/108)
 * 原扩展已删(legacy/carliber-task/, git 历史可查), 原库 ledger.db 保留未动(可回退)
 * 模型: 任务属于项目, 不随会话绑定(会话↔任务 = 接手流水, 多对多); 每项目进行中(status=active)≤1, 其余排队(queued)
 *       新任务 add 时分诊: when=now → 成为进行中并由本会话接手, 原进行中带进度回排队; when=later → 排队
 *       会话须 continue 接手才能 step; 排队任务仅在项目无进行中时可接手启动
 */
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { STATE_DIR } from "./db.ts";
import { writeDiary } from "./db.ts";

const TASKS_PATH = join(STATE_DIR, "tasks.db");
const SETTLE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "settle.mjs");

let tdb: DatabaseSync | null = null;
export function getTasksDb(): DatabaseSync {
  if (!tdb) {
    tdb = new DatabaseSync(TASKS_PATH);
    tdb.exec("PRAGMA journal_mode=WAL");
    tdb.exec("PRAGMA busy_timeout=5000");
  }
  return tdb;
}

function now(): string { return new Date().toISOString(); }

// ---------- 状态(每会话独立实例) ----------
export let sessionKey: string | null = null;
export let projectId: number | null = null;
export let projectSlug = "";
/** 本会话接手的任务 id(显式接手: add when=now / continue; 任务不再进行中时由 refreshWidget 清出) */
const curTaskIds = new Set<number>();

export interface Step { text: string; done: boolean }
function parseSteps(raw: string | null): Step[] {
  try { return JSON.parse(raw || "[]") as Step[]; } catch { return []; }
}

const fmt = (steps: Step[]): string => steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n");

export interface TaskRow {
  id: number; project_id: number; title: string; goal: string | null; steps: string | null;
  source_session: string; status: string; created_at: string; updated_at: string | null; done_at: string | null;
}

// ---------- CRUD(平移自 carliber-task/db.ts) ----------
export function ensureProject(cwd: string, slug: string): number {
  const d = getTasksDb();
  const hit = d.prepare("SELECT id FROM projects WHERE slug = ?").get(slug) as { id: number } | undefined;
  if (hit) {
    d.prepare("UPDATE projects SET last_active_at = ? WHERE id = ?").run(now(), hit.id);
    return hit.id;
  }
  const r = d.prepare("INSERT INTO projects(slug, name, cwd, created_at, last_active_at) VALUES (?,?,?,?,?)").run(slug, slug, cwd, now(), now());
  return Number(r.lastInsertRowid);
}

export function openSession(key: string): void {
  getTasksDb().prepare("INSERT OR IGNORE INTO sessions(session_key, project_id, started_at) VALUES (?,?,?)").run(key, projectId, now());
}

export function settleStaleSessions(excludeKey: string): string[] {
  const d = getTasksDb();
  const stale = d.prepare("SELECT session_key FROM sessions WHERE ended_at IS NULL AND session_key != ?").all(excludeKey) as { session_key: string }[];
  const settled: string[] = [];
  for (const row of stale) {
    d.prepare("UPDATE sessions SET ended_at = ?, summary = ? WHERE session_key = ?").run(now(), "(异常结束)", row.session_key);
    settled.push(row.session_key);
  }
  return settled;
}

/** 本会话接手过且仍进行中的任务(同一会话重开时恢复自己接手过的, 不是新会话继承) */
export function sessionCurrentTasks(key: string): number[] {
  return (getTasksDb()
    .prepare(`SELECT DISTINCT t.id FROM tasks t JOIN task_sessions ts ON ts.task_id = t.id
      WHERE ts.session_key = ? AND t.status = 'active' ORDER BY t.id`)
    .all(key) as unknown as { id: number }[]).map((r) => r.id);
}

const RANK = "CASE status WHEN 'active' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END";

/** 未归档任务(进行中在前, 排队按创建序); all=再加归档的(done/cancelled, 新的在前) */
export function listTasks(pid: number, all = false): TaskRow[] {
  const sql = all
    ? `SELECT * FROM tasks WHERE project_id = ? ORDER BY ${RANK}, CASE WHEN status IN ('active','queued') THEN id ELSE -id END`
    : `SELECT * FROM tasks WHERE project_id = ? AND status IN ('active','queued') ORDER BY ${RANK}, id`;
  return getTasksDb().prepare(sql).all(pid) as unknown as TaskRow[];
}

export function getTask(id: number): TaskRow | undefined {
  return getTasksDb().prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as TaskRow | undefined;
}

export function addTask(pid: number, title: string, goal: string | null, key: string, steps: string[], status: "active" | "queued"): number {
  const r = getTasksDb()
    .prepare("INSERT INTO tasks(project_id, title, goal, steps, source_session, status, created_at) VALUES (?,?,?,?,?,?,?)")
    .run(pid, title, goal, JSON.stringify(steps.map((text) => ({ text, done: false }))), key, status, now());
  return Number(r.lastInsertRowid);
}

export function touchTask(id: number): void {
  getTasksDb().prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now(), id);
}

export function joinTask(id: number, key: string): void {
  getTasksDb().prepare("INSERT OR IGNORE INTO task_sessions(task_id, session_key, joined_at) VALUES (?,?,?)").run(id, key, now());
}

/** 项目当前进行中任务(≤1; 遗留多条时取最新, 开账时已归位) */
function currentTask(pid: number): TaskRow | undefined {
  return getTasksDb().prepare("SELECT * FROM tasks WHERE project_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(pid) as unknown as TaskRow | undefined;
}

/** 归位: 每项目进行中 ≤1 — 旧模型/旧代码会话遗留的多条 active, 最近更新的留进行中, 其余转排队(不动 updated_at); 返回归位条数(pid 省略=全库; 测试只传临时项目) */
export function normalizeProjects(pid?: number): number {
  const rows = (pid == null
    ? getTasksDb().prepare("SELECT id, project_id FROM tasks WHERE status = 'active' ORDER BY project_id, updated_at DESC, id DESC").all()
    : getTasksDb().prepare("SELECT id, project_id FROM tasks WHERE status = 'active' AND project_id = ? ORDER BY updated_at DESC, id DESC").all(pid)) as unknown as { id: number; project_id: number }[];
  let seen: number | null = null;
  let n = 0;
  for (const r of rows) {
    if (r.project_id === seen) {
      getTasksDb().prepare("UPDATE tasks SET status = 'queued' WHERE id = ?").run(r.id);
      n++;
    } else seen = r.project_id;
  }
  return n;
}

// ---------- 会话生命周期 ----------
/** 设项目/会话状态 + 恢复本会话接手过的进行中任务(测试直调; 不碰 sessions 表, 免得结账真实会话) */
export function openLedger(cwd: string, key: string): void {
  sessionKey = key;
  projectSlug = basename(cwd);
  projectId = ensureProject(cwd, projectSlug);
  curTaskIds.clear();
  for (const id of sessionCurrentTasks(key)) curTaskIds.add(id);
}

export function initTaskLedger(cwd: string, getSessionFile: () => string | null): { settled: number; resumed: number; normalized: number } | null {
  const file = getSessionFile();
  if (!file) return null; // ephemeral(pi -p --no-session)不记账
  const key = basename(file).replace(/\.jsonl$/, "");
  openLedger(cwd, key);
  openSession(key);
  const settled = settleStaleSessions(key);
  const normalized = normalizeProjects();
  return { settled: settled.length, resumed: curTaskIds.size, normalized };
}

export function shutdownSettle(getSessionFile: () => string | null): void {
  if (!sessionKey) return;
  const file = getSessionFile();
  if (!file) return;
  const child = spawn(process.execPath, [SETTLE_SCRIPT, sessionKey, file], { detached: true, stdio: "ignore" });
  child.unref();
}

// ---------- 注入段与 widget ----------
const HOWTO = "要做先 task continue <id> 接手(未接手只能看不能划步); 新工作先分诊: task add(when=now 立刻做·原进行中带进度回排队 | when=later 排队)";
/** 排队超过此天数未动的, 系统提示段只计数不列标题(长期积压每会话刷存在感, 也曾诱发 advisor 漂移误判) */
const QUEUED_STALE_DAYS = 7;

/** 系统提示段: 项目级信息 — 未接手只见进行中一行摘要, 接手后才给自己的清单 */
export function taskLedgerSection(): string | undefined {
  if (projectId == null) return undefined;
  const rows = listTasks(projectId);
  if (!rows.length) {
    return `<task-ledger>\n当前项目无任务。非琐碎任务(≥3步或改2+文件)动手前先分诊: task add(when=now 立刻做 | when=later 排队), 步骤一次性拆到原子(≤9 步,超出拆多任务), 接手后逐步 task step 划掉, 全划完自动归档。`;
  }
  const cur = rows.find((t) => t.status === "active");
  const queued = rows.filter((t) => t.status === "queued");
  const lines: string[] = [];
  if (cur) {
    const steps = parseSteps(cur.steps);
    const mine = curTaskIds.has(cur.id);
    lines.push(`▣ 进行中 T${cur.id} ${cur.title}${mine ? " ←本会话在做" : ` [${steps.filter((s) => s.done).length}/${steps.length}] 本会话未接手`}`);
    if (mine && steps.length) lines.push(fmt(steps));
  } else {
    lines.push("▣ 进行中: 无");
  }
  if (queued.length) {
    const fresh = queued.filter((t) => Date.now() - Date.parse(t.created_at) < QUEUED_STALE_DAYS * 86400_000);
    const parts = fresh.map((t) => `T${t.id} ${t.title.slice(0, 40)}`);
    if (parts.length < queued.length) parts.push(`另 ${queued.length - parts.length} 条排队超过 ${QUEUED_STALE_DAYS} 天未动(/tasks 可查)`);
    lines.push(`▦ 排队 ${queued.length}(按创建序): ${parts.join(" · ")}`);
  }
  return `<task-ledger 项目任务 — 进行中最多 1 个; 任务归项目, 不随会话绑定>\n${lines.join("\n")}\n${HOWTO}`;
}

export function refreshWidget(setWidget: (name: string, lines: string[] | undefined) => void): void {
  const rows = projectId != null ? listTasks(projectId) : [];
  const cur = rows.find((t) => t.status === "active");
  const lines: string[] = [];
  for (const id of [...curTaskIds].sort((a, b) => a - b)) {
    const t = getTask(id);
    if (!t || t.status !== "active") { curTaskIds.delete(id); continue; } // 已归档/被顶替回排队
    const sl = fmt(parseSteps(t.steps));
    lines.push(`▣ T${t.id} ${t.title}`, ...(sl ? sl.split("\n") : []));
  }
  if (!lines.length) lines.push(cur ? `▣ 进行中 T${cur.id} ${cur.title} · 本会话未接手` : `▣ ${projectSlug} · 无进行中任务`);
  lines.push(`◇ 项目 进行中 ${cur ? 1 : 0} · 排队 ${rows.filter((t) => t.status === "queued").length}`);
  setWidget("carliber-task", lines);
}

export function onTree(notify: (msg: string, level?: string) => void): void {
  const affected = [...curTaskIds].map(getTask).filter((t): t is TaskRow =>
    !!t && t.status === "active" && parseSteps(t.steps).some((s) => s.done));
  if (affected.length) {
    notify(`carliber-memory: 会话已分支, 台账不回滚 — ${affected.length} 个在办任务有已划步骤(${affected.map((t) => `T${t.id}`).join(", ")}), 分支上若不成立请用 task update/step 对账`, "warn");
  }
}

/** 本会话是否接手着任务(提醒器用: 接手过 = 本会话的工作已在台账) */
export function sessionHasTask(): boolean { return curTaskIds.size > 0; }

/** advisor 任务口径(2026-11-30): 只给本会话接手的进行中任务; 排队/他人任务不属于本轮范围, 不据此判漂移 */
export function sessionTaskContext(): { lines: string[]; queued: number } {
  const rows = projectId != null ? listTasks(projectId) : [];
  const lines = [...curTaskIds].sort((a, b) => a - b).map((id) => getTask(id))
    .filter((t): t is TaskRow => !!t && t.status === "active").map((t) => `T${t.id} ${t.title}`);
  return { lines, queued: rows.filter((t) => t.status === "queued").length };
}

// ---------- task 工具动作(归档时回调 onArchived → 沉淀拨号+diary 由 index.ts 接管) ----------
type TaskParams = { action: string; title?: string; goal?: string; steps?: string[]; id?: number; stepDone?: number; when?: string };

const noTask = (id?: number) => `Error: T${id} 不存在或不属于当前项目`;

/** 取当前项目的任务; 不存在/不属于本项目 → undefined */
function findTask(id: number | undefined, pid: number): TaskRow | undefined {
  const t = id != null ? getTask(id) : undefined;
  return t && t.project_id === pid ? t : undefined;
}

function archive(t: TaskRow, onArchived?: (t: TaskRow) => void): void {
  getTasksDb().prepare("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?").run(now(), t.id);
  curTaskIds.delete(t.id);
  writeDiary(`T${t.id}`, projectSlug, t.title, null, "done"); // 流水先行, outcome 由沉淀拨号补
  onArchived?.(t);
}

function actAdd(p: TaskParams, pid: number, key: string): string {
  if (!p.title) return "Error: title required";
  if (p.when !== "now" && p.when !== "later") return "Error: when 必填: now(立刻做: 成为进行中, 原进行中带进度回排队) | later(排队) — 出现新任务先分诊";
  const steps = p.steps ?? [];
  if (steps.length > 9) return `Error: 步骤 ${steps.length} 个超过上限 9。拆分为多个任务,每个步骤拆到原子且 ≤9 步`;
  const immediate = p.when === "now";
  const d = getTasksDb();
  d.exec("BEGIN IMMEDIATE"); // 顶替+新建+接手同一事务: 多会话同时 add 也不破坏"每项目进行中 ≤1"
  let prev: TaskRow | undefined;
  let id = 0;
  try {
    prev = immediate ? currentTask(pid) : undefined;
    if (prev) d.prepare("UPDATE tasks SET status = 'queued' WHERE id = ?").run(prev.id);
    id = addTask(pid, p.title, p.goal ?? null, key, steps, immediate ? "active" : "queued");
    if (immediate) joinTask(id, key);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  if (immediate) curTaskIds.add(id);
  return `已创建 T${id}: ${p.title} (${steps.length} 步) — ${immediate ? `进行中, 本会话已接手${prev ? `; T${prev.id} 带进度回排队` : ""}` : "排队"}`;
}

function actContinue(p: TaskParams, pid: number, key: string): string {
  const t = findTask(p.id, pid);
  if (!t || (t.status !== "active" && t.status !== "queued")) return `Error: T${p.id} 不存在或已归档`;
  const cur = currentTask(pid);
  if (t.status === "queued" && cur) return `Error: T${t.id} 排队中, 项目已有进行中 T${cur.id}; 先完成或作废它再接手`;
  if (t.status === "queued") getTasksDb().prepare("UPDATE tasks SET status = 'active', updated_at = ? WHERE id = ?").run(now(), t.id);
  else touchTask(t.id);
  joinTask(t.id, key);
  curTaskIds.add(t.id);
  return `本会话已接手 T${t.id}: ${t.title} (${t.status === "queued" ? "由排队启动为进行中" : "进行中"})`;
}

function actStep(p: TaskParams, pid: number, onArchived?: (t: TaskRow) => void): string {
  const t = findTask(p.id, pid);
  if (!t || (t.status !== "active" && t.status !== "queued")) return `Error: T${p.id} 不存在或已归档`;
  if (t.status === "queued") return `Error: T${t.id} 排队中, 不能划步; 先 task continue ${t.id} 接手启动`;
  if (!curTaskIds.has(t.id)) return `Error: T${t.id} 本会话未接手; 先 task continue ${t.id}`;
  const steps = parseSteps(t.steps);
  if (p.stepDone == null || !steps[p.stepDone - 1]) return `Error: stepDone required (1-${steps.length})`;
  if (steps[p.stepDone - 1].done) return `第 ${p.stepDone} 步已划掉`;
  steps[p.stepDone - 1].done = true;
  getTasksDb().prepare("UPDATE tasks SET steps = ? WHERE id = ?").run(JSON.stringify(steps), t.id);
  touchTask(t.id);
  if (steps.some((s) => !s.done)) return `T${t.id} 清单:\n${fmt(steps)}`;
  archive(t, onArchived);
  return `T${t.id} 步骤全部划完,任务自动关闭归档`;
}

function actUpdate(p: TaskParams, pid: number): string {
  const t = findTask(p.id, pid);
  if (!t) return noTask(p.id);
  getTasksDb().prepare("UPDATE tasks SET title = ?, goal = ? WHERE id = ?").run(p.title ?? t.title, p.goal ?? t.goal, t.id);
  touchTask(t.id);
  return `T${t.id} 已更新`;
}

function actDone(p: TaskParams, pid: number, onArchived?: (t: TaskRow) => void): string {
  const t = findTask(p.id, pid);
  if (!t) return noTask(p.id);
  if (t.status === "queued") return `Error: T${t.id} 排队中, 不能归档; 放弃用 task cancel ${t.id}`;
  if (t.status !== "active") return `Error: T${t.id} 已归档(${t.status})`;
  const pending = parseSteps(t.steps).filter((s) => !s.done);
  if (pending.length) return `Error: T${t.id} 还有 ${pending.length} 步未划掉:\n${fmt(pending)}`;
  archive(t, onArchived);
  return `T${t.id}「${t.title}」已完成归档`;
}

function actCancel(p: TaskParams, pid: number): string {
  const t = findTask(p.id, pid);
  if (!t) return noTask(p.id);
  if (t.status === "done" || t.status === "cancelled") return `Error: T${t.id} 已归档(${t.status})`;
  getTasksDb().prepare("UPDATE tasks SET status = 'cancelled', done_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), t.id);
  curTaskIds.delete(t.id);
  return `T${t.id}「${t.title}」已作废(留档)`;
}

function actList(pid: number): string {
  const rows = listTasks(pid);
  if (!rows.length) return "无进行中/排队任务";
  return rows
    .map((t) => {
      const mine = curTaskIds.has(t.id);
      const steps = parseSteps(t.steps);
      return `${t.status === "active" ? "▣ 进行中" : "▦ 排队"} T${t.id} ${t.title}${mine ? " ←本会话在做" : ""}${t.status === "active" && mine && steps.length ? "\n" + fmt(steps) : ""}`;
    })
    .join("\n");
}

export function executeTaskAction(params: TaskParams, refresh: () => void, onArchived?: (t: TaskRow) => void): string {
  if (projectId == null || sessionKey == null) return "Error: 台账未初始化(ephemeral 会话)";
  const pid = projectId, key = sessionKey;
  let text: string;
  switch (params.action) {
    case "add": text = actAdd(params, pid, key); break;
    case "continue": text = actContinue(params, pid, key); break;
    case "step": text = actStep(params, pid, onArchived); break;
    case "update": text = actUpdate(params, pid); break;
    case "done": text = actDone(params, pid, onArchived); break;
    case "cancel": text = actCancel(params, pid); break;
    default: text = actList(pid);
  }
  refresh();
  return text;
}

// ---------- 命令输出 ----------
const MARK = { active: "▣", queued: "▦", done: "✔", cancelled: "✖" } as const;

export function fmtTasks(all: boolean): string {
  if (projectId == null) return "台账未初始化";
  const rows = listTasks(projectId, all);
  if (!rows.length) return all ? "无任务" : "无进行中/排队任务";
  return rows
    .map((t) => {
      const steps = parseSteps(t.steps);
      const head = `${MARK[t.status as keyof typeof MARK] ?? "·"} T${t.id} ${t.title}${t.goal ? `\n    目标: ${t.goal}` : ""}`;
      return head + (steps.length ? "\n" + fmt(steps) : "");
    })
    .join("\n");
}

export function fmtSessions(): string {
  if (projectId == null) return "台账未初始化";
  const rows = getTasksDb()
    .prepare("SELECT session_key, summary, started_at, ended_at FROM sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT 20")
    .all(projectId) as { session_key: string; summary: string | null; started_at: string; ended_at: string | null }[];
  return rows.length
    ? rows.map((r) => `[${r.started_at.slice(5, 16)}→${r.ended_at?.slice(11, 16) ?? "…"}] ${r.summary ?? "(未结账)"}`).join("\n")
    : "无会话记录";
}

export function fmtProjects(): string {
  const rows = getTasksDb()
    .prepare("SELECT slug, name, cwd, last_active_at FROM projects ORDER BY last_active_at DESC")
    .all() as { slug: string; name: string | null; cwd: string; last_active_at: string | null }[];
  return rows.map((r) => `${r.slug} — ${r.cwd} (${r.last_active_at?.slice(0, 16) ?? "?"})`).join("\n") || "无项目";
}
