/**
 * task.ts — M5: task 台账并入 carliber-memory(原 carliber-task 扩展平移)
 * 三表真源 = ~/.local/state/carliber-memory/tasks.db(2026-11-21 从 ledger.db 平移对账 22/219/106/108)
 * 原扩展留档 legacy/carliber-task/, 原库 ledger.db 保留未动(可回退)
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
const curTaskIds = new Set<number>();

export interface Step { text: string; done: boolean }
function parseSteps(raw: string | null): Step[] {
  try { return JSON.parse(raw || "[]") as Step[]; } catch { return []; }
}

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

export function openSession(key: string, pid: number): void {
  getTasksDb().prepare("INSERT OR IGNORE INTO sessions(session_key, project_id, started_at) VALUES (?,?,?)").run(key, pid, now());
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

export function sessionCurrentTasks(key: string): number[] {
  return (getTasksDb()
    .prepare(`SELECT DISTINCT t.id FROM tasks t JOIN task_sessions ts ON ts.task_id = t.id
      WHERE ts.session_key = ? AND t.status = 'active' ORDER BY t.id`)
    .all(key) as unknown as { id: number }[]).map((r) => r.id);
}

export function listTasks(pid: number, all = false): TaskRow[] {
  const sql = all
    ? "SELECT * FROM tasks WHERE project_id = ? ORDER BY (status='done'), id DESC"
    : "SELECT * FROM tasks WHERE project_id = ? AND status = 'active' ORDER BY updated_at DESC, id DESC";
  return getTasksDb().prepare(sql).all(pid) as unknown as TaskRow[];
}

export function getTask(id: number): TaskRow | undefined {
  return getTasksDb().prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as TaskRow | undefined;
}

export function addTask(pid: number, title: string, goal: string | null, key: string, steps: string[]): number {
  const d = getTasksDb();
  const r = d
    .prepare("INSERT INTO tasks(project_id, title, goal, steps, source_session, status, created_at) VALUES (?,?,?,?,?,'active',?)")
    .run(pid, title, goal, JSON.stringify(steps.map((text) => ({ text, done: false }))), key, now());
  const id = Number(r.lastInsertRowid);
  d.prepare("INSERT OR IGNORE INTO task_sessions(task_id, session_key, joined_at) VALUES (?,?,?)").run(id, key, now());
  return id;
}

export function touchTask(id: number): void {
  getTasksDb().prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now(), id);
}

export function joinTask(id: number, key: string): void {
  getTasksDb().prepare("INSERT OR IGNORE INTO task_sessions(task_id, session_key, joined_at) VALUES (?,?,?)").run(id, key, now());
}

// ---------- 会话生命周期 ----------
export function initTaskLedger(cwd: string, getSessionFile: () => string | null): { settled: number; resumed: number } | null {
  const file = getSessionFile();
  if (!file) return null; // ephemeral(pi -p --no-session)不记账
  sessionKey = basename(file).replace(/\.jsonl$/, "");
  projectSlug = basename(cwd);
  projectId = ensureProject(cwd, projectSlug);
  openSession(sessionKey, projectId);
  const settled = settleStaleSessions(sessionKey);
  for (const id of sessionCurrentTasks(sessionKey)) curTaskIds.add(id);
  return { settled: settled.length, resumed: curTaskIds.size };
}

export function shutdownSettle(getSessionFile: () => string | null): void {
  if (!sessionKey) return;
  const file = getSessionFile();
  if (!file) return;
  const child = spawn(process.execPath, [SETTLE_SCRIPT, sessionKey, file], { detached: true, stdio: "ignore" });
  child.unref();
}

// ---------- 注入段与 widget(平移自 carliber-task/index.ts) ----------
export function taskLedgerSection(): string | undefined {
  if (projectId == null) return undefined;
  const rows = listTasks(projectId);
  if (!rows.length) {
    return `<task-ledger>\n当前项目无活跃任务。非琐碎任务(≥3步或改2+文件)动手前用 task add 建任务: 一次性拆步骤(每步原子, ≤9 步,超出拆多任务), 逐步 task step 划掉, 全划完自动归档。`;
  }
  const fmt = rows
    .map((t) => {
      const cur = curTaskIds.has(t.id) ? " ←本会话当前" : "";
      const steps = parseSteps(t.steps);
      return `▣ T${t.id} ${t.title}${cur}${steps.length ? "\n" + steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n") : ""}`;
    })
    .join("\n");
  return `<task-ledger 本项目活跃任务 — 对齐目标勿偏移; 变更用 task 工具(接手用 continue)>\n${fmt}`;
}

export function refreshWidget(setWidget: (name: string, lines: string[] | undefined) => void): void {
  const lines: string[] = [];
  for (const id of [...curTaskIds].sort((a, b) => a - b)) {
    const t = getTask(id);
    if (!t || t.status !== "active") { curTaskIds.delete(id); continue; }
    const steps = parseSteps(t.steps);
    lines.push(`▣ T${t.id} ${t.title}`, ...steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`));
  }
  const rows = projectId != null ? listTasks(projectId) : [];
  const mine = [...curTaskIds].map(getTask).filter((t): t is TaskRow => !!t && t.status === "active");
  const doing = mine.reduce((a, b) => (a && a.updated_at && (!b.updated_at || a.updated_at >= b.updated_at) ? a : b), mine[0]);
  const next = mine.filter((t) => t.id !== doing?.id).sort((a, b) => a.id - b.id)[0];
  const stat = `◇ 会话 ${mine.length} 任务 · 项目 ${rows.length} 任务 · 下一个: ${next ? `T${next.id} ${next.title}` : "无"}`;
  setWidget("carliber-task", [...(lines.length ? lines : [`▣ ${projectSlug} · 无任务`]), stat]);
}

export function onTree(notify: (msg: string, level?: string) => void): void {
  const affected = [...curTaskIds].map(getTask).filter((t): t is TaskRow =>
    !!t && t.status === "active" && parseSteps(t.steps).some((s) => s.done));
  if (affected.length) {
    notify(`carliber-memory: 会话已分支, 台账不回滚 — ${affected.length} 个在办任务有已划步骤(${affected.map((t) => `T${t.id}`).join(", ")}), 分支上若不成立请用 task update/step 对账`, "warn");
  }
}

export function hasActiveTasks(): boolean {
  if (projectId == null) return false;
  const row = getTasksDb().prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status = 'active'").get(projectId) as { n: number };
  return row.n > 0;
}

/** task 工具执行(平移 switch; 归档时回调 onArchived → 沉淀拨号+diary 由 index.ts 接管) */
export function executeTaskAction(
  params: { action: string; title?: string; goal?: string; steps?: string[]; id?: number; stepDone?: number },
  refresh: () => void,
  onArchived?: (t: TaskRow) => void,
): string {
  if (projectId == null || sessionKey == null) return "Error: 台账未初始化(ephemeral 会话)";
  let text: string;
  switch (params.action) {
    case "add": {
      if (!params.title) { text = "Error: title required"; break; }
      const steps = params.steps ?? [];
      if (steps.length > 9) { text = `Error: 步骤 ${steps.length} 个超过上限 9。拆分为多个任务,每个步骤拆到原子且 ≤9 步`; break; }
      const id = addTask(projectId, params.title, params.goal ?? null, sessionKey, steps);
      curTaskIds.add(id);
      text = `已创建并接手 T${id}: ${params.title}${steps.length ? ` (${steps.length} 步)` : ""}`;
      break;
    }
    case "continue": {
      const t = params.id != null ? getTask(params.id) : undefined;
      if (!t || t.status !== "active") { text = `Error: T${params.id} 不存在或已完成`; break; }
      joinTask(t.id, sessionKey);
      touchTask(t.id);
      curTaskIds.add(t.id);
      text = `当前会话已接手 T${t.id}: ${t.title}`;
      break;
    }
    case "step": {
      const t = params.id != null ? getTask(params.id) : undefined;
      if (!t || t.status !== "active") { text = `Error: T${params.id} 不存在或已完成`; break; }
      const steps = parseSteps(t.steps);
      if (params.stepDone == null || !steps[params.stepDone - 1]) { text = `Error: stepDone required (1-${steps.length})`; break; }
      if (steps[params.stepDone - 1].done) { text = `第 ${params.stepDone} 步已划掉`; break; }
      steps[params.stepDone - 1].done = true;
      getTasksDb().prepare("UPDATE tasks SET steps = ? WHERE id = ?").run(JSON.stringify(steps), t.id);
      touchTask(t.id);
      const pending = steps.filter((s) => !s.done);
      if (!pending.length) {
        getTasksDb().prepare("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?").run(now(), t.id);
        curTaskIds.delete(t.id);
        writeDiary(`T${t.id}`, projectSlug, t.title, null, "done"); // 流水先行, outcome 由沉淀拨号补
        onArchived?.(t);
        text = `T${t.id} 步骤全部划完,任务自动关闭归档`;
      } else {
        text = `T${t.id} 清单:\n${steps.map((s) => `${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n")}`;
      }
      break;
    }
    case "update": {
      const t = params.id != null ? getTask(params.id) : undefined;
      if (!t) { text = `Error: T${params.id} 不存在`; break; }
      getTasksDb().prepare("UPDATE tasks SET title = ?, goal = ? WHERE id = ?").run(params.title ?? t.title, params.goal ?? t.goal, t.id);
      touchTask(t.id);
      text = `T${t.id} 已更新`;
      break;
    }
    case "done": {
      const t = params.id != null ? getTask(params.id) : undefined;
      if (!t) { text = `Error: T${params.id} 不存在`; break; }
      const pending = parseSteps(t.steps).filter((s) => !s.done);
      if (pending.length) {
        text = `Error: T${t.id} 还有 ${pending.length} 步未划掉:\n${pending.map((s) => `  [ ] ${s.text}`).join("\n")}`;
        break;
      }
      getTasksDb().prepare("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?").run(now(), t.id);
      curTaskIds.delete(t.id);
      writeDiary(`T${t.id}`, projectSlug, t.title, null, "done");
      onArchived?.(t);
      text = `T${t.id}「${t.title}」已完成归档`;
      break;
    }
    default: {
      const rows = listTasks(projectId, false);
      text = rows.length
        ? rows.map((t) => {
            const steps = parseSteps(t.steps);
            return `▣ T${t.id} ${t.title}${steps.length ? "\n" + steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n") : ""}`;
          }).join("\n")
        : "无活跃任务";
    }
  }
  refresh();
  return text;
}

// ---------- 命令输出 ----------
export function fmtTasks(all: boolean): string {
  if (projectId == null) return "台账未初始化";
  const rows = listTasks(projectId, all);
  if (!rows.length) return all ? "无任务" : "无活跃任务";
  return rows
    .map((t) => {
      const steps = parseSteps(t.steps);
      const head = `${t.status === "done" ? "✔" : "▣"} T${t.id} ${t.title}${t.goal ? `\n    目标: ${t.goal}` : ""}`;
      return head + (steps.length ? "\n" + steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n") : "");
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
