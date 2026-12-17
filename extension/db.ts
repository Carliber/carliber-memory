/**
 * carliber-memory DB — lessons.db + facts.db 封装
 * 目录 ~/.local/state/carliber-memory/, 表结构见项目 DESIGN.md §1
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 环境变量 CARLIBER_STATE_DIR 可重定向数据目录(pi 与 DSH 插件共用;缺省不变) */
export const STATE_DIR = process.env.CARLIBER_STATE_DIR ?? join(homedir(), ".local", "state", "carliber-memory");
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
    ensureLogTables();
    try { lessonsDb.exec("ALTER TABLE lessons ADD COLUMN resident INTEGER DEFAULT 0"); } catch { /* 列已存在(常驻模式 T273) */ }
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
  created_at: string;
  resident: boolean;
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
    resident: !!r.resident,
    counters, last_failure_at: r.last_failure_at ? String(r.last_failure_at) : null,
    created_at: String(r.created_at ?? ""),
  };
}

/** status=active 且 scope 命中(global 或当前项目) */
export function listActiveLessons(scope: string): Lesson[] {
  return (getLessonsDb()
    .prepare("SELECT * FROM lessons WHERE status = 'active' AND scope IN ('global', ?) ORDER BY id")
    .all(scope) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

/** 常驻教训(T273): 用户钉住的行为教训, 每轮装载不等触发, 不参与休眠; advice 全文入装载段 */
export function listResidentLessons(scope: string, limit = 12): Lesson[] {
  return (getLessonsDb()
    .prepare("SELECT * FROM lessons WHERE status = 'active' AND resident = 1 AND scope IN ('global', ?) ORDER BY updated_at DESC LIMIT ?")
    .all(scope, limit) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

export function setLessonResident(id: string, resident: boolean): void {
  getLessonsDb().prepare("UPDATE lessons SET resident = ?, updated_at = ? WHERE id = ?").run(resident ? 1 : 0, now(), id);
}

// ---------- 教训休眠(M11, MemoryBank 衰减式): 只裁装载索引; 规则命中/硬闸/advisor 全不受影响 ----------
export const DORMANT_MIN_HITS = 20;
export const DORMANT_QUIET_DAYS = 30;

/** 高命中零失败且久无犯错的教训退出装载索引; 行为真发生仍会命中注入(自然苏醒), 记一次 failure 即立刻苏醒 */
export function isLessonDormant(l: Lesson): boolean {
  if (l.severity === "critical") return false; // 用户钉死的最 hot 层永不休眠
  if ((l.counters.hit ?? 0) < DORMANT_MIN_HITS || (l.counters.failure ?? 0) !== 0) return false;
  const anchor = l.last_failure_at || l.created_at;
  return !!anchor && Date.now() - Date.parse(anchor) >= DORMANT_QUIET_DAYS * 86400_000;
}

export function listLessonsByStatus(status: string): Lesson[] {
  return (getLessonsDb()
    .prepare("SELECT * FROM lessons WHERE status = ? ORDER BY id")
    .all(status) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

/** A2 攒账报告: pending 摘要(id+标题+滞留小时), 装载段判断 ≥5 条或 ≥24h 时主动报给用户 */
export function listPendingBrief(scope: string): Array<{ id: string; title: string; ageHours: number }> {
  const rows = getLessonsDb()
    .prepare("SELECT id, title, created_at FROM lessons WHERE status = 'pending' AND scope IN (?, 'global') ORDER BY id")
    .all(scope) as unknown as Array<{ id: string; title: string; created_at: string }>;
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    ageHours: r.created_at ? Math.floor((Date.now() - Date.parse(r.created_at)) / 3600_000) : 0,
  }));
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
  counters: { recall: number }; created_at: string; updated_at: string | null;
}

function rowToFact(r: Record<string, unknown>): Fact {
  let recall = 0;
  try { recall = Number(JSON.parse(String(r.counters_json ?? "{}")).recall ?? 0); } catch { /* 默认 0 */ }
  return {
    id: String(r.id), content: String(r.content), tags: r.tags ? String(r.tags) : null,
    valid_until: r.valid_until ? String(r.valid_until) : null, scope: String(r.scope),
    status: String(r.status), origin: r.origin ? String(r.origin) : null,
    counters: { recall }, created_at: String(r.created_at),
    updated_at: r.updated_at ? String(r.updated_at) : null,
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

// ---------- 装载段预算(M11, Claude index 模式): 索引注入有字节上限, 溢出走 recall 惰性加载 ----------
export const FACTS_LOAD_BUDGET = 1600; // 字符

/** 预算版装载: 按 updated_at 降序(近期活跃优先)截断, 溢出计数供宿主拼尾行提示 */
export function factsForLoadBudgeted(scope: string, maxChars: number = FACTS_LOAD_BUDGET): { list: Fact[]; hidden: number } {
  const sorted = factsForLoad(scope).sort((a, b) => {
    const ka = a.updated_at || a.created_at, kb = b.updated_at || b.created_at;
    return ka === kb ? 0 : ka < kb ? 1 : -1;
  });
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

// ---------- advisor drafts(M3 写管线) ----------

/** keywords → argsRegex detector JSON(转义 alternation, 规则段本地命中); 无有效词 → null 走语义层 */
export function buildDetectorJson(keywords: unknown): string | null {
  const kws = (Array.isArray(keywords) ? keywords : [])
    .filter((k) => typeof k === "string" && k.trim().length >= 2).slice(0, 6);
  return kws.length
    ? JSON.stringify({ type: "argsRegex", tools: ["bash", "edit", "write"], pattern: kws.map((k) => k.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") })
    : null;
}

/**
 * 起草查重(2026-11-30): 同触发词(归一化后同 pattern)或标题字符二元组 Jaccard ≥ 0.6 视为同一教训;
 * 池 = 未归档的 pending/active(本 scope + global)。止住同一模式被反复起草堆满待审队列(曾 sleep 一词 13 条)
 */
export function findDraftDuplicate(title: string, detectorJson: string | null, scope: string): string | null {
  const rows = getLessonsDb()
    .prepare("SELECT id, title, detector_json FROM lessons WHERE status IN ('pending','active') AND scope IN (?, 'global')")
    .all(scope) as unknown as { id: string; title: string; detector_json: string | null }[];
  const normPattern = (det: string | null): string | null => {
    try {
      const d = JSON.parse(det ?? "null") as { pattern?: string } | null;
      return d?.pattern ? d.pattern.split("|").map((s) => s.trim()).sort().join("|") : null;
    } catch { return null; }
  };
  const bigrams = (s: string): Set<string> => {
    const t = s.replace(/[\s\p{P}]/gu, "");
    const out = new Set<string>();
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    return out;
  };
  const pat = normPattern(detectorJson);
  const bg = bigrams(title);
  for (const r of rows) {
    if (pat && normPattern(r.detector_json) === pat) return r.id;
    const ob = bigrams(r.title);
    let inter = 0;
    for (const g of bg) if (ob.has(g)) inter++;
    if (inter && inter / (bg.size + ob.size - inter) >= 0.6) return r.id;
  }
  return null;
}

/** advisor 起草教训 → 预审分流(A2: 2026-12-16); severity 上限 high(无 critical 起草权) */
/** 分流规则: origin=user → 直接 active; advisor+severity=high 或 pattern 含裸泛词 → pending 人审; 其余(精准 detector/语义层) → 直接 active */
/** 泛词判定: pattern 的单个 alternation 项完全等于高频裸词(write/read/cp/ssh…) — 会误触海量日常调用 */
const VAGUE_TOKENS = new Set(["write", "read", "edit", "file", "backup", "data", "tmp", "test", "cp", "ssh", "rm", "python3", "python", "grep", "find", "ls", "cat", "mv", "mkdir", "touch", "原型", "大屏", "透明", "待拍板"]);
export function isVaguePattern(detectorJson: string | null): boolean {
  if (!detectorJson) return false; // 语义层教训(无 detector): 审查者检索把关, 不算泛
  try {
    const pat = JSON.parse(detectorJson)?.pattern;
    if (typeof pat !== "string" || !pat) return false;
    return pat.split("|").map((s: string) => s.trim()).some((tok: string) => VAGUE_TOKENS.has(tok));
  } catch {
    return false;
  }
}

export function insertLessonDraft(title: string, advice: string, severity: string, scope: string, detectorJson: string | null = null, origin: "advisor" | "user" = "advisor"): string {
  const sev = ["low", "medium", "high"].includes(severity) ? severity : "medium";
  const id = `l:draft-${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 5)}`;
  // A2 分流: 用户令写→active; advisor 起草 high 危或泛词→pending 人审; 其余 agent 自批直接生效
  const status = origin === "user" ? "active"
    : origin === "advisor" && (sev === "high" || isVaguePattern(detectorJson)) ? "pending"
    : "active";
  getLessonsDb()
    .prepare("INSERT INTO lessons(id, title, advice, severity, detector_json, status, origin, scope, counters_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, title, advice, sev, detectorJson, status, origin, scope, '{"hit":0,"failure":0,"recall":0}', now(), now());
  return id;
}

/** 犯错事件审计行(counters.field=failure 时同步写) */
export function writeFailureLog(project: string, lessonId: string | null, cluster: string | null, evidence: string): void {
  getLessonsDb()
    .prepare("INSERT INTO failure_log(ts, project, lesson_id, cluster, evidence) VALUES (?,?,?,?,?)")
    .run(now(), project, lessonId, cluster, evidence);
}

// ---------- 注入与拨号日志(2026-11-30: 每条注入/每次拨号落一行, 供 /memory log|stats 统计打扰与误报) ----------

function ensureLogTables(): void {
  const db = getLessonsDb();
  db.exec("CREATE TABLE IF NOT EXISTS reminder_log (id INTEGER PRIMARY KEY, ts TEXT, session TEXT, project TEXT, level TEXT, source TEXT, kind TEXT, lesson_id TEXT, trigger_txt TEXT, text TEXT, feedback TEXT, feedback_at TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS call_log (id INTEGER PRIMARY KEY, ts TEXT, kind TEXT, ok INTEGER, ms INTEGER, detail TEXT, error TEXT)");
}

export interface ReminderRow {
  id: number; ts: string; session: string | null; project: string | null; level: string | null; source: string | null;
  kind: string | null; lesson_id: string | null; trigger_txt: string | null; text: string | null; feedback: string | null;
}

/** 一条注入流水: level L2–L6 / source rule|advisor / kind lesson|drift|correct|halt|block */
export function logReminder(r: { session: string | null; project: string; level: string; source: string; kind: string; lessonId?: string | null; trigger?: string | null; text?: string | null }): number {
  const res = getLessonsDb()
    .prepare("INSERT INTO reminder_log(ts, session, project, level, source, kind, lesson_id, trigger_txt, text) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(now(), r.session, r.project, r.level, r.source, r.kind, r.lessonId ?? null, r.trigger ? r.trigger.slice(0, 160) : null, r.text ? r.text.slice(0, 200) : null);
  return Number(res.lastInsertRowid);
}

/** 最近 limit 条注入(session=null 取全部会话; 空串=无会话标识的 ephemeral 会话, 不回退到全部); 新的在前 */
export function listReminders(session: string | null, limit = 10): ReminderRow[] {
  const db = getLessonsDb();
  return (session === null
    ? db.prepare("SELECT * FROM reminder_log ORDER BY id DESC LIMIT ?").all(limit)
    : db.prepare("SELECT * FROM reminder_log WHERE session = ? ORDER BY id DESC LIMIT ?").all(session, limit)) as unknown as ReminderRow[];
}

/** 标注某会话最近 n 条注入为噪音/有用(误报率的唯一人工口径, /memory noise|useful [N]) */
export function feedbackRecent(session: string, feedback: "noise" | "useful", n = 1): number {
  const ids = listReminders(session, n).map((r) => r.id);
  if (!ids.length) return 0;
  const r = getLessonsDb()
    .prepare(`UPDATE reminder_log SET feedback = ?, feedback_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`)
    .run(feedback, now(), ...ids);
  return Number(r.changes);
}

/** 一次拨号流水: ok/耗时/摘要(脱敏元数据)/错误 */
export function logCall(kind: string, ok: boolean, ms: number, detail?: string, error?: string): void {
  getLessonsDb()
    .prepare("INSERT INTO call_log(ts, kind, ok, ms, detail, error) VALUES (?,?,?,?,?,?)")
    .run(now(), kind, ok ? 1 : 0, ms, detail ? detail.slice(0, 400) : null, error ? error.slice(0, 200) : null);
}

/** 注入统计(近 N 天): 总量/按级别/按来源/按教训(含噪音标注)/advisor 各 kind/拨号成功率与耗时 */
export function reminderStats(days = 7): Record<string, unknown> {
  const db = getLessonsDb();
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const by = (where: string) => Object.fromEntries(
    (db.prepare(`SELECT ${where} k, COUNT(*) n FROM reminder_log WHERE ts >= ? GROUP BY k`).all(since) as unknown as { k: string; n: number }[]).map((r) => [String(r.k), r.n]),
  );
  const lessons = db.prepare("SELECT lesson_id, COUNT(*) n, SUM(feedback='noise') noise, SUM(feedback='useful') useful FROM reminder_log WHERE ts >= ? AND lesson_id IS NOT NULL GROUP BY lesson_id ORDER BY n DESC LIMIT 15")
    .all(since) as unknown as { lesson_id: string; n: number; noise: number | null; useful: number | null }[];
  const calls = (db.prepare("SELECT kind, COUNT(*) n, SUM(ok) ok, AVG(ms) ms FROM call_log WHERE ts >= ? GROUP BY kind").all(since) as unknown as { kind: string; n: number; ok: number | null; ms: number | null }[]);
  const marked = db.prepare("SELECT COUNT(*) n, SUM(feedback='noise') noise FROM reminder_log WHERE ts >= ? AND feedback IS NOT NULL").get(since) as { n: number; noise: number | null };
  const total = (db.prepare("SELECT COUNT(*) n FROM reminder_log WHERE ts >= ?").get(since) as { n: number }).n;
  return {
    days,
    total,
    byLevel: by("level"),
    bySource: by("source"),
    advisorKinds: by("kind"),
    noiseRate: marked.n ? `${marked.noise ?? 0}/${marked.n}` : "0/0(未标注; 用 /memory noise|useful [N])",
    topLessons: lessons.map((r) => ({ lesson: r.lesson_id, n: r.n, noise: r.noise ?? 0, useful: r.useful ?? 0 })),
    calls: calls.map((r) => ({ kind: r.kind, n: r.n, ok: r.ok ?? 0, avgMs: Math.round(Number(r.ms ?? 0)) })),
  };
}

// ---------- diary(T213 重做: 工作单元条目, 可改可并; 时间列约定: ts=UTC 排序, local_date=本地日 归档/展示) ----------

export interface DiaryRow {
  id: number; ts: string; local_date: string; task_id: string | null; project_id: number | null; scope: string | null;
  title: string | null; outcome: string | null; status: string | null; minutes: number | null; updated_at: string | null;
}

/** 本地日期 YYYY-MM-DD (Asia/Shanghai) — 与 task.ts localDate 同源, 避免循环依赖在此独立实现 */
export function localDateOf(ts: string): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
  } catch { return ts.slice(0, 10); }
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
