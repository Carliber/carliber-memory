/**
 * store.ts — 教训存储与生命周期(lessons-v5 §3/§4/§5/§6; 2026-12-16 整体重写, 三宿主共用)
 *
 * 职责: 表/行模型 · 查询 · 入库门禁 · 分流 · 常驻 FIFO · 注入配额 · 攒账 · 日志
 * 不管: 匹配(detector.ts) · 拨号(advisor.ts) · 注入节流(inject.ts)
 *
 * 落库唯一入口 insertLessonDraft(): 门禁不过 → 不落库(gate_log 留痕); 过 → 按 resolveDraftStatus 定 status
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_DIR = process.env.CARLIBER_STATE_DIR ?? join(homedir(), ".local", "state", "carliber-memory");
const LESSONS_PATH = join(STATE_DIR, "lessons.db");

let lessonsDb: DatabaseSync | null = null;

export function getLessonsDb(): DatabaseSync {
  if (!lessonsDb) {
    mkdirSync(STATE_DIR, { recursive: true });
    lessonsDb = new DatabaseSync(LESSONS_PATH);
    lessonsDb.exec("PRAGMA journal_mode=WAL");
    lessonsDb.exec("PRAGMA busy_timeout=5000");
    migrate();
  }
  return lessonsDb;
}

export function now(): string { return new Date().toISOString(); }

/** 增量迁移: 只 ADD COLUMN/CREATE IF NOT EXISTS(幂等), 不改既有列; 既有表(reminder_log/call_log)沿用原 schema */
function migrate(): void {
  const db = lessonsDb!;
  db.exec(`CREATE TABLE IF NOT EXISTS lessons (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, advice TEXT,
    severity TEXT DEFAULT 'medium', detector_json TEXT, status TEXT NOT NULL, origin TEXT,
    scope TEXT NOT NULL, counters_json TEXT, last_failure_at TEXT,
    created_at TEXT, updated_at TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS failure_log (
    id INTEGER PRIMARY KEY, ts TEXT, project TEXT, lesson_id TEXT, cluster TEXT, evidence TEXT)`);
  db.exec("CREATE TABLE IF NOT EXISTS reminder_log (id INTEGER PRIMARY KEY, ts TEXT, session TEXT, project TEXT, level TEXT, source TEXT, kind TEXT, lesson_id TEXT, trigger_txt TEXT, text TEXT, feedback TEXT, feedback_at TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS call_log (id INTEGER PRIMARY KEY, ts TEXT, kind TEXT, ok INTEGER, ms INTEGER, detail TEXT, error TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS gate_log (id INTEGER PRIMARY KEY, ts TEXT, title TEXT, reason TEXT, scope TEXT)");
  for (const col of ["resident INTEGER DEFAULT 0", "critical_candidate INTEGER DEFAULT 0", "updated_at TEXT"]) {
    try { db.exec(`ALTER TABLE lessons ADD COLUMN ${col}`); } catch { /* 已存在 */ }
  }
}

// ---------- 行模型 ----------

export interface ArgsRegexDetector { type: "argsRegex"; tools: string[]; pattern: string }
export type BuiltinName = "edit-before-read" | "consecutive-edit" | "analysis-then-edit" | "no-task-ledger";
export interface BuiltinDetector { type: "builtin"; name: BuiltinName }
export type Detector = ArgsRegexDetector | BuiltinDetector | null;

export type Severity = "critical" | "high" | "medium" | "low";
export type LessonStatus = "pending" | "active" | "archived";

export interface Lesson {
  id: string; title: string; advice: string | null;
  severity: Severity; detector: Detector; status: LessonStatus;
  origin: string | null; scope: string;
  counters: { hit: number; failure: number; recall: number };
  last_failure_at: string | null; created_at: string; updated_at: string;
  resident: boolean; criticalCandidate: boolean;
}

const SEVS: Severity[] = ["critical", "high", "medium", "low"];
export function toSeverity(s: unknown): Severity { return SEVS.includes(s as Severity) ? (s as Severity) : "medium"; }

function rowToLesson(r: Record<string, unknown>): Lesson {
  let detector: Detector = null;
  try { detector = r.detector_json ? JSON.parse(String(r.detector_json)) as Detector : null; } catch { detector = null; }
  let counters = { hit: 0, failure: 0, recall: 0 };
  try { counters = { ...counters, ...JSON.parse(String(r.counters_json ?? "{}")) }; } catch { /* 保留默认 */ }
  return {
    id: String(r.id), title: String(r.title), advice: r.advice ? String(r.advice) : null,
    severity: toSeverity(r.severity), detector, status: String(r.status) as LessonStatus,
    origin: r.origin ? String(r.origin) : null, scope: String(r.scope),
    counters, last_failure_at: r.last_failure_at ? String(r.last_failure_at) : null,
    created_at: String(r.created_at ?? ""), updated_at: String(r.updated_at ?? r.created_at ?? ""),
    resident: !!r.resident, criticalCandidate: !!r.critical_candidate,
  };
}

function all(sql: string, ...params: unknown[]): Lesson[] {
  return (getLessonsDb().prepare(sql).all(...params) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

// ---------- 查询 ----------

/** ④ 判别池 / ③ 匹配池: active + scope 命中 */
export function listActiveLessons(scope: string): Lesson[] {
  return all("SELECT * FROM lessons WHERE status = 'active' AND scope IN ('global', ?) ORDER BY id", scope);
}
export function listLessonsByStatus(status: LessonStatus): Lesson[] {
  return all("SELECT * FROM lessons WHERE status = ? ORDER BY id", status);
}
export function getLesson(id: string): Lesson | undefined {
  const r = getLessonsDb().prepare("SELECT * FROM lessons WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return r ? rowToLesson(r) : undefined;
}
export function searchLessons(kw: string): Lesson[] {
  return all("SELECT * FROM lessons WHERE (title LIKE ? OR advice LIKE ?) AND status != 'archived' ORDER BY status, id", `%${kw}%`, `%${kw}%`);
}

/** ② 索引: severity 维度与 detector 型正交 — critical/high(任何 scope) + 本项目; 常驻/休眠不重复列 */
export function listIndexLessons(scope: string, limit = 15): { list: Lesson[]; overflow: number } {
  const sevRank = "CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END";
  const rows = all(
    `SELECT * FROM lessons WHERE status = 'active' AND resident = 0
       AND (severity IN ('critical','high') OR scope = ?)
     ORDER BY ${sevRank}, updated_at DESC`, scope,
  ).filter((l) => !isLessonDormant(l));
  return { list: rows.slice(0, limit), overflow: rows.length - Math.min(rows.length, limit) };
}

// ---------- 常驻(① 通道) + 休眠 ----------

export const RESIDENT_LIMIT = 12;
export function listResidentLessons(scope: string): Lesson[] {
  return all(
    "SELECT * FROM lessons WHERE status = 'active' AND resident = 1 AND scope IN ('global', ?) ORDER BY updated_at DESC LIMIT ?",
    scope, RESIDENT_LIMIT,
  );
}
/** 钉入常驻; 超 RESIDENT_LIMIT → 解钉 updated_at 最老的一条(钉新顶旧), 返回被挤掉的 id */
export function setLessonResident(id: string, resident: boolean): string | null {
  const db = getLessonsDb();
  db.prepare("UPDATE lessons SET resident = ?, updated_at = ? WHERE id = ?").run(resident ? 1 : 0, now(), id);
  if (!resident) return null;
  const row = db.prepare("SELECT scope FROM lessons WHERE id = ?").get(id) as { scope: string } | undefined;
  if (!row) return null;
  const allRes = db.prepare(
    "SELECT id FROM lessons WHERE status = 'active' AND resident = 1 AND scope IN ('global', ?) ORDER BY updated_at DESC, rowid DESC",
  ).all(row.scope) as Array<{ id: string }>;
  let evicted: string | null = null;
  for (const x of allRes.slice(RESIDENT_LIMIT)) {
    db.prepare("UPDATE lessons SET resident = 0 WHERE id = ?").run(x.id);
    evicted = x.id;
  }
  return evicted;
}

export const DORMANT_MIN_HITS = 20;
export const DORMANT_QUIET_DAYS = 30;
/** 休眠只裁 ② 索引; ③ 命中 / 硬闸 / ④ 判别池全不受影响 */
export function isLessonDormant(l: Lesson): boolean {
  if (l.severity === "critical") return false;
  if ((l.counters.hit ?? 0) < DORMANT_MIN_HITS || (l.counters.failure ?? 0) !== 0) return false;
  const anchor = l.last_failure_at || l.created_at;
  return !!anchor && Date.now() - Date.parse(anchor) >= DORMANT_QUIET_DAYS * 86_400_000;
}

// ---------- 状态与计数 ----------

export function setLessonStatus(id: string, status: LessonStatus): void {
  const db = getLessonsDb();
  db.prepare("UPDATE lessons SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), id);
  if (status === "active") {
    // 批准即升格: critical_candidate 的 high → critical(硬闸生效)
    db.prepare("UPDATE lessons SET severity = 'critical' WHERE id = ? AND critical_candidate = 1 AND severity = 'high'").run(id);
  }
}
export function bumpLessonCounter(id: string, field: "hit" | "failure" | "recall"): void {
  const db = getLessonsDb();
  const r = db.prepare("SELECT counters_json FROM lessons WHERE id = ?").get(id) as { counters_json: string } | undefined;
  if (!r) return;
  let c = { hit: 0, failure: 0, recall: 0 };
  try { c = { ...c, ...JSON.parse(r.counters_json ?? "{}") }; } catch { /* 保留默认 */ }
  c[field]++;
  const fail = field === "failure" ? ", last_failure_at = ?" : "";
  db.prepare(`UPDATE lessons SET counters_json = ?${fail} WHERE id = ?`).run(JSON.stringify(c), ...(field === "failure" ? [now(), id] : [id]));
}
export function writeFailureLog(project: string, lessonId: string | null, cluster: string | null, evidence: string): void {
  getLessonsDb().prepare("INSERT INTO failure_log(ts, project, lesson_id, cluster, evidence) VALUES (?,?,?,?,?)").run(now(), project, lessonId, cluster, evidence);
}

// ---------- 注入配额(§5): 命中计数≠注入 ----------

export function injectionQuota(severity: Severity): number {
  if (severity === "critical") return Infinity;
  if (severity === "high") return 3;
  if (severity === "medium") return 2;
  return 1;
}

// ---------- 攒账(§6) ----------

export interface PendingBrief { id: string; title: string; severity: Severity; ageHours: number }
export const PENDING_REPORT_COUNT = 5;
export const PENDING_REPORT_AGE_H = 24;
export function listPendingBrief(scope: string): PendingBrief[] {
  const rows = getLessonsDb().prepare(
    "SELECT id, title, severity, created_at FROM lessons WHERE status = 'pending' AND scope IN (?, 'global') ORDER BY created_at",
  ).all(scope) as unknown as Array<{ id: string; title: string; severity: string; created_at: string }>;
  return rows.map((r) => ({
    id: r.id, title: r.title, severity: toSeverity(r.severity),
    ageHours: r.created_at ? Math.floor((Date.now() - Date.parse(r.created_at)) / 3_600_000) : 0,
  }));
}
export function pendingReportDue(brief: PendingBrief[]): boolean {
  return brief.length >= PENDING_REPORT_COUNT || brief.some((b) => b.ageHours >= PENDING_REPORT_AGE_H);
}

// ---------- detector 构造与门禁(§3) ----------

/** keywords → argsRegex detector; 无有效词 → null(语义层) */
export function buildDetectorJson(keywords: unknown): string | null {
  const kws = (Array.isArray(keywords) ? keywords : [])
    .filter((k) => typeof k === "string" && k.trim().length >= 2).slice(0, 6);
  return kws.length
    ? JSON.stringify({ type: "argsRegex", tools: ["bash", "edit", "write"], pattern: kws.map((k) => k.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") })
    : null;
}

/** 裸泛词: alternation 整项等于高频日常词 → 会误触海量调用 */
const VAGUE_TOKENS = new Set([
  "write", "read", "edit", "file", "backup", "data", "tmp", "test", "cp", "ssh", "rm", "python3", "python",
  "grep", "find", "ls", "cat", "mv", "mkdir", "touch", "原型", "大屏", "透明", "待拍板",
]);
export function isVaguePattern(detectorJson: string | null): boolean {
  if (!detectorJson) return false;
  try {
    const pat = JSON.parse(detectorJson)?.pattern;
    if (typeof pat !== "string" || !pat) return false;
    return pat.split("|").map((s) => s.trim()).some((tok) => VAGUE_TOKENS.has(tok));
  } catch { return false; }
}

/** 不可逆操作族: high + 命中 → critical_candidate, 人审批准即升 critical 进硬闸 */
export const IRREVERSIBLE_RE = /rm -rf|svn delete|git rm|git push|drop table|truncate|delete from|update \w+ set|pkill|kill -9|redis-cli (del|flush)|truncate|format|mkfs|dd if=/i;

const BUILTIN_NAMES: BuiltinName[] = ["edit-before-read", "consecutive-edit", "analysis-then-edit", "no-task-ledger"];
function normalizePattern(det: string | null): string | null {
  try {
    const d = JSON.parse(det ?? "null") as { pattern?: string } | null;
    return d?.pattern ? d.pattern.split("|").map((s) => s.trim()).sort().join("|") : null;
  } catch { return null; }
}
function bigrams(s: string): Set<string> {
  const t = s.replace(/[\s\p{P}]/gu, "");
  const o = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) o.add(t.slice(i, i + 2));
  return o;
}

export type GateVerdict = { ok: true } | { ok: false; reason: string };

/**
 * 入库门禁(advisor 起草必过; 用户令写免):
 *  ① detector 合法 ② 非裸泛词 ③ advice 可执行(非空 ≤3 行) ④ 查重(同 pattern / 标题 Jaccard≥0.6 / 近 24h 同 scope 同级)
 */
export function lessonGate(title: string, advice: string, detectorJson: string | null, scope: string, severity: Severity): GateVerdict {
  if (detectorJson) {
    let d: { type?: string; pattern?: string; name?: string } | null = null;
    try { d = JSON.parse(detectorJson); } catch { return { ok: false, reason: "detector_json 非法 JSON" }; }
    if (d?.type === "argsRegex") {
      const pat = d.pattern;
      if (typeof pat !== "string" || !pat.trim()) return { ok: false, reason: "argsRegex pattern 为空(永不触发的死条)" };
      try { new RegExp(pat); } catch (e) { return { ok: false, reason: `pattern 不可编译: ${String(e).slice(0, 60)}` }; }
      if (isVaguePattern(detectorJson)) return { ok: false, reason: `pattern 含裸泛词, 请精确化(加参数/后缀): ${pat}` };
    } else if (d?.type === "builtin") {
      if (!BUILTIN_NAMES.includes(d.name as BuiltinName)) return { ok: false, reason: `builtin 名不在白名单: ${d.name}` };
    } else {
      return { ok: false, reason: `detector type 未知: ${d?.type}` };
    }
  }
  const lines = (advice ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return { ok: false, reason: "advice 为空" };
  if (lines.length > 3) return { ok: false, reason: `advice ${lines.length} 行 > 3 行(须是可执行指令非叙述)` };

  const db = getLessonsDb();
  const rows = db.prepare("SELECT id, title, detector_json, severity, created_at FROM lessons WHERE status IN ('pending','active') AND scope IN (?, 'global')")
    .all(scope) as unknown as Array<{ id: string; title: string; detector_json: string | null; severity: string; created_at: string }>;
  const pat = normalizePattern(detectorJson);
  const bg = bigrams(title);
  const dayAgo = Date.now() - 86_400_000;
  for (const r of rows) {
    if (pat && normalizePattern(r.detector_json) === pat) return { ok: false, reason: `与已有教训同 pattern: ${r.id}` };
    const ob = bigrams(r.title);
    let inter = 0;
    for (const g of bg) if (ob.has(g)) inter++;
    if (inter && inter / (bg.size + ob.size - inter) >= 0.6) return { ok: false, reason: `与已有教训标题近似: ${r.id}` };
    if (r.created_at && Date.parse(r.created_at) >= dayAgo && r.severity === severity && !detectorJson && !r.detector_json) {
      return { ok: false, reason: `近 24h 同 scope 同级语义层教训已存在, 请合并: ${r.id}` };
    }
  }
  return { ok: true };
}

/** 门禁留痕(不占教训库; /memory stats 看 advisor 起草质量) */
export function writeGateLog(title: string, reason: string, scope: string): void {
  getLessonsDb().prepare("INSERT INTO gate_log(ts, title, reason, scope) VALUES (?,?,?,?)").run(now(), title.slice(0, 80), reason.slice(0, 200), scope);
}

// ---------- 分流(§4)与落库 ----------

/** 需人审仅两类: high 危 / 语义层无 detector; 其余自生效。用户令写直接 active */
export function resolveDraftStatus(severity: Severity, detectorJson: string | null, origin: "advisor" | "user"): LessonStatus {
  if (origin === "user") return "active";
  if (severity === "high" || severity === "critical") return "pending";
  if (!detectorJson) return "pending";
  return "active";
}

export type InsertResult =
  | { ok: true; id: string; status: LessonStatus }
  | { ok: false; reason: string };

/** 落库唯一入口: advisor 起草过门禁 → 分流; 用户令写免门禁直接 active */
export function insertLessonDraft(title: string, advice: string, severity: string, scope: string, detectorJson: string | null = null, origin: "advisor" | "user" = "advisor"): InsertResult {
  const sev = toSeverity(severity);
  if (origin === "advisor") {
    const gate = lessonGate(title, advice, detectorJson, scope, sev);
    if (!gate.ok) { writeGateLog(title, gate.reason, scope); return { ok: false, reason: gate.reason }; }
  }
  const id = `l:draft-${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 5)}`;
  const status = resolveDraftStatus(sev, detectorJson, origin);
  const candidate = sev === "high" && !!detectorJson && IRREVERSIBLE_RE.test(JSON.parse(detectorJson).pattern ?? "") ? 1 : 0;
  getLessonsDb().prepare(
    "INSERT INTO lessons(id, title, advice, severity, detector_json, status, origin, scope, counters_json, created_at, updated_at, resident, critical_candidate) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?)",
  ).run(id, title, advice, sev, detectorJson, status, origin, scope, '{"hit":0,"failure":0,"recall":0}', now(), now(), candidate);
  return { ok: true, id, status };
}

// ---------- 注入/拨号/门禁日志 ----------

export interface ReminderRow { id: number; ts: string; local_date: string; session: string | null; project: string; level: string; source: string; kind: string; lesson_id: string | null; trigger_txt: string | null; text: string | null; feedback: string | null }
export function logReminder(r: { session: string | null; project: string; level: string; source: string; kind: string; lessonId?: string | null; trigger?: string | null; text?: string | null }): number {
  const res = getLessonsDb().prepare(
    "INSERT INTO reminder_log(ts, session, project, level, source, kind, lesson_id, trigger_txt, text) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(now(), r.session, r.project, r.level, r.source, r.kind, r.lessonId ?? null, r.trigger ? r.trigger.slice(0, 160) : null, r.text ? r.text.slice(0, 200) : null);
  return Number(res.lastInsertRowid);
}
export function listReminders(session: string | null, limit = 10): ReminderRow[] {
  const sql = session === null
    ? "SELECT * FROM reminder_log ORDER BY id DESC LIMIT ?"
    : "SELECT * FROM reminder_log WHERE session = ? ORDER BY id DESC LIMIT ?";
  const rows = (session === null ? getLessonsDb().prepare(sql).all(limit) : getLessonsDb().prepare(sql).all(session, limit)) as unknown as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id), ts: String(r.ts), local_date: localDateOf(String(r.ts)), session: r.session ? String(r.session) : null,
    project: String(r.project), level: String(r.level), source: String(r.source), kind: String(r.kind),
    lesson_id: r.lesson_id ? String(r.lesson_id) : null, trigger_txt: r.trigger_txt ? String(r.trigger_txt) : null,
    text: r.text ? String(r.text) : null, feedback: r.feedback ? String(r.feedback) : null,
  }));
}
export function feedbackRecent(session: string, feedback: "noise" | "useful", n = 1): number {
  const ids = listReminders(session, n).map((r) => r.id);
  if (!ids.length) return 0;
  return Number(getLessonsDb().prepare(`UPDATE reminder_log SET feedback = ?, feedback_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(feedback, now(), ...ids).changes);
}
export function logCall(kind: string, ok: boolean, ms: number, detail?: string, error?: string): void {
  getLessonsDb().prepare("INSERT INTO call_log(ts, kind, ok, ms, detail, error) VALUES (?,?,?,?,?,?)").run(now(), ok ? 1 : 0, ms, detail ?? null, error ?? null);
}
export function localDateOf(ts: string): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
  } catch { return ts.slice(0, 10); }
}

export function reminderStats(days = 7): Record<string, unknown> {
  const db = getLessonsDb();
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const by = (where: string) => Object.fromEntries(
    (db.prepare(`SELECT ${where} k, COUNT(*) n FROM reminder_log WHERE ts >= ? GROUP BY k`).all(since) as unknown as { k: string; n: number }[]).map((r) => [String(r.k), r.n]),
  );
  const lessons = db.prepare("SELECT lesson_id, COUNT(*) n, SUM(feedback='noise') noise, SUM(feedback='useful') useful FROM reminder_log WHERE ts >= ? AND lesson_id IS NOT NULL GROUP BY lesson_id ORDER BY n DESC LIMIT 15")
    .all(since) as unknown as { lesson_id: string; n: number; noise: number | null; useful: number | null }[];
  const calls = (db.prepare("SELECT kind, COUNT(*) n, SUM(ok) ok, AVG(ms) ms FROM call_log WHERE ts >= ? GROUP BY kind").all(since) as unknown as { kind: string; n: number; ok: number | null; ms: number | null }[]);
  const marked = db.prepare("SELECT COUNT(*) n, SUM(feedback='noise') noise FROM reminder_log WHERE ts >= ? AND feedback IS NOT NULL").get(since) as { n: number; noise: number | null };
  const total = (db.prepare("SELECT COUNT(*) n FROM reminder_log WHERE ts >= ?").get(since) as { n: number }).n;
  const gate = (db.prepare("SELECT scope, COUNT(*) n FROM gate_log WHERE ts >= ? GROUP BY scope").all(since) as unknown as { scope: string; n: number }[]);
  return {
    days, total, byLevel: by("level"), bySource: by("source"), advisorKinds: by("kind"),
    noiseRate: marked.n ? `${marked.noise ?? 0}/${marked.n}` : "0/0(未标注; 用 /memory noise|useful [N])",
    topLessons: lessons.map((r) => ({ lesson: r.lesson_id, n: r.n, noise: r.noise ?? 0, useful: r.useful ?? 0 })),
    calls: calls.map((r) => ({ kind: r.kind, n: r.n, ok: r.ok ?? 0, avgMs: Math.round(Number(r.ms ?? 0)) })),
    gateRejected: gate,
  };
}

/** 教训库总览(/memory stats 用) */
export function lessonStats(scope: string): Record<string, unknown> {
  const db = getLessonsDb();
  const q = (sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as Record<string, unknown>;
  return {
    active: q("SELECT COUNT(*) n FROM lessons WHERE status='active'")?.n,
    pending: q("SELECT COUNT(*) n FROM lessons WHERE status='pending' AND scope IN (?, 'global')", scope)?.n,
    archived: q("SELECT COUNT(*) n FROM lessons WHERE status='archived'")?.n,
    resident: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND resident=1")?.n,
    critical: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND severity='critical'")?.n,
    bySeverity: db.prepare("SELECT severity, COUNT(*) n FROM lessons WHERE status='active' GROUP BY severity").all(),
    byChannel: {
      regex: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND detector_json LIKE '%argsRegex%'")?.n,
      builtin: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND detector_json LIKE '%builtin%'")?.n,
      semantic: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND detector_json IS NULL")?.n,
    },
  };
}
