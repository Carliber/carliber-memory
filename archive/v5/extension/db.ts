/**
 * carliber-memory DB — facts.db 封装 + lessons 域 re-export
 * 教训存储/门禁/梳理已整体迁至 store.ts; 本文件只保留 facts/diary, 并 re-export 教训 API 保持调用方兼容
 * v5(2026-12-17): facts 装载按使用情况自动调节(曝光衰减 §6.3); 任务归档自动沉淀拨号已取消(§6.2)
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertSandbox } from "./gate.ts";
import { logAction } from "./actions.ts";
import { STATE_DIR, getLessonsDb, now, localDateOf, reminderStats } from "./store.ts";

export {
  STATE_DIR, getLessonsDb, now,
  type ArgsRegexDetector, type BuiltinDetector, type BuiltinName, type Detector, type Severity, type LessonStatus, type Lesson, type Channel,
  listActiveLessons, listSemanticLessons, listLessonsByStatus, getLesson, searchLessons, lessonCounts,
  listResidentLessons, setLessonResident, residentCharBudget, OPEN_BUDGET, SEG_BUDGET, DORMANT_MIN_HITS, DORMANT_QUIET_DAYS, isLessonDormant,
  setLessonStatus, bumpLessonCounter, writeFailureLog, injectionQuota, recordLessonHit, recordLessonFailure, rejectLesson, autoResident,
  buildDetectorJson, isVaguePattern, lessonGate, writeGateLog, resolveDraftStatus, insertLessonDraft, IRREVERSIBLE_RE,
  lessonSweep, lessonSweepDue, sweepDeadLessons, DEAD_LESSON_DAYS, titleSimilar, normalizePattern,
  type GateVerdict, type InsertResult,
  logReminder, listReminders, feedbackRecent, logCall, localDateOf, reminderStats, lessonStats, type ReminderRow,
} from "./store.ts";

const FACTS_PATH = join(STATE_DIR, "facts.db");
let factsDb: DatabaseSync | null = null;

function open(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA busy_timeout=5000");
  return db;
}

export function getFactsDb(): DatabaseSync {
  if (!factsDb) {
    assertSandbox();
    mkdirSync(STATE_DIR, { recursive: true });
    factsDb = open(FACTS_PATH);
    // v5: 自建 schema(空目录即沙箱)
    factsDb.exec("CREATE TABLE IF NOT EXISTS facts (id TEXT PRIMARY KEY, content TEXT NOT NULL, tags TEXT, valid_until TEXT, scope TEXT NOT NULL, status TEXT NOT NULL, origin TEXT, counters_json TEXT, created_at TEXT, updated_at TEXT)");
    factsDb.exec("CREATE TABLE IF NOT EXISTS diary (id INTEGER PRIMARY KEY, ts TEXT, local_date TEXT, task_id TEXT, project_id INTEGER, scope TEXT, title TEXT, outcome TEXT, status TEXT, minutes INTEGER, updated_at TEXT)");
    factsDb.exec("CREATE TABLE IF NOT EXISTS consolidation_log (id INTEGER PRIMARY KEY, ts TEXT, scope TEXT, ops_json TEXT, model TEXT, stats_json TEXT)");
    factsDb.exec("CREATE TABLE IF NOT EXISTS episode (id TEXT PRIMARY KEY, memo_ref TEXT, scope TEXT, created_at TEXT)");
    try { factsDb.exec("ALTER TABLE facts ADD COLUMN supersedes_of TEXT"); } catch { /* 列已存在 */ }
  }
  return factsDb;
}

// ---------- facts ----------

export interface Fact {
  id: string; content: string; tags: string | null; valid_until: string | null;
  scope: string; status: string; origin: string | null;
  counters: { recall: number; exposure: number }; created_at: string; updated_at: string | null;
}

function rowToFact(r: Record<string, unknown>): Fact {
  let recall = 0, exposure = 0;
  try { const c = JSON.parse(String(r.counters_json ?? "{}")); recall = Number(c.recall ?? 0); exposure = Number(c.exposure ?? 0); } catch { /* 默认 0 */ }
  return {
    id: String(r.id), content: String(r.content), tags: r.tags ? String(r.tags) : null,
    valid_until: r.valid_until ? String(r.valid_until) : null, scope: String(r.scope),
    status: String(r.status), origin: r.origin ? String(r.origin) : null,
    counters: { recall, exposure }, created_at: String(r.created_at),
    updated_at: r.updated_at ? String(r.updated_at) : null,
  };
}

/** 装载候选(未衰减): status=active + scope 命中 + 未过期 */
export function factsForLoadRaw(scope: string): Fact[] {
  const rows = getFactsDb()
    .prepare("SELECT * FROM facts WHERE status = 'active' AND scope IN ('global', ?) ORDER BY created_at")
    .all(scope) as unknown as Record<string, unknown>[];
  const n = now();
  return rows.map(rowToFact).filter((f) => !f.valid_until || f.valid_until > n);
}

// ---------- 装载段预算(M11, Claude index 模式): 索引注入有字节上限, 溢出走 recall 惰性加载 ----------
export const FACTS_LOAD_BUDGET = 1600; // 字符

/** 预算版装载: 按 updated_at 降序(近期活跃优先)截断, 溢出计数供宿主拼尾行提示 */
export const FACT_EXPOSURE_MAX = 30;

function sortForLoad(list: Fact[]): Fact[] {
  return [...list].sort((a, b) => {
    const dr = (b.counters.recall ?? 0) - (a.counters.recall ?? 0);
    if (dr) return dr;
    const ka = a.updated_at || a.created_at, kb = b.updated_at || b.created_at;
    return ka === kb ? 0 : ka < kb ? 1 : -1;
  });
}

/** 曝光衰减(设计 §6.3, 机制不是上限): 本项目 facts 装载 ≥30 次仍零召回 → 转按需(不装载, 仍可 recall, 不删); 被 recall 一次即恢复 */
export function factsForLoad(scope: string): Fact[] {
  return factsForLoadRaw(scope).filter((f) => f.scope === "global" || f.counters.recall > 0 || f.counters.exposure < FACT_EXPOSURE_MAX);
}

/** 被 recall 命中: recall+1(衰减条目即刻恢复装载; 也是"这条记忆有用"的唯一确定性信号) */
export function markFactsRecalled(ids: string[]): void {
  const db = getFactsDb();
  const upd = db.prepare("SELECT counters_json FROM facts WHERE id = ?");
  const set = db.prepare("UPDATE facts SET counters_json = ?, updated_at = ? WHERE id = ?");
  for (const id of ids) {
    const r = upd.get(id) as { counters_json: string | null } | undefined;
    if (!r) continue;
    let c: Record<string, number> = {};
    try { c = JSON.parse(r.counters_json ?? "{}"); } catch { /* 空计数 */ }
    c.recall = (c.recall ?? 0) + 1;
    set.run(JSON.stringify(c), new Date().toISOString(), id);
  }
}

/** 装载到的条目曝光 +1(宿主在拼装载段后调) */
export function markFactsLoaded(list: Array<{ id: string }>): void {
  const db = getFactsDb();
  const upd = db.prepare("SELECT counters_json FROM facts WHERE id = ?");
  const set = db.prepare("UPDATE facts SET counters_json = ? WHERE id = ?");
  for (const f of list) {
    const r = upd.get(f.id) as { counters_json: string | null } | undefined;
    if (!r) continue;
    let c: Record<string, number> = {};
    try { c = JSON.parse(r.counters_json ?? "{}"); } catch { /* 空计数 */ }
    c.exposure = (c.exposure ?? 0) + 1;
    set.run(JSON.stringify(c), f.id);
  }
}

export function factsForLoadBudgeted(scope: string, maxChars: number = FACTS_LOAD_BUDGET): { list: Fact[]; hidden: number } {
  const sorted = sortForLoad(factsForLoad(scope));
  const list: Fact[] = [];
  let used = 0;
  for (const f of sorted) {
    const cost = f.content.length + (f.tags?.length ?? 0) + 12; // 12≈标头/[全局]标记开销
    if (list.length > 0 && used + cost > maxChars) break;
    list.push(f);
    used += cost;
  }
  return { list, hidden: sorted.length - list.length };
}

/** 多词 OR 检索(空格拆词, 任一词命中); 单词时退化为原 LIKE */
export function searchFacts(kw: string): Fact[] {
  const terms = kw.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const conds = terms.map(() => "content LIKE ?");
  return (getFactsDb()
    .prepare(`SELECT * FROM facts WHERE ${conds.join(" OR ")} ORDER BY scope, created_at`)
    .all(...terms.map((w) => `%${w}%`)) as unknown as Record<string, unknown>[]).map(rowToFact);
}

/** conflict 状态事实数(全局+scope), 装载段提醒用 */
export function factsConflictCount(scope: string): number {
  return Number((getFactsDb()
    .prepare("SELECT COUNT(*) n FROM facts WHERE status = 'conflict' AND (scope = 'global' OR scope = ?)")
    .get(scope) as { n: number }).n ?? 0);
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
  // 去重池 = global+当前 scope 的未过期 active 全量(含已转按需的, 否则会重复新建)
  const existing = factsForLoadRaw(scope);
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
  // 重复: 本地去重兜底(全量 active, 含已转按需的)
  for (const f of factsForLoadRaw(scope)) {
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
    logAction(scope, "fact_conflict", `两条记忆冲突, 暂按新的: 「${c.slice(0, 40)}」— 不同意说一声`);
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

// ---------- 自动梳理闸门(M11, Mem0/sleep-time 模式): 首次消费 consolidation_log ----------
export const CONSOLIDATE_NEW_SINCE = 8;      // 距上次梳理新增 N 条即到期
export const CONSOLIDATE_FIRST_AT = 12;      // 从未梳理过: active 达 N 条即到期
export const CONSOLIDATE_INTERVAL_MS = 86400_000; // 梳理间隔下限

/** scope 精确口径: 24h 间隔外且新增 ≥8 条; 从未梳理过则 active ≥12 条 */
export function consolidateDue(scope: string): boolean {
  const db = getFactsDb();
  const last = db.prepare("SELECT ts FROM consolidation_log WHERE scope = ? ORDER BY ts DESC LIMIT 1").get(scope) as { ts: string } | undefined;
  if (last && Date.now() - Date.parse(last.ts) < CONSOLIDATE_INTERVAL_MS) return false;
  if (!last) {
    const n = db.prepare("SELECT COUNT(*) n FROM facts WHERE scope = ? AND status = 'active'").get(scope) as { n: number };
    return Number(n.n) >= CONSOLIDATE_FIRST_AT;
  }
  const fresh = db.prepare("SELECT COUNT(*) n FROM facts WHERE scope = ? AND created_at > ?").get(scope, last.ts) as { n: number };
  return Number(fresh.n) >= CONSOLIDATE_NEW_SINCE;
}

// ---------- diary(T213 重做: 工作单元条目, 可改可并; 时间列约定: ts=UTC 排序, local_date=本地日 归档/展示) ----------

export interface DiaryRow {
  id: number; ts: string; local_date: string; task_id: string | null; project_id: number | null; scope: string | null;
  title: string | null; outcome: string | null; status: string | null; minutes: number | null; updated_at: string | null;
}

export function localTimeOf(ts: string): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ts));
  } catch { return ts.slice(11, 16); }
}

let diaryMigrated = false;
/** 幂等迁移: diary 加 project_id/local_date/minutes/updated_at; 旧行回填 local_date(ts+8h 仅此一次) */
function ensureDiaryColumns(): void {
  if (diaryMigrated) return;
  const f = getFactsDb();
  const cols = (f.prepare("PRAGMA table_info(diary)").all() as { name: string }[]).map((c) => c.name);
  // ALTER TABLE diary ADD COLUMN <name> … → name 在第 6 段(index 5)
  const add = (sql: string): void => { const name = sql.split(" ")[5]; if (!cols.includes(name)) f.exec(sql); };
  add("ALTER TABLE diary ADD COLUMN project_id INTEGER");
  add("ALTER TABLE diary ADD COLUMN local_date TEXT");
  add("ALTER TABLE diary ADD COLUMN minutes INTEGER");
  add("ALTER TABLE diary ADD COLUMN updated_at TEXT");
  // 回填 local_date(只补空)
  const rows = f.prepare("SELECT id, ts FROM diary WHERE local_date IS NULL OR local_date = ''").all() as { id: number; ts: string }[];
  const upd = f.prepare("UPDATE diary SET local_date = ? WHERE id = ?");
  for (const r of rows) upd.run(localDateOf(r.ts), r.id);
  diaryMigrated = true;
}

/** 合并窗口: 同会话 30 分钟内同项目且标题相似 → 更新而非新建 */
export const DIARY_MERGE_WINDOW_MS = 30 * 60 * 1000;

const dPunct = /[\s（）()【】\[\]·•:：,，.。;；!！?？\-_\\/'"「」《》<>|~`+=*#@$%&^]/g;
const dNorm = (s: string): string => s.toLowerCase().replace(dPunct, "");
function dBigrams(s: string): Set<string> { const o = new Set<string>(); for (let i = 0; i < s.length - 1; i++) o.add(s.slice(i, i + 2)); return o; }
function dDice(a: Set<string>, b: Set<string>): number { if (!a.size || !b.size) return 0; let h = 0; for (const g of a) if (b.has(g)) h++; return (2 * h) / (a.size + b.size); }

export interface DiaryInput {
  taskId?: string | null;      // 同 task_id → 合并到该条
  projectId?: number | null;   // 项目(可空)
  scope?: string | null;       // 兼容旧字段(facts scope)
  title: string;
  outcome?: string | null;
  status: string;              // task | manual | done | ...(兼容旧 status='done')
  minutes?: number | null;
  sessionKey?: string | null;  // 同会话合并窗口用
}

/**
 * 写日记(干活即记)。合并规则(优先级降序):
 *   1. 同 task_id 已有条 → 更新那条(补 outcome/加 minutes/标题可改)
 *   2. 同 sessionKey 且 30min 内、同 project、标题 bigram Dice≥0.5 → 更新那条
 *   3. 否则新建
 * 返回 { id, merged }
 */
export function writeDiaryEntry(inp: DiaryInput): { id: number; merged: boolean } {
  const f = getFactsDb();
  ensureDiaryColumns();
  const ts = now();
  // 1. 同 task_id
  if (inp.taskId) {
    const prev = f.prepare("SELECT id FROM diary WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(inp.taskId) as { id: number } | undefined;
    if (prev) {
      f.prepare("UPDATE diary SET outcome = COALESCE(?, outcome), title = COALESCE(?, title), minutes = COALESCE(?, minutes), updated_at = ? WHERE id = ?")
        .run(inp.outcome ?? null, inp.title ?? null, inp.minutes ?? null, ts, prev.id);
      return { id: prev.id, merged: true };
    }
  }
  // 2. 同会话窗口
  if (inp.sessionKey) {
    const since = new Date(Date.now() - DIARY_MERGE_WINDOW_MS).toISOString();
    const cands = f.prepare("SELECT id, title, project_id FROM diary WHERE task_id IS NULL AND ts >= ? AND status != 'done' ORDER BY id DESC LIMIT 20")
      .all(since) as { id: number; title: string | null; project_id: number | null }[];
    // 会话维度需要 session 表; diary 无 session_key 列 → 用 scope 近似(同会话同 scope); 精确性由 task_id 路径保证
    const na = dBigrams(dNorm(inp.title));
    for (const c of cands) {
      if ((c.project_id ?? null) !== (inp.projectId ?? null)) continue;
      if (dDice(na, dBigrams(dNorm(c.title ?? ""))) >= 0.5) {
        f.prepare("UPDATE diary SET outcome = COALESCE(?, outcome), minutes = COALESCE(?, minutes), updated_at = ? WHERE id = ?")
          .run(inp.outcome ?? null, inp.minutes ?? null, ts, c.id);
        return { id: c.id, merged: true };
      }
    }
  }
  // 3. 新建
  const r = f.prepare("INSERT INTO diary(ts, local_date, task_id, project_id, scope, title, outcome, status, minutes, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(ts, localDateOf(ts), inp.taskId ?? null, inp.projectId ?? null, inp.scope ?? null, inp.title, inp.outcome ?? null, inp.status, inp.minutes ?? null, ts);
  return { id: Number(r.lastInsertRowid), merged: false };
}

/** 兼容旧签名(测试/旧调用): writeDiary(taskId, scope, title, outcome, status) */
export function writeDiary(taskId: string | null, scopeOrProject: string | number | null, title: string, outcome: string | null, status: string): void {
  const projectId = typeof scopeOrProject === "number" ? scopeOrProject : null;
  const scope = typeof scopeOrProject === "string" ? scopeOrProject : null;
  writeDiaryEntry({ taskId, projectId, scope, title, outcome, status });
}

/** 改条目: title/outcome/minutes/project_id 任一 */
export function updateDiary(id: number, patch: { title?: string; outcome?: string; minutes?: number | null; project_id?: number | null }): boolean {
  const f = getFactsDb();
  ensureDiaryColumns();
  const cur = f.prepare("SELECT * FROM diary WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!cur) return false;
  f.prepare("UPDATE diary SET title=?, outcome=?, minutes=?, project_id=?, updated_at=? WHERE id=?")
    .run(patch.title ?? String(cur.title ?? ""), patch.outcome ?? (cur.outcome ? String(cur.outcome) : null), patch.minutes !== undefined ? patch.minutes : (cur.minutes as number | null), patch.project_id !== undefined ? patch.project_id : (cur.project_id as number | null), now(), id);
  return true;
}

/** 合并条目: 把 src 并入 dst(outcome 拼接, minutes 相加, title 取 dst), 删 src */
export function mergeDiary(dstId: number, srcIds: number[]): { merged: number } {
  const f = getFactsDb();
  ensureDiaryColumns();
  const dst = f.prepare("SELECT * FROM diary WHERE id = ?").get(dstId) as Record<string, unknown> | undefined;
  if (!dst) return { merged: 0 };
  let minutes = (dst.minutes as number | null) ?? 0;
  const outs: string[] = [];
  if (dst.outcome) outs.push(String(dst.outcome));
  let n = 0;
  for (const sid of srcIds) {
    if (sid === dstId) continue;
    const s = f.prepare("SELECT * FROM diary WHERE id = ?").get(sid) as Record<string, unknown> | undefined;
    if (!s) continue;
    if (s.outcome && !outs.includes(String(s.outcome))) outs.push(String(s.outcome));
    if (!dst.title && s.title) { /* title 已有则保留 */ }
    minutes += (s.minutes as number | null) ?? 0;
    f.prepare("DELETE FROM diary WHERE id = ?").run(sid);
    n++;
  }
  f.prepare("UPDATE diary SET outcome = ?, minutes = ?, updated_at = ? WHERE id = ?").run(outs.join("; ") || null, minutes || null, now(), dstId);
  return { merged: n };
}

/** 近 N 天(按 local_date)日记; projectId=null 不过滤 */
export function diaryRecent(days: number, projectId: number | null = null): DiaryRow[] {
  const f = getFactsDb();
  ensureDiaryColumns();
  const since = localDateOf(new Date(Date.now() - days * 86400_000).toISOString());
  const sql = projectId == null
    ? "SELECT * FROM diary WHERE local_date >= ? ORDER BY local_date DESC, id DESC"
    : "SELECT * FROM diary WHERE local_date >= ? AND project_id = ? ORDER BY local_date DESC, id DESC";
  return (projectId == null ? f.prepare(sql).all(since) : f.prepare(sql).all(since, projectId)) as unknown as DiaryRow[];
}

/** 兼容旧签名: diarySince(scope, days) — scope 匹配旧列 */
export function diarySince(scope: string, days: number): DiaryRow[] {
  const f = getFactsDb();
  ensureDiaryColumns();
  const since = localDateOf(new Date(Date.now() - days * 86400_000).toISOString());
  return f.prepare("SELECT * FROM diary WHERE scope = ? AND local_date >= ? ORDER BY ts DESC").all(scope, since) as unknown as DiaryRow[];
}

/** 沉淀拨号回写: 补最近一条该任务流水的 outcome */
export function updateDiaryOutcome(taskId: string, outcome: string): void {
  getFactsDb()
    .prepare("UPDATE diary SET outcome = ?, updated_at = ? WHERE id = (SELECT id FROM diary WHERE task_id = ? ORDER BY id DESC LIMIT 1)")
    .run(outcome.slice(0, 80), now(), taskId);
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
    reminders: reminderStats(7),
  };
}
