/**
 * carliber-memory DB — lessons.db + facts.db 封装
 * 目录 ~/.local/state/carliber-memory/, 表结构见项目 DESIGN.md §1
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_DIR = join(homedir(), ".local", "state", "carliber-memory");
const LESSONS_PATH = join(STATE_DIR, "lessons.db");
const FACTS_PATH = join(STATE_DIR, "facts.db");

let lessonsDb: DatabaseSync | null = null;
let factsDb: DatabaseSync | null = null;

function open(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA busy_timeout=5000");
  return db;
}

export function getLessonsDb(): DatabaseSync {
  if (!lessonsDb) {
    mkdirSync(STATE_DIR, { recursive: true });
    lessonsDb = open(LESSONS_PATH);
  }
  return lessonsDb;
}

export function getFactsDb(): DatabaseSync {
  if (!factsDb) {
    mkdirSync(STATE_DIR, { recursive: true });
    factsDb = open(FACTS_PATH);
    try { factsDb.exec("ALTER TABLE facts ADD COLUMN supersedes_of TEXT"); } catch { /* 列已存在 */ } // conflict/update 组关联(旧库迁移)
  }
  return factsDb;
}

export function now(): string {
  return new Date().toISOString();
}

// ---------- lessons ----------

export interface ArgsRegexDetector { type: "argsRegex"; tools: string[]; pattern: string }
export interface BuiltinDetector {
  type: "builtin";
  name: "edit-before-read" | "consecutive-edit" | "analysis-then-edit" | "no-task-ledger";
}
export type Detector = ArgsRegexDetector | BuiltinDetector | null;

export interface Lesson {
  id: string;
  title: string;
  advice: string | null;
  severity: string;
  detector: Detector;
  status: string;
  origin: string | null;
  scope: string;
  counters: { hit: number; failure: number; recall: number };
  last_failure_at: string | null;
}

function rowToLesson(r: Record<string, unknown>): Lesson {
  let detector: Detector = null;
  try { detector = r.detector_json ? JSON.parse(String(r.detector_json)) as Detector : null; } catch { detector = null; }
  let counters = { hit: 0, failure: 0, recall: 0 };
  try { counters = { ...counters, ...JSON.parse(String(r.counters_json ?? "{}")) }; } catch { /* 保留默认 */ }
  return {
    id: String(r.id), title: String(r.title), advice: r.advice ? String(r.advice) : null,
    severity: String(r.severity ?? "medium"), detector, status: String(r.status),
    origin: r.origin ? String(r.origin) : null, scope: String(r.scope),
    counters, last_failure_at: r.last_failure_at ? String(r.last_failure_at) : null,
  };
}

/** status=active 且 scope 命中(global 或当前项目) */
export function listActiveLessons(scope: string): Lesson[] {
  return (getLessonsDb()
    .prepare("SELECT * FROM lessons WHERE status = 'active' AND scope IN ('global', ?) ORDER BY id")
    .all(scope) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

export function listLessonsByStatus(status: string): Lesson[] {
  return (getLessonsDb()
    .prepare("SELECT * FROM lessons WHERE status = ? ORDER BY id")
    .all(status) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

export function getLesson(id: string): Lesson | undefined {
  const r = getLessonsDb().prepare("SELECT * FROM lessons WHERE id = ?").get(id) as unknown as Record<string, unknown> | undefined;
  return r ? rowToLesson(r) : undefined;
}

export function setLessonStatus(id: string, status: string): void {
  getLessonsDb().prepare("UPDATE lessons SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), id);
}

/** counters 计数 +1(field ∈ hit|failure|recall); failure 另记 last_failure_at */
export function bumpLessonCounter(id: string, field: "hit" | "failure" | "recall"): void {
  const l = getLesson(id);
  if (!l) return;
  l.counters[field] = (l.counters[field] ?? 0) + 1;
  const sql = field === "failure"
    ? "UPDATE lessons SET counters_json = ?, last_failure_at = ?, updated_at = ? WHERE id = ?"
    : "UPDATE lessons SET counters_json = ?, updated_at = ? WHERE id = ?";
  const args = field === "failure"
    ? [JSON.stringify(l.counters), now(), now(), id]
    : [JSON.stringify(l.counters), now(), id];
  getLessonsDb().prepare(sql).run(...(args as [string, string, string] | [string, string, string, string]));
}

// ---------- facts ----------

export interface Fact {
  id: string; content: string; tags: string | null; valid_until: string | null;
  scope: string; status: string; origin: string | null;
  counters: { recall: number }; created_at: string;
}

function rowToFact(r: Record<string, unknown>): Fact {
  let recall = 0;
  try { recall = Number(JSON.parse(String(r.counters_json ?? "{}")).recall ?? 0); } catch { /* 默认 0 */ }
  return {
    id: String(r.id), content: String(r.content), tags: r.tags ? String(r.tags) : null,
    valid_until: r.valid_until ? String(r.valid_until) : null, scope: String(r.scope),
    status: String(r.status), origin: r.origin ? String(r.origin) : null,
    counters: { recall }, created_at: String(r.created_at),
  };
}

/** 装载: status=active + scope 命中 + 未过期 */
export function factsForLoad(scope: string): Fact[] {
  const rows = getFactsDb()
    .prepare("SELECT * FROM facts WHERE status = 'active' AND scope IN ('global', ?) ORDER BY created_at")
    .all(scope) as unknown as Record<string, unknown>[];
  const n = now();
  return rows.map(rowToFact).filter((f) => !f.valid_until || f.valid_until > n);
}

export function searchFacts(kw: string): Fact[] {
  return (getFactsDb()
    .prepare("SELECT * FROM facts WHERE content LIKE ? ORDER BY scope, created_at")
    .all(`%${kw}%`) as unknown as Record<string, unknown>[]).map(rowToFact);
}

export function searchLessons(kw: string): Lesson[] {
  return (getLessonsDb()
    .prepare("SELECT * FROM lessons WHERE (id LIKE ? OR title LIKE ? OR advice LIKE ?) ORDER BY id")
    .all(`%${kw}%`, `%${kw}%`, `%${kw}%`) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

function bumpFactRecall(id: string): void {
  const db = getFactsDb();
  const r = db.prepare("SELECT counters_json FROM facts WHERE id = ?").get(id) as { counters_json: string | null } | undefined;
  if (!r) return;
  let c: Record<string, number> = {};
  try { c = JSON.parse(r.counters_json ?? "{}"); } catch { /* 默认空 */ }
  c.recall = (c.recall ?? 0) + 1;
  db.prepare("UPDATE facts SET counters_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(c), now(), id);
}

/**
 * retain 直写路径(§2.7①): 本地子串级去重 — 完全相同/一方完全包含 → 旧条 recall++ 不新建;
 * 语义级去重留给周期梳理(③)与任务末沉淀拨号
 */
export function retainFact(content: string, tags: string | null, scope: string, validUntil: string | null): { status: "created"; id: string } | { status: "dup"; id: string } {
  const db = getFactsDb();
  // 去重池 = global+当前 scope 的未过期 active(过期条目已失效, 同文新建是合法更新)
  const existing = factsForLoad(scope);
  const c = content.trim();
  for (const f of existing) {
    const old = f.content.trim();
    if (old === c || old.includes(c) || c.includes(old)) {
      bumpFactRecall(f.id);
      return { status: "dup", id: f.id };
    }
  }
  const id = `f:${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(
    "INSERT INTO facts(id, content, tags, valid_until, scope, status, origin, counters_json, created_at, updated_at) VALUES (?,?,?,?,?,'active','retain','{\"recall\":0}',?,?)",
  ).run(id, c, tags, validUntil, scope, now(), now());
  return { status: "created", id };
}

export function archiveFact(id: string): boolean {
  const r = getFactsDb().prepare("UPDATE facts SET status = 'archived', updated_at = ? WHERE id = ? AND status = 'active'").run(now(), id);
  return Number(r.changes) > 0;
}

// ---------- 沉淀拨号落地(§2.7① / §3 任务末) ----------

/** 沉淀候选直接落库(new/update/conflict 三动作; 子串去重先兜底) */
export function settleFact(
  content: string,
  tags: string | null,
  scope: string,
  action: "new" | "update" | "conflict",
  supersedesId?: string,
): { status: "created" | "dup" | "superseded" | "conflict" | "rejected"; id?: string; note?: string } {
  const c = content.trim();
  if (!c) return { status: "rejected" };
  // 重复: 本地去重兜底(拨号判过再加一道)
  for (const f of factsForLoad(scope)) {
    const old = f.content.trim();
    if (old === c || old.includes(c) || c.includes(old)) {
      bumpFactRecall(f.id);
      return { status: "dup", id: f.id };
    }
  }
  const id = `f:${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const db = getFactsDb();
  const insertSettle = (status: string, supersedesOf: string | null) =>
    db.prepare("INSERT INTO facts(id, content, tags, valid_until, scope, status, origin, counters_json, created_at, updated_at, supersedes_of) VALUES (?,?,?,NULL,?,?, 'settle','{\"recall\":0}',?,?,?)")
      .run(id, c, tags, scope, status, now(), now(), supersedesOf);
  if (action === "update" && supersedesId) {
    db.exec("BEGIN"); // 两步写原子: 防中断致旧条已退装载而新条未落库
    try {
      const r = db.prepare("UPDATE facts SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'").run(now(), supersedesId);
      if (Number(r.changes) === 0) { db.exec("ROLLBACK"); return { status: "rejected", note: `supersedes 目标 ${supersedesId} 非 active` }; }
      insertSettle("active", supersedesId);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    return { status: "superseded", id };
  }
  if (action === "conflict" && supersedesId) {
    // 双条 conflict 并存, 退出装载, 待 /memory resolve 拍板(新条 supersedes_of 记录对立旧条, 裁决按组)
    db.exec("BEGIN");
    try {
      const r = db.prepare("UPDATE facts SET status = 'conflict', updated_at = ? WHERE id = ? AND status = 'active'").run(now(), supersedesId);
      if (Number(r.changes) === 0) { db.exec("ROLLBACK"); return { status: "rejected", note: `conflict 目标 ${supersedesId} 非 active` }; }
      insertSettle("conflict", supersedesId);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    return { status: "conflict", id };
  }
  insertSettle("active", null);
  return { status: "created", id };
}

/** 裁决 conflict: keepId→active; 仅同组对立条(keep 指向的旧条/指向 keep 的新条)→archived, 不碰其他组 */
export function resolveConflict(keepId: string): { resolved: number } | { error: string } {
  const db = getFactsDb();
  const keep = db.prepare("SELECT id, supersedes_of FROM facts WHERE id = ? AND status = 'conflict'").get(keepId) as { id: string; supersedes_of: string | null } | undefined;
  if (!keep) return { error: `无 conflict 事实 ${keepId}` };
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE facts SET status = 'active', updated_at = ? WHERE id = ?").run(now(), keepId);
    const r = db.prepare(
      "UPDATE facts SET status = 'archived', updated_at = ? WHERE status = 'conflict' AND (id = ? OR supersedes_of = ?)",
    ).run(now(), keep.supersedes_of, keepId);
    db.exec("COMMIT");
    return { resolved: 1 + Number(r.changes) };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function listConflicts(scope: string): Fact[] {
  return (getFactsDb()
    .prepare("SELECT * FROM facts WHERE status = 'conflict' AND scope IN (?, 'global') ORDER BY created_at")
    .all(scope) as unknown as Record<string, unknown>[]).map(rowToFact);
}

/** 周期梳理(§2.7③): 自动应用 + 审计 + 快照(保留近 5 份) */
export function applyConsolidation(ops: Array<{ op: string; ids?: string[]; merged?: string; tags?: string | null }>, scope: string, model: string): { applied: number; summary: string } {
  const db = getFactsDb();
  let applied = 0;
  const parts: string[] = [];
  for (const o of ops.slice(0, 50)) {
    if (o.op === "merge" && o.ids && o.ids.length >= 2 && o.merged) {
      const keep = o.ids.find((id) => db.prepare("SELECT id FROM facts WHERE id = ? AND status = 'active'").get(id));
      if (!keep) continue;
      const others = o.ids.filter((i) => i !== keep);
      db.prepare(`UPDATE facts SET status = 'archived', updated_at = ? WHERE id IN (${others.map(() => "?").join(",")})`).run(now(), ...others);
      db.prepare("UPDATE facts SET content = ?, updated_at = ? WHERE id = ?").run(o.merged.trim(), now(), keep);
      applied++; parts.push(`合并${o.ids.length}条`);
    } else if (o.op === "supersede" && o.ids && o.ids.length === 2) {
      const [oldId] = o.ids;
      const r = db.prepare("UPDATE facts SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'").run(now(), oldId);
      if (Number(r.changes)) { applied++; parts.push("替代1条"); }
    } else if (o.op === "expire" && o.ids) {
      const ph = o.ids.map(() => "?").join(",");
      const r = db.prepare(`UPDATE facts SET status = 'expired', updated_at = ? WHERE id IN (${ph}) AND status = 'active'`).run(now(), ...o.ids);
      applied += Number(r.changes); if (Number(r.changes)) parts.push(`过期${Number(r.changes)}条`);
    }
  }
  db.prepare("INSERT INTO consolidation_log(ts, scope, ops_json, model, stats_json) VALUES (?,?,?,?,?)")
    .run(now(), scope, JSON.stringify(ops), model, JSON.stringify({ applied }));
  // 快照
  try {
    const dir = join(STATE_DIR, "backups");
    mkdirSync(dir, { recursive: true });
    const dump = db.prepare("SELECT * FROM facts ORDER BY id").all();
    writeFileSync(join(dir, `facts-${now().replace(/[-:TZ.]/g, "").slice(0, 14)}.jsonl`), dump.map((r) => JSON.stringify(r)).join("\n"));
    const snaps = readdirSync(dir).filter((f) => f.startsWith("facts-")).sort();
    while (snaps.length > 5) unlinkSync(join(dir, snaps.shift() as string));
  } catch { /* 快照失败不阻断梳理 */ }
  return { applied, summary: parts.join(" ") || "无变更" };
}

// ---------- advisor drafts(M3 写管线) ----------

/** keywords → argsRegex detector JSON(转义 alternation, 规则段本地命中); 无有效词 → null 走语义层 */
export function buildDetectorJson(keywords: unknown): string | null {
  const kws = (Array.isArray(keywords) ? keywords : [])
    .filter((k) => typeof k === "string" && k.trim().length >= 2).slice(0, 6);
  return kws.length
    ? JSON.stringify({ type: "argsRegex", tools: ["bash", "edit", "write"], pattern: kws.map((k) => k.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") })
    : null;
}

/** advisor 起草教训 → pending(必审批); severity 上限 high(无 critical 起草权), origin=advisor */
export function insertLessonDraft(title: string, advice: string, severity: string, scope: string, detectorJson: string | null = null): string {
  const sev = ["low", "medium", "high"].includes(severity) ? severity : "medium";
  const id = `l:draft-${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 5)}`;
  getLessonsDb()
    .prepare("INSERT INTO lessons(id, title, advice, severity, detector_json, status, origin, scope, counters_json, created_at, updated_at) VALUES (?,?,?,?,?,'pending','advisor',?,'{\"hit\":0,\"failure\":0,\"recall\":0}',?,?)")
    .run(id, title, advice, sev, detectorJson, scope, now(), now());
  return id;
}

/** 犯错事件审计行(counters.field=failure 时同步写) */
export function writeFailureLog(project: string, lessonId: string | null, cluster: string | null, evidence: string): void {
  getLessonsDb()
    .prepare("INSERT INTO failure_log(ts, project, lesson_id, cluster, evidence) VALUES (?,?,?,?,?)")
    .run(now(), project, lessonId, cluster, evidence);
}

// ---------- diary ----------

export interface DiaryRow { id: number; ts: string; task_id: string | null; scope: string | null; title: string | null; outcome: string | null; status: string | null }

export function writeDiary(taskId: string | null, scope: string, title: string, outcome: string | null, status: string): void {
  getFactsDb()
    .prepare("INSERT INTO diary(ts, task_id, scope, title, outcome, status) VALUES (?,?,?,?,?,?)")
    .run(now(), taskId, scope, title, outcome, status);
}

export function diarySince(scope: string, days: number): DiaryRow[] {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  return getFactsDb()
    .prepare("SELECT * FROM diary WHERE scope = ? AND ts >= ? ORDER BY ts DESC")
    .all(scope, since) as unknown as DiaryRow[];
}

/** 沉淀拨号回写: 补最近一条该任务流水的 outcome */
export function updateDiaryOutcome(taskId: string, outcome: string): void {
  getFactsDb()
    .prepare("UPDATE diary SET outcome = ? WHERE id = (SELECT id FROM diary WHERE task_id = ? ORDER BY id DESC LIMIT 1)")
    .run(outcome.slice(0, 80), taskId);
}

export function stats(): Record<string, unknown> {
  const l = getLessonsDb();
  const f = getFactsDb();
  const lessons = (l.prepare("SELECT status, COUNT(*) n FROM lessons GROUP BY status").all() as { status: string; n: number }[]);
  const facts = (f.prepare("SELECT status, COUNT(*) n FROM facts GROUP BY status").all() as { status: string; n: number }[]);
  const sev = (l.prepare("SELECT severity, COUNT(*) n FROM lessons WHERE status = 'active' GROUP BY severity").all() as { severity: string; n: number }[]);
  const hits = l.prepare("SELECT COALESCE(SUM(json_extract(counters_json,'$.hit')),0) n FROM lessons").get() as { n: number };
  const fails = l.prepare("SELECT COALESCE(SUM(json_extract(counters_json,'$.failure')),0) n FROM lessons").get() as { n: number };
  const recall = f.prepare("SELECT COALESCE(SUM(json_extract(counters_json,'$.recall')),0) n FROM facts").get() as { n: number };
  return {
    lessons: { byStatus: Object.fromEntries(lessons.map((r) => [r.status, r.n])), activeBySeverity: Object.fromEntries(sev.map((r) => [r.severity, r.n])) },
    facts: { byStatus: Object.fromEntries(facts.map((r) => [r.status, r.n])) },
    counters: { lessonHit: hits.n, lessonFailure: fails.n, factRecall: recall.n },
  };
}
