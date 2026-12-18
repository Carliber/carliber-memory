/**
 * task.ts — 任务台账(M5 自 carliber-task 平移并入; 2026-11-25 模型重构: 单一进行中 + 排队分诊 + 显式接手;
 *   2026-12-07 T213 重设计: 项目=注册表条目不=目录, 任务按 name/alias/description/paths 自动归类, 会话可承载多项目任务)
 * 三表真源 = ~/.local/state/carliber-memory/tasks.db(2026-11-21 从 ledger.db 平移对账 22/219/106/108)
 * 原扩展已删(legacy/carliber-task/, git 历史可查), 原库 ledger.db 保留未动(可回退)
 * 模型: 两层架构 项目→任务; 会话不属于项目, 只是"一段时间", 期间可碰任意项目;
 *       会话↔任务 = 接手流水(多对多); 每项目进行中(status=active)≤1, 其余排队(queued);
 *       任务可无项目(project_id NULL, 简单/杂项任务); 归类由 classify.ts 本地打分, 归错用 task move 改。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { STATE_DIR, settleFact } from "./db.ts";
import { writeDiaryEntry, updateDiary, mergeDiary, diaryRecent } from "./db.ts";
import { assertSandbox } from "./gate.ts";
import { sessionJsonlPath } from "./paths.ts";
import { classifyProject, gitRoot, resolveByName, normText, type ProjectInfo, type ProjectKind, type ClassifyResult } from "./classify.ts";

const TASKS_PATH = join(STATE_DIR, "tasks.db");
const SETTLE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "settle.mjs");

let tdb: DatabaseSync | null = null;
export function getTasksDb(): DatabaseSync {
  if (!tdb) {
    assertSandbox();
    mkdirSync(STATE_DIR, { recursive: true }); // 沙箱首开时目录可能不存在(真库目录常在, 此前从未暴露)
    tdb = new DatabaseSync(TASKS_PATH);
    tdb.exec("PRAGMA journal_mode=WAL");
    tdb.exec("PRAGMA busy_timeout=5000");
    migrateProjects(tdb);
  }
  return tdb;
}

// ---------- T213 迁移(幂等): projects 加 aliases/description/paths/kind; tasks.project_id 允许 NULL ----------
function hasColumn(d: DatabaseSync, table: string, col: string): boolean {
  return (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
}

/** 幂等; 每次开库跑一次, 列已存在则跳过。tasks 表重建仅在 project_id 仍 NOT NULL 时执行一次 */
function migrateProjects(d: DatabaseSync): void {
  // v5: 自建 schema(空目录即沙箱; 此前内核不建表 → 测试只能打真库, 污染 1237 行会话 + 23 个壳项目)
  d.exec("CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT, cwd TEXT DEFAULT '', aliases TEXT NOT NULL DEFAULT '[]', description TEXT DEFAULT '', paths TEXT NOT NULL DEFAULT '[]', kind TEXT NOT NULL DEFAULT 'misc', created_at TEXT, last_active_at TEXT)");
  d.exec("CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, project_id INTEGER REFERENCES projects(id), title TEXT NOT NULL, goal TEXT, steps TEXT, source_session TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT, done_at TEXT, parent_id INTEGER REFERENCES tasks(id), priority INTEGER NOT NULL DEFAULT 1)");
  d.exec("CREATE TABLE IF NOT EXISTS task_sessions (task_id INTEGER REFERENCES tasks(id), session_key TEXT, joined_at TEXT, PRIMARY KEY (task_id, session_key))");
  d.exec("CREATE TABLE IF NOT EXISTS sessions (session_key TEXT PRIMARY KEY, project_id INTEGER REFERENCES projects(id), summary TEXT, started_at TEXT NOT NULL, ended_at TEXT, cwd TEXT, handoff TEXT, artifacts TEXT, dirty INTEGER DEFAULT 0, updated_at TEXT)");
  if (!hasColumn(d, "projects", "kind")) {
    d.exec("BEGIN");
    try {
      d.exec("ALTER TABLE projects ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'");
      d.exec("ALTER TABLE projects ADD COLUMN description TEXT DEFAULT ''");
      d.exec("ALTER TABLE projects ADD COLUMN paths TEXT NOT NULL DEFAULT '[]'");
      d.exec("ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'misc'");
      d.exec("COMMIT");
    } catch (e) { d.exec("ROLLBACK"); throw e; }
  }
  // tasks.project_id NOT NULL → 可空(重建表, 单事务)。task_sessions/parent_id 外键引用 tasks, 需关 FK 检查 + legacy_alter_table 防 RENAME 级联改名引用
  const pidCol = (d.prepare("PRAGMA table_info(tasks)").all() as { name: string; notnull: number }[]).find((c) => c.name === "project_id");
  if (pidCol && pidCol.notnull === 1) {
    const fkWasOn = Object.values(d.prepare("PRAGMA foreign_keys").get() as Record<string, number>)[0] === 1;
    if (fkWasOn) d.exec("PRAGMA foreign_keys=OFF"); // 事务内不能改 FK, 必须在 BEGIN 前
    d.exec("PRAGMA legacy_alter_table=ON");
    d.exec("BEGIN");
    try {
      d.exec(`CREATE TABLE tasks_new (
  id INTEGER PRIMARY KEY, project_id INTEGER REFERENCES projects(id),
  title TEXT NOT NULL, goal TEXT, steps TEXT, source_session TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT, done_at TEXT,
  parent_id INTEGER REFERENCES tasks(id), priority INTEGER NOT NULL DEFAULT 1)`);
      d.exec(`INSERT INTO tasks_new SELECT * FROM tasks`);
      d.exec(`DROP TABLE tasks`);
      d.exec(`ALTER TABLE tasks_new RENAME TO tasks`);
      d.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status)`);
      d.exec("COMMIT");
    } catch (e) { d.exec("ROLLBACK"); d.exec("PRAGMA legacy_alter_table=OFF"); if (fkWasOn) d.exec("PRAGMA foreign_keys=ON"); throw e; }
    d.exec("PRAGMA legacy_alter_table=OFF");
    if (fkWasOn) d.exec("PRAGMA foreign_keys=ON");
    // 自检: task_sessions 仍指向 tasks
    const orphan = d.prepare("SELECT COUNT(*) c FROM task_sessions ts WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = ts.task_id)").get() as { c: number };
    if (orphan.c > 0) throw new Error(`tasks 表重建后 task_sessions 孤儿 ${orphan.c} 条, 迁移失败请从 backups/T213-* 恢复`);
  }
  // sessions 加 cwd 列: 会话工作目录(定位 jsonl 用), 与项目解耦; 旧行回填为项目 cwd(近似, 新会话精确)
  if (!hasColumn(d, "sessions", "cwd")) {
    d.exec("ALTER TABLE sessions ADD COLUMN cwd TEXT");
    d.exec("UPDATE sessions SET cwd = (SELECT cwd FROM projects p WHERE p.id = sessions.project_id) WHERE cwd IS NULL");
  }
  // sessions.project_id NOT NULL → 可空(会话不属于项目; 设计 §1)。重建表, 同 tasks 的 FK 处理
  const spid = (d.prepare("PRAGMA table_info(sessions)").all() as { name: string; notnull: number }[]).find((c) => c.name === "project_id");
  if (spid && spid.notnull === 1) {
    const fkWasOn = Object.values(d.prepare("PRAGMA foreign_keys").get() as Record<string, number>)[0] === 1;
    if (fkWasOn) d.exec("PRAGMA foreign_keys=OFF");
    d.exec("PRAGMA legacy_alter_table=ON");
    d.exec("BEGIN");
    try {
      d.exec(`CREATE TABLE sessions_new (
  session_key TEXT PRIMARY KEY, project_id INTEGER REFERENCES projects(id),
  summary TEXT, started_at TEXT NOT NULL, ended_at TEXT, cwd TEXT)`);
      d.exec(`INSERT INTO sessions_new SELECT session_key, project_id, summary, started_at, ended_at, cwd FROM sessions`);
      d.exec(`DROP TABLE sessions`);
      d.exec(`ALTER TABLE sessions_new RENAME TO sessions`);
      d.exec("COMMIT");
    } catch (e) { d.exec("ROLLBACK"); d.exec("PRAGMA legacy_alter_table=OFF"); if (fkWasOn) d.exec("PRAGMA foreign_keys=ON"); throw e; }
    d.exec("PRAGMA legacy_alter_table=OFF");
    if (fkWasOn) d.exec("PRAGMA foreign_keys=ON");
    const n = d.prepare("SELECT COUNT(*) c FROM sessions").get() as { c: number };
    if (n.c === 0) throw new Error("sessions 表重建后为空, 迁移失败请从 backups/T213-* 恢复");
  }
  // v5: 会话交接列(handoff.ts)
  for (const sql of ["ALTER TABLE sessions ADD COLUMN handoff TEXT", "ALTER TABLE sessions ADD COLUMN artifacts TEXT", "ALTER TABLE sessions ADD COLUMN dirty INTEGER DEFAULT 0", "ALTER TABLE sessions ADD COLUMN updated_at TEXT"]) {
    if (!hasColumn(d, "sessions", sql.split(" ")[5])) d.exec(sql);
  }
}

function now(): string { return new Date().toISOString(); }

/** 本地日期 YYYY-MM-DD(Asia/Shanghai)。日/周/月归档与展示只用它, 禁从 ts 二次换算(T213 §1 时间列约定) */
export function localDate(ts: string = now()): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
  } catch { return ts.slice(0, 10); }
}
/** 本地 HH:mm(展示用; UTC 原始值不出现在给人看的文本) */
export function localTime(ts: string): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ts));
  } catch { return ts.slice(11, 16); }
}

// ---------- 状态(每会话独立实例) ----------
export let sessionKey: string | null = null;
/** 默认项目(cwd 推出, 仅作 list 过滤/注入段默认; 任务操作按 id 全局寻址不依赖它) */
export let projectId: number | null = null;
export let projectSlug = "";
/** cwd 对应的 git 根(session_start 算一次, 归类时复用免重复 spawn) */
let cwdGitRoot: string | null | undefined;
let sessionCwd = "";
/** 本会话接手的任务 id(显式接手: add when=now / continue; 任务不再进行中时由 refreshWidget 清出) */
const curTaskIds = new Set<number>();

export interface Step { text: string; done: boolean }
function parseSteps(raw: string | null): Step[] {
  try { return JSON.parse(raw || "[]") as Step[]; } catch { return []; }
}

const fmt = (steps: Step[]): string => steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n");

export interface TaskRow {
  id: number; project_id: number | null; title: string; goal: string | null; steps: string | null;
  source_session: string; status: string; created_at: string; updated_at: string | null; done_at: string | null;
  priority: number;
}

// ---------- 项目注册表(T213) ----------
export interface ProjectRow { id: number; slug: string; name: string | null; cwd: string; aliases: string[]; description: string; paths: string[]; kind: string; last_active_at: string | null }

function parseJsonArr(raw: unknown): string[] {
  try {
    const v = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
function rowToProject(r: Record<string, unknown>): ProjectRow {
  return {
    id: Number(r.id), slug: String(r.slug), name: r.name ? String(r.name) : null, cwd: String(r.cwd),
    aliases: parseJsonArr(r.aliases), description: r.description ? String(r.description) : "",
    paths: parseJsonArr(r.paths), kind: r.kind ? String(r.kind) : "misc",
    last_active_at: r.last_active_at ? String(r.last_active_at) : null,
  };
}

export function listProjects(): ProjectRow[] {
  const rows: unknown = getTasksDb().prepare("SELECT * FROM projects ORDER BY last_active_at DESC, id").all();
  return (rows as Record<string, unknown>[]).map(rowToProject);
}
export function getProject(id: number): ProjectRow | undefined {
  const r: unknown = getTasksDb().prepare("SELECT * FROM projects WHERE id = ?").get(id);
  return r ? rowToProject(r as Record<string, unknown>) : undefined;
}
export function toProjectInfo(p: ProjectRow): ProjectInfo {
  return { id: p.id, name: p.slug, aliases: p.aliases, description: p.description, paths: p.paths, kind: p.kind as ProjectKind };
}
/** name = slug(兼容; name 列预留给显示名, 本轮不启用) */
export function projectLabel(p: ProjectRow): string { return p.slug; }

/** 显式注册/更新项目(name 唯一); 返回 id */
export function upsertProject(slug: string, patch: { aliases?: string[]; description?: string; paths?: string[]; kind?: string; cwd?: string }): number {
  const d = getTasksDb();
  const hit = d.prepare("SELECT id FROM projects WHERE slug = ?").get(slug) as { id: number } | undefined;
  if (hit) {
    const cur = getProject(hit.id)!;
    d.prepare("UPDATE projects SET aliases=?, description=?, paths=?, kind=?, cwd=?, last_active_at=? WHERE id=?").run(
      JSON.stringify(patch.aliases ?? cur.aliases), patch.description ?? cur.description,
      JSON.stringify(patch.paths ?? cur.paths), patch.kind ?? cur.kind, patch.cwd ?? cur.cwd, now(), hit.id);
    return hit.id;
  }
  const r = d.prepare("INSERT INTO projects(slug, name, cwd, aliases, description, paths, kind, created_at, last_active_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(slug, slug, patch.cwd ?? "", JSON.stringify(patch.aliases ?? []), patch.description ?? "", JSON.stringify(patch.paths ?? []), patch.kind ?? "misc", now(), now());
  return Number(r.lastInsertRowid);
}

// ---------- CRUD ----------

/** T213 默认项目: cwd 路径命中已注册项目 paths/git根 → 该项目; 否则 null(会话无默认项目, 不再按 basename 造壳项目) */
export function defaultProjectFor(cwd: string): { id: number | null; slug: string; reason: string } {
  const projects = listProjects();
  const root = gitRoot(cwd);
  cwdGitRoot = root;
  // 路径命中
  for (const p of projects) {
    if (p.paths.some((c) => cwd.replace(/\\/g, "/").startsWith(c.replace(/\\/g, "/").replace(/\/+$/, "") + "/"))) return { id: p.id, slug: p.slug, reason: "路径" };
  }
  // git 根名 == 项目名
  if (root) {
    const rn = basename(root).toLowerCase();
    const byName = projects.find((p) => p.slug.toLowerCase() === rn || p.aliases.some((a) => a.toLowerCase() === rn));
    if (byName) return { id: byName.id, slug: byName.slug, reason: "git根名" };
  }
  // cwd 本身 == 项目 cwd(旧数据兼容)
  const byCwd = projects.find((p) => p.cwd && p.cwd === cwd);
  if (byCwd) return { id: byCwd.id, slug: byCwd.slug, reason: "cwd" };
  return { id: null, slug: "", reason: "无默认项目" };
}

export function openSession(key: string): void {
  getTasksDb().prepare("INSERT OR IGNORE INTO sessions(session_key, project_id, cwd, started_at) VALUES (?,?,?,?)").run(key, projectId, sessionCwd, now());
}
/** 异常结束(ended_at 为空)的会话 key; 交接补生成由 handoff.backfillStale 负责(读会话文件, 不再写占位) */
export function staleSessionKeys(excludeKey: string): string[] {
  return (getTasksDb().prepare("SELECT session_key FROM sessions WHERE ended_at IS NULL AND session_key != ?").all(excludeKey) as { session_key: string }[]).map((r) => r.session_key);
}

/** @deprecated v5 起宿主改用 staleSessionKeys + handoff.backfillStale; 保留给无交接能力的调用方 */
export function settleStaleSessions(excludeKey: string): string[] {
  const d = getTasksDb();
  const stale = d.prepare("SELECT session_key FROM sessions WHERE ended_at IS NULL AND session_key != ?").all(excludeKey) as { session_key: string }[];
  const settled: string[] = [];
  for (const row of stale) {
    d.prepare("UPDATE sessions SET ended_at = ?, summary = COALESCE(summary, '(异常结束)') WHERE session_key = ?").run(now(), row.session_key);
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

/** 展示序: 进行中 → 排队(priority DESC, 再按创建序) → 归档(新的在前); 用户 2026-11-16: 「排队中的任务按照优先级数列排」 */
function sortForDisplay<T extends { status: string; priority: number; id: number }>(rows: T[]): T[] {
  const rank = (s: string) => (s === "active" ? 0 : s === "queued" ? 1 : 2);
  return rows.sort((a, b) => rank(a.status) - rank(b.status)
    || (a.status === "queued" ? (b.priority - a.priority) || (a.id - b.id) : a.status === "active" ? a.id - b.id : b.id - a.id));
}

/** 最后活动时间: 顶替/划步/continue 都会 touch updated_at; 旧数据无则退 created_at */
const lastActiveTs = (t: TaskRow): number => Date.parse(t.updated_at ?? t.created_at) || Date.parse(t.created_at);
const ageDays = (t: TaskRow): number => Math.max(0, Math.floor((Date.now() - lastActiveTs(t)) / 86400_000));

/** 标题相似度(取代警告用): 归一化去标点 → 包含(≥4字) 或 bigram Dice ≥ 0.5 */
const normTitle = (s: string): string => s.toLowerCase().replace(/[\s（）()【】\[\]·•:：,，.。;；!！?？\-_/\\'"「」《》<>|~]/g, "");
function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}
function titleSimilar(a: string, b: string): boolean {
  const na = normTitle(a), nb = normTitle(b);
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return true;
  const ba = bigrams(na), bb = bigrams(nb);
  if (!ba.size || !bb.size) return false;
  let hit = 0;
  for (const g of ba) if (bb.has(g)) hit++;
  return (2 * hit) / (ba.size + bb.size) >= 0.5;
}
/** 与新标题疑似重叠的未归档任务(取代提示; 纯提示不自动动) */
function similarTasks(pid: number, title: string, excludeId: number): TaskRow[] {
  const rows = getTasksDb().prepare("SELECT * FROM tasks WHERE project_id = ? AND status IN ('active','queued')").all(pid) as unknown as TaskRow[];  return rows.filter((t) => t.id !== excludeId && titleSimilar(t.title, title)).slice(0, 3);
}

/** 未归档任务(进行中在前, 排队按创建序); all=再加归档的(done/cancelled, 新的在前) */
export function listTasks(pid: number | null, all = false): TaskRow[] {
  const sql = pid == null
    ? `SELECT * FROM tasks${all ? "" : " WHERE status IN ('active','queued')"} ORDER BY ${RANK}, CASE WHEN status IN ('active','queued') THEN id ELSE -id END`
    : all
    ? `SELECT * FROM tasks WHERE project_id = ? ORDER BY ${RANK}, CASE WHEN status IN ('active','queued') THEN id ELSE -id END}`
    : `SELECT * FROM tasks WHERE project_id = ? AND status IN ('active','queued') ORDER BY ${RANK}, id`;
  return sortForDisplay((pid == null ? getTasksDb().prepare(sql).all() : getTasksDb().prepare(sql).all(pid)) as unknown as TaskRow[]);
}

export function getTask(id: number): TaskRow | undefined {
  return getTasksDb().prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as TaskRow | undefined;
}

export function addTask(pid: number | null, title: string, goal: string | null, key: string, steps: string[], status: "active" | "queued", priority = 1): number {
  const r = getTasksDb()
    .prepare("INSERT INTO tasks(project_id, title, goal, steps, source_session, status, created_at, priority) VALUES (?,?,?,?,?,?,?,?)")
    .run(pid, title, goal, JSON.stringify(steps.map((text) => ({ text, done: false }))), key, status, now(), priority);
  return Number(r.lastInsertRowid);
}

export function touchTask(id: number): void {
  getTasksDb().prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now(), id);
}

export function joinTask(id: number, key: string): void {
  getTasksDb().prepare("INSERT OR IGNORE INTO task_sessions(task_id, session_key, joined_at) VALUES (?,?,?)").run(id, key, now());
}

/** 项目当前进行中任务(≤1; 遗留多条时取最新, 开账时已归位) */
function currentTask(pid: number | null): TaskRow | undefined {
  if (pid == null) return undefined; // 无项目任务不参与"每项目进行中 ≤1"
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
/** 设会话状态 + 推默认项目 + 恢复本会话接手过的进行中任务(测试直调; 不碰 sessions 表, 免得结账真实会话) */
export function openLedger(cwd: string, key: string): void {
  sessionKey = key;
  sessionCwd = cwd;
  const def = defaultProjectFor(cwd);
  projectId = def.id;
  // projectSlug 本轮只给 facts/lessons 的 scope 用(设计 §6: retain scope 暂不切); 无默认项目时退回 basename(cwd)
  // 保持与 T213 前一致(教训/facts 按 cwd 名分 scope), 任务/日记不走它
  projectSlug = def.slug || basename(cwd);
  curTaskIds.clear();
  for (const id of sessionCurrentTasks(key)) curTaskIds.add(id);
}

/** 陈旧进行中自动降级(防积压 B, 2026-12-05): active 且 ACTIVE_STALE_DAYS 天无活动(无 step/continue/update, 也无任何会话近期接手), 且非本会话接手的 → 转排队。
 *  不动 updated_at — 保留年龄证据, 降级后立即进注入段陈旧分诊清单; 返回降级明细供 notify */
export function demoteStaleActive(pid: number, excludeIds: Set<number>): { id: number; title: string; days: number }[] {
  return demoteStale(pid == null ? null : " AND project_id = ?", [pid], excludeIds);
}
/** 全库版(T213: 会话不绑项目, 开账时全库陈旧降级) */
export function demoteStaleActiveAll(excludeIds: Set<number>): { id: number; title: string; days: number }[] {
  return demoteStale(null, [], excludeIds);
}
function demoteStale(extraWhere: string | null, args: (number | string)[], excludeIds: Set<number>): { id: number; title: string; days: number }[] {
  const d = getTasksDb();
  const cutoff = new Date(Date.now() - ACTIVE_STALE_DAYS * 86400_000).toISOString();
  const rows = d.prepare(
    `SELECT * FROM tasks WHERE status = 'active'${extraWhere ?? ""}
       AND coalesce(updated_at, created_at) < ?
       AND id NOT IN (SELECT task_id FROM task_sessions WHERE joined_at > ?)`
  ).all(...(args.length ? [args[0], cutoff, cutoff] : [cutoff, cutoff])) as unknown as TaskRow[];
  const out: { id: number; title: string; days: number }[] = [];
  for (const t of rows) {
    if (excludeIds.has(t.id)) continue; // 本会话恢复接手的不降(刚 resume, 可能正要做)
    d.prepare("UPDATE tasks SET status = 'queued' WHERE id = ?").run(t.id);
    curTaskIds.delete(t.id);
    out.push({ id: t.id, title: t.title, days: ageDays(t) });
  }
  return out;
}

export function initTaskLedger(cwd: string, getSessionFile: () => string | null): { staleKeys: string[]; resumed: number; normalized: number; demoted: { id: number; title: string; days: number }[] } | null {
  const file = getSessionFile();
  if (!file) return null; // ephemeral(pi -p --no-session)不记账
  const key = basename(file).replace(/\.jsonl$/, "");
  openLedger(cwd, key);
  openSession(key);
  const staleKeys = staleSessionKeys(key);
  const normalized = normalizeProjects();
  // 陈旧降级: 全库跑(会话无固定项目, 不能只盯默认项目)
  const demoted = demoteStaleActiveAll(new Set(curTaskIds));
  return { staleKeys, resumed: curTaskIds.size, normalized, demoted };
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
/** 排队超过此天数未动的, 注入段强制分诊行(continue/cancel/保留) — 防积压(2026-12-05) */
const QUEUED_TRIAGE_DAYS = 14;
/** 进行中停滞此天数(无 step/continue/接手活动) → 开账自动降级排队, 解锁排队接手(2026-12-05) */
const ACTIVE_STALE_DAYS = 7;

/** 系统提示段: 项目级信息 — 未接手只见进行中一行摘要, 接手后才给自己的清单 */
/** 注入段(T213): 本会话接手的(跨项目) → 各项目进行中一行 → 默认项目排队(无默认项目则列全库排队计数) */
export function taskLedgerSection(): string | undefined {
  if (sessionKey == null) return undefined;
  const mine = [...curTaskIds].sort((a, b) => a - b).map(getTask).filter((t): t is TaskRow => !!t && t.status === "active");
  const all = listTasks(null);
  const actives = all.filter((t) => t.status === "active");
  const queuedAll = all.filter((t) => t.status === "queued");
  const lines: string[] = [];
  // 1. 本会话接手的
  for (const t of mine) {
    lines.push(`▣ 进行中 T${t.id} ${t.title} ←本会话在做 [${projName(t.project_id)}]`);
    const steps = parseSteps(t.steps);
    if (steps.length) lines.push(fmt(steps));
  }
  // 2. 其他项目的进行中(只一行摘要)
  const others = actives.filter((t) => !curTaskIds.has(t.id));
  if (others.length) {
    lines.push(`▣ 他项目进行中: ${others.map((t) => `T${t.id} ${t.title.slice(0, 28)} [${projName(t.project_id)}]`).join(" · ")}`);
  }
  if (!mine.length && !others.length) lines.push("▣ 进行中: 无");
  // 3. 排队: 有默认项目列该项目, 否则全库计数+最近 5 条
  if (queuedAll.length) {
    const scoped = projectId != null ? queuedAll.filter((t) => t.project_id === projectId) : queuedAll;
    const fresh = scoped.filter((t) => Date.now() - lastActiveTs(t) < QUEUED_STALE_DAYS * 86400_000);
    const parts = fresh.map((t) => `T${t.id} ${t.title.slice(0, 36)}${projectId == null ? ` [${projName(t.project_id)}]` : ""}`);
    const rest = scoped.length - parts.length;
    const tail = rest > 0 ? ` · 另 ${rest} 条超 ${QUEUED_STALE_DAYS} 天未动` : "";
    const hidden = queuedAll.length - scoped.length;
    lines.push(`▦ 排队 ${scoped.length}${hidden ? `(+${hidden} 其他项目)` : ""}: ${parts.join(" · ")}${tail}`);
    const stale = scoped.filter((t) => ageDays(t) >= QUEUED_TRIAGE_DAYS);
    if (stale.length) {
      const shown = stale.slice(0, 5).map((t) => `T${t.id}「${t.title.slice(0, 20)}」${ageDays(t)}天`);
      const more = stale.length > 5 ? ` 等 ${stale.length} 条` : "";
      lines.push(`⚠ 陈旧待拍板(超 ${QUEUED_TRIAGE_DAYS} 天未动): ${shown.join(" · ")}${more} — 请拍板: continue 接手 / cancel 作废 / 不动保留`);
    }
  }
  if (!mine.length && !others.length && !queuedAll.length) {
    lines.push("当前无任务。非琐碎任务(≥3步或改2+文件)动手前先分诊: task add(when=now 立刻做 | when=later 排队, project 可指定, 不指定按路径/语义自动归类), 步骤一次性拆到原子(≤9 步), 接手后逐步 task step 划掉, 全划完自动归档。");
  }
  return `<task-ledger 项目任务 — 项目→任务两层, 会话可做多项目; 进行中每项目 ≤1>\n${lines.join("\n")}\n${HOWTO}`;
}

function projName(pid: number | null): string {
  if (pid == null) return "无项目";
  const p = getProject(pid);
  return p ? projectLabel(p) : `#${pid}`;
}
/** 供 index.ts 用 */
export function projectName(pid: number | null): string { return projName(pid); }

export type DiaryParams = { action: "add" | "update" | "merge" | "list"; text?: string; outcome?: string; minutes?: number; project?: string; id?: number; ids?: number[]; days?: number };

/** diary 工具动作(index.ts registerTool 的 execute 体; 抽出便于端到端测试) */
export function diaryAction(p: DiaryParams, scope: string): string {
  switch (p.action) {
    case "add": {
      if (!p.text) return "Error: text required";
      const pid = p.project ? resolveProjectId(p.project) : projectId;
      const r = writeDiaryEntry({ projectId: pid, scope, title: p.text.slice(0, 80), outcome: p.outcome?.slice(0, 60) ?? null, status: "manual", minutes: p.minutes ?? null, sessionKey });
      return `${r.merged ? "已合并到" : "已记"}日记 #${r.id}: ${p.text.slice(0, 60)}${pid != null ? ` → ${projName(pid)}` : " (无项目)"}`;
    }
    case "update": {
      if (!p.id) return "Error: id required";
      return updateDiary(p.id, { title: p.text, outcome: p.outcome, minutes: p.minutes ?? undefined, project_id: p.project ? resolveProjectId(p.project) : undefined }) ? `日记 #${p.id} 已更新` : `Error: 日记 #${p.id} 不存在`;
    }
    case "merge": {
      if (!p.id || !p.ids?.length) return "Error: id 与 ids required";
      return `已将 ${mergeDiary(p.id, p.ids).merged} 条并入日记 #${p.id}`;
    }
    case "list":
    default: {
      const days = p.days ?? 3;
      const pid = p.project ? resolveProjectId(p.project) : null;
      const rows = diaryRecent(days, pid);
      return rows.length ? rows.map((d) => `#${d.id} ${d.local_date} ${localTime(d.ts)} ${d.title}${d.outcome ? ` — ${d.outcome}` : ""}${d.minutes ? ` (${d.minutes}min)` : ""} [${d.project_id != null ? projName(d.project_id) : "无项目"}]`).join("\n") : `(近 ${days} 天无日记)`;
    }
  }
}
/** 项目名/别名 → id; 不存在 → null(不自动建) */
export function resolveProjectId(name: string): number | null {
  return resolveByName(listProjects().map(toProjectInfo), name)?.id ?? null;
}

export function refreshWidget(setWidget: (name: string, lines: string[] | undefined) => void): void {
  const all = listTasks(null);
  const lines: string[] = [];
  for (const id of [...curTaskIds].sort((a, b) => a - b)) {
    const t = getTask(id);
    if (!t || t.status !== "active") { curTaskIds.delete(id); continue; } // 已归档/被顶替回排队
    const sl = fmt(parseSteps(t.steps));
    lines.push(`▣ T${t.id} ${t.title} [${projName(t.project_id)}]`, ...(sl ? sl.split("\n") : []));
  }
  if (!lines.length) {
    const actives = all.filter((t) => t.status === "active");
    const def = projectId != null ? actives.find((t) => t.project_id === projectId) : undefined;
    lines.push(def ? `▣ 进行中 T${def.id} ${def.title} · 本会话未接手` : actives.length ? `▣ 全库进行中 ${actives.length} 个(他项目)` : "▣ 无进行中任务");
  }
  const nAct = all.filter((t) => t.status === "active").length;
  const nQ = all.filter((t) => t.status === "queued").length;
  lines.push(`◇ 全库 进行中 ${nAct} · 排队 ${nQ}${projectId != null ? ` · 默认项目 ${projName(projectId)}` : ""}`);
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
  const rows = listTasks(null);
  const lines = [...curTaskIds].sort((a, b) => a - b).map((id) => getTask(id))
    .filter((t): t is TaskRow => !!t && t.status === "active").map((t) => `T${t.id} ${t.title}`);
  const queued = projectId != null ? rows.filter((t) => t.status === "queued" && t.project_id === projectId).length : rows.filter((t) => t.status === "queued").length;
  return { lines, queued };
}

// ---------- task 工具动作(归档时回调 onArchived → 沉淀拨号+diary 由 index.ts 接管) ----------
type TaskParams = { action: string; title?: string; goal?: string; steps?: string[]; id?: number | number[]; stepDone?: number; when?: string; project?: string; to?: string; priority?: number; learned?: string; outcome?: string };

const noTask = (id?: number) => `Error: T${id} 不存在`;

/** T213 全局寻址: 按 id 取任务(不校验项目; 会话不绑项目) */
function findTask(id: number | undefined, _pid?: number | null): TaskRow | undefined {
  return id != null ? getTask(id) : undefined;
}

/** 归档: diary 一条(同 task_id 合并) + 可选 learned(≤60 字, 直接进 facts; v5 取代自动沉淀拨号) + 可选 outcome */
function archive(t: TaskRow, onArchived?: (t: TaskRow) => void, extra: { learned?: string; outcome?: string } = {}): void {
  getTasksDb().prepare("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?").run(now(), t.id);
  curTaskIds.delete(t.id);
  writeDiaryEntry({ taskId: `T${t.id}`, projectId: t.project_id, title: t.title, outcome: extra.outcome?.slice(0, 60) ?? null, status: "done" }); // 一个工作单元一条, 同 task_id 已有则合并(T213)
  if (extra.learned?.trim()) {
    const scope = getProject(t.project_id ?? -1)?.slug ?? projectSlug;
    if (scope) settleFact(extra.learned.trim().slice(0, 60), null, scope, "new");
  }
  onArchived?.(t);
}

/** T213 归类: 显式 project= 优先; 否则 classify(路径/语义)。返回 pid(可 null=无项目) */
function resolveProject(p: TaskParams): { pid: number | null; note: string } {
  const projects = listProjects().map(toProjectInfo);
  const r: ClassifyResult = classifyProject({ cwd: sessionCwd, text: `${p.title ?? ""} ${p.goal ?? ""}`, explicit: p.project ?? null, projects, cwdRoot: cwdGitRoot });
  const note = r.projectId == null
    ? `【无项目】${r.reason}`
    : `→ ${projName(r.projectId)} (${r.reason})${r.needConfirm ? " ⚠请确认归属, 错了用 task move" : ""}`;
  return { pid: r.projectId, note };
}

function actAdd(p: TaskParams, key: string): string {
  if (!p.title) return "Error: title required";
  if (p.when !== "now" && p.when !== "later") return "Error: when 必填: now(立刻做: 成为进行中, 原进行中带进度回排队) | later(排队) — 出现新任务先分诊";
  const steps = p.steps ?? [];
  if (steps.length > 9) return `Error: 步骤 ${steps.length} 个超过上限 9。拆分为多个任务,每个步骤拆到原子且 ≤9 步`;
  const immediate = p.when === "now";
  // 显式指定但未注册 → 拒绝(避免静默落无项目, 用户以为归了)
  if (p.project && !resolveByName(listProjects().map(toProjectInfo), p.project)) {
    return `Error: 项目「${p.project}」未注册; 先 /memory project add ${p.project} --kind work|personal|infra|misc, 或去掉 project 参数让其自动归类`;
  }
  const { pid, note } = resolveProject(p);
  const d = getTasksDb();
  d.exec("BEGIN IMMEDIATE"); // 顶替+新建+接手同一事务: 多会话同时 add 也不破坏"每项目进行中 ≤1"
  let prev: TaskRow | undefined;
  let id = 0;
  try {
    prev = immediate && pid != null ? currentTask(pid) : undefined;
    if (prev) d.prepare("UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ?").run(now(), prev.id); // touch: 顶替=一次分诊决策, 年龄从顶替重计
    id = addTask(pid, p.title, p.goal ?? null, key, steps, immediate ? "active" : "queued", Number(p.priority) >= 1 && Number(p.priority) <= 9 ? Number(p.priority) : 1);
    if (immediate) joinTask(id, key);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  if (immediate) curTaskIds.add(id);
  const sim = pid != null ? similarTasks(pid, p.title, id) : []; // 取代警告(C): 纯提示不自动动
  const warn = sim.length ? `\n⚠ 疑似与既有任务重叠: ${sim.map((t) => `T${t.id}「${t.title.slice(0, 24)}」`).join(" · ")} — 若属取代关系请 task cancel 旧的; 并存则忽略` : "";
  return `已创建 T${id}: ${p.title} (${steps.length} 步) ${note} — ${immediate ? `进行中, 本会话已接手${prev ? `; T${prev.id} 带进度回排队` : ""}` : "排队"}${warn}`;
}

function actContinue(p: TaskParams, key: string): string {
  const t = findTask(p.id);
  if (!t || (t.status !== "active" && t.status !== "queued")) return `Error: T${p.id} 不存在或已归档`;
  const cur = t.project_id != null ? currentTask(t.project_id) : undefined;
  if (t.status === "queued" && cur) return `Error: T${t.id} 排队中, 项目已有进行中 T${cur.id}; 先完成或作废它再接手`;
  if (t.status === "queued") getTasksDb().prepare("UPDATE tasks SET status = 'active', updated_at = ? WHERE id = ?").run(now(), t.id);
  else touchTask(t.id);
  joinTask(t.id, key);
  curTaskIds.add(t.id);
  return `本会话已接手 T${t.id}: ${t.title} (${t.status === "queued" ? "由排队启动为进行中" : "进行中"})`;
}

function actStep(p: TaskParams, onArchived?: (t: TaskRow) => void): string {
  const t = findTask(p.id);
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
  archive(t, onArchived, { learned: p.learned, outcome: p.outcome });
  return `T${t.id} 步骤全部划完,任务自动关闭归档`;
}

function actUpdate(p: TaskParams): string {
  const t = findTask(p.id);
  if (!t) return noTask(p.id);
  getTasksDb().prepare("UPDATE tasks SET title = ?, goal = ? WHERE id = ?").run(p.title ?? t.title, p.goal ?? t.goal, t.id);
  touchTask(t.id);
  return `T${t.id} 已更新`;
}

function actDone(p: TaskParams, onArchived?: (t: TaskRow) => void): string {
  const t = findTask(p.id);
  if (!t) return noTask(p.id);
  if (t.status === "queued") return `Error: T${t.id} 排队中, 不能归档; 放弃用 task cancel ${t.id}`;
  if (t.status !== "active") return `Error: T${t.id} 已归档(${t.status})`;
  const pending = parseSteps(t.steps).filter((s) => !s.done);
  if (pending.length) return `Error: T${t.id} 还有 ${pending.length} 步未划掉:\n${fmt(pending)}`;
  archive(t, onArchived, { learned: p.learned, outcome: p.outcome });
  return `T${t.id}「${t.title}」已完成归档`;
}

/** 改归属(T213): to=项目名/别名 或 "none"/"null"(无项目)。不校验进行中唯一性(同项目多 active 由 normalizeProjects 归位) */
function actMove(p: TaskParams): string {
  const t = findTask(p.id);
  if (!t) return noTask(p.id);
  if (!p.to) return "Error: to required (项目名/别名, 或 none 表无项目)";
  const k = normText(p.to);
  let pid: number | null = null;
  let label = "无项目";
  if (k !== "none" && k !== "null" && k !== "无项目") {
    const target = resolveByName(listProjects().map(toProjectInfo), p.to);
    if (!target) return `Error: 项目「${p.to}」未注册(/memory project add)`;
    pid = target.id; label = target.name;
  }
  getTasksDb().prepare("UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?").run(pid, now(), t.id);
  if (t.status === "active") normalizeProjects(pid ?? undefined);
  return `T${t.id} 已移至 ${label}`;
}

function actCancel(p: TaskParams): string {
  const ids = Array.isArray(p.id) ? p.id : [p.id]; // 批量作废(D): 陈账一次性清
  const out: string[] = [];
  for (const id of ids) {
    const t = findTask(id);
    if (!t) { out.push(noTask(id)); continue; }
    if (t.status === "done" || t.status === "cancelled") { out.push(`Error: T${t.id} 已归档(${t.status})`); continue; }
    getTasksDb().prepare("UPDATE tasks SET status = 'cancelled', done_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), t.id);
    curTaskIds.delete(t.id);
    out.push(`T${t.id}「${t.title}」已作废(留档)`);
  }
  return out.join("\n");
}

/** 列表: 默认全库按项目分组(会话不绑项目); project= 只列该项目; all=含归档 */
function actList(p: TaskParams): string {
  let pid: number | null = null;
  if (p.project) {
    const target = resolveByName(listProjects().map(toProjectInfo), p.project);
    if (!target) return `Error: 项目「${p.project}」未注册`;
    pid = target.id;
  }
  const rows = listTasks(pid, /all/i.test(String(p.to ?? "")));
  if (!rows.length) return pid != null ? "该项目无进行中/排队任务" : "无进行中/排队任务";
  const groups = new Map<string, TaskRow[]>();
  for (const t of rows) {
    const k = projName(t.project_id);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(t);
  }
  const out: string[] = [];
  for (const [g, list] of groups) {
    out.push(`[${g}]`);
    for (const t of list) {
      const mine = curTaskIds.has(t.id);
      const steps = parseSteps(t.steps);
      const age = t.status === "active" || t.status === "queued" ? ` (${ageDays(t)}d)` : "";
      out.push(`  ${MARK[t.status as keyof typeof MARK] ?? "·"} T${t.id} ${t.title}${age}${mine ? " ←本会话在做" : ""}${t.status === "active" && mine && steps.length ? "\n" + fmt(steps) : ""}`);
    }
  }
  return out.join("\n");
}

export function executeTaskAction(params: TaskParams, refresh: () => void, onArchived?: (t: TaskRow) => void): string {
  if (sessionKey == null) return "Error: 台账未初始化(ephemeral 会话)";
  if (Array.isArray(params.id) && params.action !== "cancel") return "Error: 该动作只支持单个 id(批量仅 cancel)";
  const key = sessionKey;
  let text: string;
  switch (params.action) {
    case "add": text = actAdd(params, key); break;
    case "continue": text = actContinue(params, key); break;
    case "step": text = actStep(params, onArchived); break;
    case "update": text = actUpdate(params); break;
    case "move": text = actMove(params); break;
    case "done": text = actDone(params, onArchived); break;
    case "cancel": text = actCancel(params); break;
    default: text = actList(params);
  }
  refresh();
  return text;
}

// ---------- 命令输出 ----------
const MARK = { active: "▣", queued: "▦", done: "✔", cancelled: "✖" } as const;

export function fmtTasks(all: boolean): string {
  if (sessionKey == null) return "台账未初始化";
  const rows = listTasks(null, all);
  if (!rows.length) return all ? "无任务" : "无进行中/排队任务";
  const groups = new Map<string, TaskRow[]>();
  for (const t of rows) {
    const k = projName(t.project_id);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(t);
  }
  const out: string[] = [];
  for (const [g, list] of groups) {
    out.push(`[${g}]`);
    for (const t of list) {
      const steps = parseSteps(t.steps);
      const age = t.status === "active" || t.status === "queued" ? ` (${ageDays(t)}d 未动)` : "";
      out.push(`  ${MARK[t.status as keyof typeof MARK] ?? "·"} T${t.id} ${t.title}${age}${t.goal ? `\n    目标: ${t.goal}` : ""}${steps.length ? "\n" + fmt(steps) : ""}`);
    }
  }
  return out.join("\n");
}

export function fmtSessions(): string {
  if (sessionKey == null) return "台账未初始化";
  const rows = getTasksDb()
    .prepare("SELECT s.session_key, s.summary, s.started_at, s.ended_at, p.slug FROM sessions s LEFT JOIN projects p ON p.id = s.project_id ORDER BY s.started_at DESC LIMIT 20")
    .all() as { session_key: string; summary: string | null; started_at: string; ended_at: string | null; slug: string | null }[];
  return rows.length
    ? rows.map((r) => `[${localDate(r.started_at)} ${localTime(r.started_at)}→${r.ended_at ? localTime(r.ended_at) : "…"}] ${r.summary ?? "(未结账)"}${r.slug ? ` {${r.slug}}` : ""}`).join("\n")
    : "无会话记录";
}

/** 项目列表: 名 [kind] — 描述 (别名…) 路径数 · 任务数 · 本地日期 */
export function fmtProjects(): string {
  const d = getTasksDb();
  const rows = listProjects();
  if (!rows.length) return "无项目";
  return rows.map((r) => {
    const n = (d.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id = ? AND status IN ('active','queued')").get(r.id) as { c: number }).c;
    const total = (d.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id = ?").get(r.id) as { c: number }).c;
    return `${r.slug} [${r.kind}] — ${r.description || "(无描述)"}${r.aliases.length ? ` (别名: ${r.aliases.join(", ")})` : ""} · 任务 ${n}/${total} · ${r.paths.length} 路径 · ${r.last_active_at ? localDate(r.last_active_at) : "?"}`;
  }).join("\n");
}

// ---------- 会话摘要检索(找东西的索引入口: summary 命中 → jsonl 路径直翻, 不扫目录) ----------

/** pi 会话目录与 cwd 编码规则(实测: /Users/a/b → --Users-a-b--, C:\Users\x → --C--Users-x--) */
export { sessionJsonlPath };

export interface SessionHit {
  slug: string; cwd: string; sessionKey: string; summary: string; startedAt: string;
  jsonl: string | null; // 拼出且存在才给, 否则 null
}

/** 关键词搜会话摘要(全库; 排除'(异常结束)'占位), 返回会话定位与 jsonl 绝对路径。T213: sessions.project_id 可空, 项目名可为空 */
export function searchSessions(kw: string): SessionHit[] {
  const rows = getTasksDb().prepare(
    `SELECT s.session_key AS k, s.summary AS sm, s.started_at AS st, p.slug AS slug, COALESCE(s.cwd, p.cwd) AS cwd
     FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.session_key NOT LIKE 'zcode:%' AND (s.summary LIKE ? OR s.handoff LIKE ? OR s.artifacts LIKE ?) AND s.summary != '(异常结束)'
     ORDER BY s.started_at DESC LIMIT 20`,
  ).all(`%${kw}%`, `%${kw}%`, `%${kw}%`) as { k: string; sm: string; st: string; slug: string | null; cwd: string | null }[];
  return rows.map((r) => {
    const p = r.cwd ? sessionJsonlPath(r.cwd, r.k) : null;
    return { slug: r.slug ?? "", cwd: r.cwd ?? "", sessionKey: r.k, summary: r.sm, startedAt: r.st, jsonl: p && existsSync(p) ? p : null };
  });
}
