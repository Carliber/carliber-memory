/**
 * carliber-task DB — node:sqlite 封装(WAL,单库 ~/.pi/agent/ledger/ledger.db)
 * 表结构见同目录 DESIGN.md
 */
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

export const DB_DIR = join(homedir(), ".pi", "agent", "ledger");
export const DB_PATH = join(DB_DIR, "ledger.db");

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(DB_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT,
  cwd TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_active_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  session_key TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  summary TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  goal TEXT,
  steps TEXT,
  source_session TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT,
  done_at TEXT
);
CREATE TABLE IF NOT EXISTS task_sessions (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  session_key TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (task_id, session_key)
);
CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
`);
  return db;
}

export function now(): string {
  return new Date().toISOString();
}

/** 按 cwd 找/建项目,返回 id */
export function ensureProject(cwd: string, slug: string): number {
  const d = getDb();
  const hit = d.prepare("SELECT id FROM projects WHERE slug = ?").get(slug) as { id: number } | undefined;
  if (hit) {
    d.prepare("UPDATE projects SET last_active_at = ? WHERE id = ?").run(now(), hit.id);
    return hit.id;
  }
  const r = d
    .prepare("INSERT INTO projects(slug, name, cwd, created_at, last_active_at) VALUES (?,?,?,?,?)")
    .run(slug, slug, cwd, now(), now());
  return Number(r.lastInsertRowid);
}

export function openSession(sessionKey: string, projectId: number): void {
  getDb()
    .prepare("INSERT OR IGNORE INTO sessions(session_key, project_id, started_at) VALUES (?,?,?)")
    .run(sessionKey, projectId, now());
}

/** 崩溃/结账失败兜底:ended_at 仍为 NULL 的旧会话补记 */
export function settleStaleSessions(excludeKey: string): string[] {
  const d = getDb();
  const stale = d.prepare("SELECT session_key FROM sessions WHERE ended_at IS NULL AND session_key != ?").all(excludeKey) as { session_key: string }[];
  const settled: string[] = [];
  for (const row of stale) {
    d.prepare("UPDATE sessions SET ended_at = ?, summary = ? WHERE session_key = ?").run(now(), "(异常结束)", row.session_key);
    settled.push(row.session_key);
  }
  return settled;
}

export interface TaskRow {
  id: number;
  project_id: number;
  title: string;
  goal: string | null;
  steps: string | null;
  source_session: string;
  status: string;
  created_at: string;
  updated_at: string | null;
  done_at: string | null;
}

/** 本会话接手且仍活跃的任务(resume 恢复用) — 会话维度,同目录两会话互不干扰 */
export function sessionCurrentTasks(sessionKey: string): number[] {
  return (getDb()
    .prepare(`SELECT DISTINCT t.id FROM tasks t JOIN task_sessions ts ON ts.task_id = t.id
      WHERE ts.session_key = ? AND t.status = 'active' ORDER BY t.id`)
    .all(sessionKey) as unknown as { id: number }[]).map((r) => r.id);
}

export function listTasks(projectId: number, all = false): TaskRow[] {
  const d = getDb();
  const sql = all
    ? "SELECT * FROM tasks WHERE project_id = ? ORDER BY (status='done'), id DESC"
    : "SELECT * FROM tasks WHERE project_id = ? AND status = 'active' ORDER BY updated_at DESC, id DESC";
  return d.prepare(sql).all(projectId) as unknown as TaskRow[];
}

export function getTask(id: number): TaskRow | undefined {
  return getDb().prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as TaskRow | undefined;
}

export function addTask(projectId: number, title: string, goal: string | null, sessionKey: string, steps: string[] = []): number {
  const d = getDb();
  const r = d
    .prepare("INSERT INTO tasks(project_id, title, goal, steps, source_session, status, created_at) VALUES (?,?,?,?,?, 'active', ?)")
    .run(projectId, title, goal, JSON.stringify(steps.map((text) => ({ text, done: false }))), sessionKey, now());
  const id = Number(r.lastInsertRowid);
  d.prepare("INSERT OR IGNORE INTO task_sessions(task_id, session_key, joined_at) VALUES (?,?,?)").run(id, sessionKey, now());
  return id;
}

export function touchTask(id: number): void {
  getDb().prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now(), id);
}

export function joinTask(id: number, sessionKey: string): void {
  getDb().prepare("INSERT OR IGNORE INTO task_sessions(task_id, session_key, joined_at) VALUES (?,?,?)").run(id, sessionKey, now());
}
