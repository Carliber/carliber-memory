/**
 * store.ts — 教训存储与生命周期(carliber-memory v5 §8; 三宿主共用)
 *
 * v5 口径(2026-12-17, docs/DESIGN-v5.md):
 *   - 教训按注入方式分类 channel: resident(①每轮) / keyword(③关键词, 有 detector) / semantic(④小模型, 无 detector)
 *   - 零 pending: 门禁不过不落库(gate_log 留痕), 过即 active
 *   - 经验库无序: 常驻按入库序装、不淘汰、不列名单; 命中哪条出哪条
 *   - failure 确定性计数(注入后同会话再犯 / 纠正信号 / 审查 halt·correct), 达阈值自动升降级, 可被一句话否决
 *   - 定期梳理全部无模型: 死条归档 / 确定性合并 / 升降级 / 语义层补关键词; 每 scope 7 天一次
 *   - 系统动作进 action_log(actions.ts), 推送只含中文标题不含 id
 * 职责: 表/行模型 · 查询 · 门禁 · 配额 · 常驻 · 计数 · 梳理 · 日志
 * 不管: 匹配(detector.ts) · 拨号(advisor.ts) · 注入节流(inject.ts)
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertSandbox, REAL_STATE_DIR } from "./gate.ts";
import { logAction } from "./actions.ts";

export const STATE_DIR = process.env.CARLIBER_STATE_DIR ?? REAL_STATE_DIR;
const LESSONS_PATH = join(STATE_DIR, "lessons.db");

let lessonsDb: DatabaseSync | null = null;

export function now(): string { return new Date().toISOString(); }

/** 增量迁移(幂等): 只 ADD COLUMN / CREATE IF NOT EXISTS; 存量 pending → active(零 pending); channel 回填 */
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
  db.exec("CREATE TABLE IF NOT EXISTS action_log (id INTEGER PRIMARY KEY, ts TEXT, scope TEXT, kind TEXT, text TEXT, shown INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE IF NOT EXISTS lesson_veto (key TEXT PRIMARY KEY, scope TEXT, until TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, val TEXT)");
  for (const col of ["resident INTEGER DEFAULT 0", "critical_candidate INTEGER DEFAULT 0", "updated_at TEXT", "channel TEXT"]) {
    try { db.exec(`ALTER TABLE lessons ADD COLUMN ${col}`); } catch { /* 已存在 */ }
  }
  db.exec("UPDATE lessons SET status = 'active' WHERE status = 'pending'");
  db.exec(`UPDATE lessons SET channel = CASE WHEN resident = 1 THEN 'resident' WHEN detector_json IS NOT NULL THEN 'keyword' ELSE 'semantic' END
           WHERE channel IS NULL OR channel = ''`);
}

export function getLessonsDb(): DatabaseSync {
  if (!lessonsDb) {
    assertSandbox();
    mkdirSync(STATE_DIR, { recursive: true });
    lessonsDb = new DatabaseSync(LESSONS_PATH);
    lessonsDb.exec("PRAGMA journal_mode=WAL");
    lessonsDb.exec("PRAGMA busy_timeout=5000");
    migrate();
  }
  return lessonsDb;
}

// ---------- 行模型 ----------

export interface ArgsRegexDetector { type: "argsRegex"; tools: string[]; pattern: string }
export type BuiltinName = "edit-before-read" | "consecutive-edit" | "analysis-then-edit" | "no-task-ledger";
export interface BuiltinDetector { type: "builtin"; name: BuiltinName }
export type Detector = ArgsRegexDetector | BuiltinDetector | null;

export type Severity = "critical" | "high" | "medium" | "low";
export type LessonStatus = "active" | "archived";
/** 注入方式分类(设计 §8.2): ① 常驻 / ③ 关键词 / ④ 语义(小模型) */
export type Channel = "resident" | "keyword" | "semantic";

export interface Lesson {
  id: string; title: string; advice: string | null;
  severity: Severity; detector: Detector; status: LessonStatus;
  origin: string | null; scope: string;
  counters: { hit: number; failure: number; recall: number };
  last_failure_at: string | null; created_at: string; updated_at: string;
  resident: boolean; criticalCandidate: boolean; channel: Channel;
}

const SEVS: Severity[] = ["critical", "high", "medium", "low"]; // 索引小 = 更严重
/** 升一级 / 降一级(critical 不升, low 不降) */
function up1(s: Severity): Severity { return SEVS[Math.max(0, SEVS.indexOf(s) - 1)]; }
function down1(s: Severity): Severity { return SEVS[Math.min(SEVS.length - 1, SEVS.indexOf(s) + 1)]; }
export function toSeverity(s: unknown): Severity { return SEVS.includes(s as Severity) ? (s as Severity) : "medium"; }

export function deriveChannel(resident: boolean, detectorJson: string | null): Channel {
  if (resident) return "resident";
  return detectorJson ? "keyword" : "semantic";
}

function rowToLesson(r: Record<string, unknown>): Lesson {
  let detector: Detector = null;
  try { detector = r.detector_json ? JSON.parse(String(r.detector_json)) as Detector : null; } catch { detector = null; }
  let counters = { hit: 0, failure: 0, recall: 0 };
  try { counters = { ...counters, ...JSON.parse(String(r.counters_json ?? "{}")) }; } catch { /* 保留默认 */ }
  const resident = !!r.resident;
  const det = r.detector_json ? String(r.detector_json) : null;
  return {
    id: String(r.id), title: String(r.title), advice: r.advice ? String(r.advice) : null,
    severity: toSeverity(r.severity), detector, status: String(r.status) as LessonStatus,
    origin: r.origin ? String(r.origin) : null, scope: String(r.scope),
    counters, last_failure_at: r.last_failure_at ? String(r.last_failure_at) : null,
    created_at: String(r.created_at ?? ""), updated_at: String(r.updated_at ?? r.created_at ?? ""),
    resident, criticalCandidate: !!r.critical_candidate,
    channel: (r.channel as Channel | undefined) || deriveChannel(resident, det),
  };
}

function all(sql: string, ...params: unknown[]): Lesson[] {
  return (getLessonsDb().prepare(sql).all(...params) as unknown as Record<string, unknown>[]).map(rowToLesson);
}

// ---------- 查询 ----------

/** ③ 匹配池 / ④ 判别池: active + scope 命中 */
export function listActiveLessons(scope: string): Lesson[] {
  return all("SELECT * FROM lessons WHERE status = 'active' AND scope IN ('global', ?) ORDER BY rowid", scope);
}
/** ④ 判别池: 仅语义层(无触发词, 只能模型判; 设计 §8.1 P2) */
export function listSemanticLessons(scope: string): Lesson[] {
  return listActiveLessons(scope).filter((l) => l.channel === "semantic");
}
export function listLessonsByStatus(status: LessonStatus): Lesson[] {
  return all("SELECT * FROM lessons WHERE status = ? ORDER BY rowid", status);
}
export function getLesson(id: string): Lesson | undefined {
  const r = getLessonsDb().prepare("SELECT * FROM lessons WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return r ? rowToLesson(r) : undefined;
}
/** 按标题/建议关键词找教训(未归档在前; 多词空格拆, 任一词命中) */
export function searchLessons(kw: string): Lesson[] {
  const terms = kw.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const w of terms) {
    conds.push("title LIKE ? OR advice LIKE ?");
    params.push(`%${w}%`, `%${w}%`);
  }
  return all(`SELECT * FROM lessons WHERE (${conds.join(" OR ")}) AND status != 'archived' ORDER BY rowid`, ...params);
}
/** 教训库规模(不列名单: 命中时全文自然来; 只给计数让 agent 知道有 recall) */
export function lessonCounts(scope: string): { global: number; project: number; critical: number; byChannel: Record<Channel, number> } {
  const q = (sql: string, ...p: unknown[]) => Number((getLessonsDb().prepare(sql).get(...p) as { n: number } | undefined)?.n ?? 0);
  const db = getLessonsDb();
  const ch = db.prepare("SELECT channel, COUNT(*) n FROM lessons WHERE status='active' AND scope IN ('global', ?) GROUP BY channel").all(scope) as unknown as Array<{ channel: Channel | null; n: number }>;
  const byChannel: Record<Channel, number> = { resident: 0, keyword: 0, semantic: 0 };
  for (const r of ch) byChannel[r.channel ?? "semantic"] += Number(r.n);
  return {
    global: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND scope='global'"),
    project: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND scope=?", scope),
    critical: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND severity='critical' AND scope IN ('global', ?)", scope),
    byChannel,
  };
}

// ---------- 常驻(① 通道): 行为准则每轮在场; 按字符预算装, 按入库序, 不排序不淘汰 ----------

/** 装载段总预算(字符): 各段按序装, 不够砍后面; 尾行报未装数 */
export const OPEN_BUDGET = 4000;
export const RESIDENT_BUDGET_RATIO = 0.30; // 常驻教训占装载段 30%(≈1200 字)
/** 单次命中注入段预算(字符) */
export const SEG_BUDGET = 1200;

export function residentCharBudget(): number { return Math.floor(OPEN_BUDGET * RESIDENT_BUDGET_RATIO); }

export function residentLine(l: Lesson): string {
  return `- ${l.id} ${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").trim().slice(0, 200)}`;
}

/** 按字符预算装常驻: 返回已装列表 + 未装数 + 实占字符(未装的仍在库里, 原通道照常生效) */
export function listResidentLessons(scope: string, charBudget = residentCharBudget()): { list: Lesson[]; hidden: number; chars: number } {
  const rows = all("SELECT * FROM lessons WHERE status = 'active' AND resident = 1 AND scope IN ('global', ?) ORDER BY rowid", scope);
  const list: Lesson[] = [];
  let chars = 0;
  for (const l of rows) {
    const line = residentLine(l);
    if (list.length && chars + line.length > charBudget) break;
    list.push(l);
    chars += line.length + 1;
  }
  return { list, hidden: rows.length - list.length, chars };
}

function writeChannel(id: string): void {
  const l = getLesson(id);
  if (l) getLessonsDb().prepare("UPDATE lessons SET channel = ? WHERE id = ?").run(deriveChannel(l.resident, l.detector ? JSON.stringify(l.detector) : null), id);
}

/** 钉/解钉常驻(一句话可改: 「把这条常驻」/「别每次都提」); 返回当前常驻总数与总字符 */
export function setLessonResident(id: string, resident: boolean): { count: number; chars: number; over: boolean } {
  getLessonsDb().prepare("UPDATE lessons SET resident = ?, updated_at = ? WHERE id = ?").run(resident ? 1 : 0, now(), id);
  writeChannel(id);
  const row = getLessonsDb().prepare("SELECT scope FROM lessons WHERE id = ?").get(id) as { scope: string } | undefined;
  if (!row) return { count: 0, chars: 0, over: false };
  const r = listResidentLessons(row.scope, Infinity);
  return { count: r.list.length, chars: r.chars, over: r.chars > residentCharBudget() };
}

/** 自动常驻规则(设计 §8.7): semantic 且 failure≥1 → 上; keyword 且 failure≥2 且 hit/failure<10 → 上; 常驻中 30 天 failure=0 且 hit<5 → 下 */
export function autoResident(scope: string): { on: Lesson[]; off: Lesson[] } {
  const on: Lesson[] = [];
  const off: Lesson[] = [];
  for (const l of listActiveLessons(scope)) {
    if (isVetoed(`sev:${l.id}`)) continue;
    const f = l.counters.failure, h = l.counters.hit;
    if (!l.resident) {
      const want = (l.channel === "semantic" && f >= 1) || (l.channel === "keyword" && f >= 2 && h / Math.max(1, f) < 10);
      if (want) {
        setLessonResident(l.id, true);
        on.push(getLesson(l.id)!);
        logAction(scope, "resident_on", `「${l.title}」改为每轮提醒(出错 ${f} 次)`);
      }
    } else {
      // 常驻中: 只看数据(不区分原通道)
      const anchor = l.last_failure_at || l.created_at;
      const quiet = anchor ? Date.now() - Date.parse(anchor) >= 30 * 86_400_000 : false;
      if (quiet && f === 0 && h < 5 && l.origin !== "user" && !l.criticalCandidate) {
        setLessonResident(l.id, false);
        off.push(getLesson(l.id)!);
        logAction(scope, "resident_off", `「${l.title}」不再每轮提醒`);
      }
    }
  }
  return { on, off };
}

/** 长期零命中的教训(场景已消失的信号; 仅查询用, 不参与任何注入裁剪) */
export const DORMANT_MIN_HITS = 20;
export const DORMANT_QUIET_DAYS = 30;
export function isLessonDormant(l: Lesson): boolean {
  if (l.severity === "critical") return false;
  if ((l.counters.hit ?? 0) < DORMANT_MIN_HITS || (l.counters.failure ?? 0) !== 0) return false;
  const anchor = l.last_failure_at || l.created_at;
  return !!anchor && Date.now() - Date.parse(anchor) >= DORMANT_QUIET_DAYS * 86_400_000;
}

// ---------- 状态与计数 ----------

export function setLessonStatus(id: string, status: LessonStatus): void {
  getLessonsDb().prepare("UPDATE lessons SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), id);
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
  getLessonsDb().prepare("INSERT INTO failure_log(ts, project, lesson_id, cluster, evidence) VALUES (?,?,?,?,?)").run(now(), project, lessonId, cluster, evidence.slice(0, 200));
}

/** 否决(用户一句「这条不对」/「别再提 X」): 30 天内不自动升降级、同 pattern 不再起草 */
const VETO_MS = 30 * 86_400_000;
function isVetoed(key: string): boolean {
  const r = getLessonsDb().prepare("SELECT until FROM lesson_veto WHERE key = ?").get(key) as { until: string } | undefined;
  return !!r && Date.parse(r.until) > Date.now();
}
function addVeto(key: string, scope: string): void {
  getLessonsDb().prepare("INSERT OR REPLACE INTO lesson_veto(key, scope, until) VALUES (?,?,?)").run(key, scope, new Date(Date.now() + VETO_MS).toISOString());
}

/** 规则命中记账: hit++; 不可逆族(按实际命中的命令文本判, 不靠 pattern 字面) high 教训第二次真实命中 → critical(硬闸生效), 推送告知 */
export function recordLessonHit(id: string, matched?: string): Lesson | undefined {
  bumpLessonCounter(id, "hit");
  let l = getLesson(id);
  if (!l || l.status !== "active") return l;
  if (!l.criticalCandidate && l.severity === "high" && matched && IRREVERSIBLE_RE.test(matched)) {
    getLessonsDb().prepare("UPDATE lessons SET critical_candidate = 1 WHERE id = ?").run(id);
    l = getLesson(id)!;
  }
  if (l.criticalCandidate && l.severity === "high" && l.counters.hit >= 2 && !isVetoed(`sev:${id}`)) {
    getLessonsDb().prepare("UPDATE lessons SET severity = 'critical' WHERE id = ?").run(id);
    logAction(l.scope, "lesson_promote", `「${l.title}」已升硬闸, 下次直接拦`);
    return getLesson(id);
  }
  return l;
}

/** failure 确定性记账: 注入后同会话再犯 / 命中后紧跟纠正 / 审查判 halt·correct; 达阈值自动升级(可否决) */
export function recordLessonFailure(id: string, project: string, why: string): Lesson | undefined {
  bumpLessonCounter(id, "failure");
  writeFailureLog(project, id, null, why);
  const l = getLesson(id);
  if (!l || l.status !== "active" || isVetoed(`sev:${id}`)) return l;
  if (l.counters.failure >= 3 && l.severity !== "critical") {
    const next: Severity = up1(l.severity);
    const toCritical = l.severity === "high" && l.criticalCandidate;
    getLessonsDb().prepare("UPDATE lessons SET severity = ? WHERE id = ?").run(toCritical ? "critical" : next, id);
    logAction(l.scope, "lesson_promote", toCritical ? `「${l.title}」已升硬闸, 下次直接拦(出错 ${l.counters.failure} 次)` : `「${l.title}」级别升为 ${next}(出错 ${l.counters.failure} 次)`);
    return getLesson(id);
  }
  return l;
}

/** 用户否决: 归档 + 否决标记(同 pattern 30 天不再起草) */
export function rejectLesson(id: string, why: string): boolean {
  const l = getLesson(id);
  if (!l || l.status !== "active") return false;
  setLessonStatus(id, "archived");
  addVeto(`sev:${id}`, l.scope);
  const pat = normalizePattern(l.detector ? JSON.stringify(l.detector) : null);
  if (pat) addVeto(`pattern:${pat}`, l.scope);
  writeFailureLog(l.scope, id, "user-reject", why);
  logAction(l.scope, "lesson_reject", `已撤下教训「${l.title}」, 30 天内不再自动加回`);
  return true;
}

// ---------- 注入配额: 命中计数 ≠ 注入(防同一条重复轰炸; 不裁库) ----------

export function injectionQuota(severity: Severity): number {
  if (severity === "critical") return Infinity;
  if (severity === "high") return 3;
  if (severity === "medium") return 2;
  return 1;
}

// ---------- detector 构造与门禁 ----------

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

/** 不可逆操作族: high + 命中 → critical_candidate; 第二次真实命中自动升 critical 进硬闸 */
export const IRREVERSIBLE_RE = /rm -rf|svn delete|git rm|git push|drop table|truncate|delete from|update \w+ set|pkill|kill -9|redis-cli (del|flush)|format|mkfs|dd if=/i;

const BUILTIN_NAMES: BuiltinName[] = ["edit-before-read", "consecutive-edit", "analysis-then-edit", "no-task-ledger"];
export function normalizePattern(det: string | null): string | null {
  try {
    const d = JSON.parse(det ?? "null") as { pattern?: string } | null;
    return d?.pattern ? d.pattern.split("|").map((s) => s.trim()).sort().join("|") : null;
  } catch { return null; }
}
export function bigrams(s: string): Set<string> {
  const t = s.replace(/[\s\p{P}]/gu, "");
  const o = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) o.add(t.slice(i, i + 2));
  return o;
}
/** 标题 bigram Jaccard */
export function titleSimilar(a: string, b: string): number {
  const x = bigrams(a), y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / (x.size + y.size - inter);
}

/** 全局规则条文(门禁第四查: 已在 AGENTS.md 里的规则不重复占上下文); 每行一条, 缓存 5 分钟 */
const DEFAULT_AGENTS_PATH = join(homedir(), ".pi", "agent", "AGENTS.md");
let agentsCache: { at: number; path: string; rules: string[] } | null = null;
export function agentsRules(): string[] {
  const path = process.env.CARLIBER_AGENTS_MD ?? DEFAULT_AGENTS_PATH; // 函数内读: 测试可在 import 后设置
  if (agentsCache && agentsCache.path === path && Date.now() - agentsCache.at < 300_000) return agentsCache.rules;
  let rules: string[] = [];
  try {
    rules = readFileSync(path, "utf8").split("\n")
      .map((l) => l.replace(/^[>\s]*([-*]\s+|\d+\.\s+|#+\s*)?/, "").replace(/\*\*/g, "").trim())
      .filter((l) => l.length >= 8 && !/^\|[-: |]+\|$/.test(l));
  } catch { rules = []; }
  agentsCache = { at: Date.now(), path, rules };
  return rules;
}

export type GateVerdict = { ok: true } | { ok: false; reason: string; dupOf?: string };

/**
 * 入库门禁(advisor/纠正起草必过; 用户令写免):
 *  ① detector 合法(可编译 / 非裸泛词 / builtin 白名单) ② advice 可执行(非空 ≤3 行)
 *  ③ 查重(同 pattern / 标题 Jaccard≥0.6 / 24h 同 scope 同级语义层) ④ 与全局规则去重(标题 Jaccard≥0.6)
 *  另: 被 veto 的 pattern 不再起草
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
    const pat = normalizePattern(detectorJson);
    if (pat && isVetoed(`pattern:${pat}`)) return { ok: false, reason: "同 pattern 的教训 30 天内被否决过" };
  }
  const lines = (advice ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return { ok: false, reason: "advice 为空" };
  if (lines.length > 3) return { ok: false, reason: `advice ${lines.length} 行 > 3 行(须是可执行指令非叙述)` };

  const bg = bigrams(title);
  const dayAgo = Date.now() - 86_400_000;
  for (const r of getLessonsDb().prepare("SELECT id, title, detector_json, severity, created_at, status FROM lessons WHERE status = 'active' AND scope IN (?, 'global')")
    .all(scope) as unknown as Array<{ id: string; title: string; detector_json: string | null; severity: string; created_at: string; status: string }>) {
    const pat = normalizePattern(detectorJson);
    if (pat && normalizePattern(r.detector_json) === pat) return { ok: false, reason: "与已有教训同触发词", dupOf: r.id };
    const sim = titleSimilar(title, r.title);
    if (sim >= 0.6) return { ok: false, reason: "与已有教训标题近似", dupOf: r.id };
    if (r.created_at && Date.parse(r.created_at) >= dayAgo && r.severity === severity && !detectorJson && !r.detector_json && sim >= 0.3) {
      return { ok: false, reason: "近 24h 同 scope 同级且近义的语义层教训已存在, 请合并", dupOf: r.id };
    }
  }
  for (const rule of agentsRules()) {
    if (bg.size) {
      const rb = bigrams(rule);
      let inter = 0;
      for (const g of bg) if (rb.has(g)) inter++;
      if (inter / bg.size >= 0.8) return { ok: false, reason: "全局规则(AGENTS.md)已有同义条款, 不重复占上下文" };
    }
  }
  return { ok: true };
}

/** 门禁留痕(不占教训库) */
export function writeGateLog(title: string, reason: string, scope: string): void {
  getLessonsDb().prepare("INSERT INTO gate_log(ts, title, reason, scope) VALUES (?,?,?,?)").run(now(), title.slice(0, 80), reason.slice(0, 200), scope);
}

// ---------- 落库(零 pending) ----------

/** 落库即 active(用户 12-17: 「批也不应该让我批, 做好一切然后问我是否同意」) */
export function resolveDraftStatus(_severity: Severity, _detectorJson: string | null, _origin: string): LessonStatus {
  return "active";
}

export type InsertResult =
  | { ok: true; id: string; status: LessonStatus }
  | { ok: false; reason: string; dupOf?: string };

/**
 * 落库唯一入口。origin: user(用户令写, 免门禁) | advisor(轮末/审查起草) | correction(纠正信号起草: 行为准则类自动常驻)
 * channel 自动: resident(常驻) / keyword(有 detector) / semantic(无 detector)
 */
export function insertLessonDraft(title: string, advice: string, severity: string, scope: string, detectorJson: string | null = null, origin: "advisor" | "user" | "correction" = "advisor"): InsertResult {
  const sev = toSeverity(severity);
  if (origin !== "user") {
    const gate = lessonGate(title, advice, detectorJson, scope, sev);
    if (!gate.ok) { writeGateLog(title, gate.reason, scope); return { ok: false, reason: gate.reason, dupOf: gate.dupOf }; }
  }
  const id = `l:draft-${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 5)}`;
  // 纠正信号起草的行为准则(无触发词)→ 常驻: 语义类靠小模型不可靠, 每轮在场最稳(设计 §8.7)
  const resident = origin === "correction" && !detectorJson ? 1 : 0;
  const candidate = sev === "high" && !!detectorJson && IRREVERSIBLE_RE.test(JSON.parse(detectorJson).pattern ?? "") ? 1 : 0;
  getLessonsDb().prepare(
    "INSERT INTO lessons(id, title, advice, severity, detector_json, status, origin, scope, counters_json, created_at, updated_at, resident, critical_candidate, channel) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(id, title, advice, sev, detectorJson, "active", origin, scope, '{"hit":0,"failure":0,"recall":0}', now(), now(), resident, candidate, deriveChannel(!!resident, detectorJson));
  logAction(scope, "lesson_new", title);
  return { ok: true, id, status: "active" };
}

// ---------- 定期梳理(纯确定性, 无模型; 每 scope 7 天; 开账时检查) ----------

export const DEAD_LESSON_DAYS = 30;
export const SWEEP_INTERVAL_MS = 7 * 86_400_000;

function metaGet(key: string): string | null {
  return (getLessonsDb().prepare("SELECT val FROM meta WHERE key = ?").get(key) as { val: string } | undefined)?.val ?? null;
}
function metaSet(key: string, val: string): void {
  getLessonsDb().prepare("INSERT OR REPLACE INTO meta(key, val) VALUES (?,?)").run(key, val);
}
export function lessonSweepDue(scope: string): boolean {
  const last = metaGet(`sweep:${scope}`);
  return !last || Date.now() - Date.parse(last) >= SWEEP_INTERVAL_MS;
}

/** 死教训 = hit=0 且创建 >30 天(场景已消失); 常驻/硬闸不回收 */
export function sweepDeadLessons(scope: string): string[] {
  const cutoff = new Date(Date.now() - DEAD_LESSON_DAYS * 86_400_000).toISOString();
  const rows = getLessonsDb().prepare(
    `SELECT id, title FROM lessons WHERE status='active' AND scope IN (?, 'global') AND resident=0 AND severity!='critical'
       AND json_extract(counters_json,'$.hit')=0 AND created_at < ?`,
  ).all(scope, cutoff) as unknown as Array<{ id: string; title: string }>;
  for (const r of rows) {
    setLessonStatus(r.id, "archived");
    logAction(scope, "lesson_archive", r.title);
  }
  return rows.map((r) => r.id);
}

/** 确定性合并: 同归一化 pattern, 或同 scope 标题 Jaccard≥0.6 → 两条并一条(留命中多的, counters 相加, 另一条归档可恢复) */
function mergeDuplicates(scope: string): number {
  const pool = listActiveLessons(scope);
  let merged = 0;
  for (let i = 0; i < pool.length; i++) {
    const a = pool[i];
    if (getLesson(a.id)?.status !== "active") continue;
    for (let j = i + 1; j < pool.length; j++) {
      const b = pool[j];
      if (getLesson(b.id)?.status !== "active") continue;
      if (a.channel !== "semantic" || b.channel !== "semantic") {
        // 关键词类: 只认同 pattern
        const pa = normalizePattern(a.detector ? JSON.stringify(a.detector) : null);
        const pb = normalizePattern(b.detector ? JSON.stringify(b.detector) : null);
        if (!pa || pa !== pb) continue;
      } else if (titleSimilar(a.title, b.title) < 0.6) {
        continue;
      }
      const [keep, drop] = a.counters.hit >= b.counters.hit ? [a, b] : [b, a];
      const c = { hit: keep.counters.hit + drop.counters.hit, failure: keep.counters.failure + drop.counters.failure, recall: keep.counters.recall + drop.counters.recall };
      getLessonsDb().prepare("UPDATE lessons SET counters_json = ? WHERE id = ?").run(JSON.stringify(c), keep.id);
      setLessonStatus(drop.id, "archived");
      logAction(scope, "lesson_merge", `把「${drop.title}」并入「${keep.title}」`);
      merged++;
    }
  }
  return merged;
}

/** 规则升降级: failure≥3 升一级(不可逆族 high → critical); 30 天零失败且 hit≥50 降一级; critical 不自动降; 均可被否决 */
function promoteDemote(scope: string): { promoted: number; demoted: number } {
  let promoted = 0, demoted = 0;
  for (const l of listActiveLessons(scope)) {
    if (isVetoed(`sev:${l.id}`)) continue;
    if (l.counters.failure >= 3 && l.severity !== "critical" && l.counters.failure % 3 === 0) {
      const toCritical = l.severity === "high" && l.criticalCandidate;
      const next: Severity = up1(l.severity);
      getLessonsDb().prepare("UPDATE lessons SET severity = ? WHERE id = ?").run(toCritical ? "critical" : next, l.id);
      logAction(scope, "lesson_promote", toCritical ? `「${l.title}」已升硬闸, 下次直接拦(出错 ${l.counters.failure} 次)` : `「${l.title}」级别升为 ${next}(出错 ${l.counters.failure} 次)`);
      promoted++;
    } else if (l.severity !== "critical" && l.severity !== "low") {
      const anchor = l.last_failure_at || l.created_at;
      const quietDays = anchor ? (Date.now() - Date.parse(anchor)) / 86_400_000 : 0;
      // 30 天零失败: 以 last_failure_at 距今 ≥30 天为准
      if (quietDays >= 30 && l.counters.hit >= 50 && l.counters.failure === 0) {
        const next: Severity = down1(l.severity);
        getLessonsDb().prepare("UPDATE lessons SET severity = ? WHERE id = ?").run(next, l.id);
        logAction(scope, "lesson_demote", `「${l.title}」已内化, 降为 ${next}`);
        demoted++;
      }
    }
  }
  return { promoted, demoted };
}

/** 语义层转关键词层: 历史判中时记录的行为片段里同一 token 出现 ≥3 次 → 自动补 detector */
function semanticToKeyword(scope: string): number {
  const rows = getLessonsDb().prepare(
    "SELECT lesson_id, trigger_txt FROM reminder_log WHERE project IN (?, 'global') AND trigger_txt LIKE '%«%' AND lesson_id IS NOT NULL",
  ).all(scope) as unknown as Array<{ lesson_id: string; trigger_txt: string | null }>;
  const tokens = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const m = r.trigger_txt?.match(/«([^»]+)»/);
    if (!m) continue;
    const tok = m[1].trim();
    if (tok.length < 3) continue;
    if (!tokens.has(r.lesson_id)) tokens.set(r.lesson_id, new Map());
    const t = tokens.get(r.lesson_id)!;
    t.set(tok, (t.get(tok) ?? 0) + 1);
  }
  let n = 0;
  for (const [id, t] of tokens) {
    const l = getLesson(id);
    if (!l || l.channel !== "semantic" || l.status !== "active") continue;
    const tok = [...t.entries()].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!tok) continue;
    const det = buildDetectorJson([tok]);
    if (!det) continue;
    getLessonsDb().prepare("UPDATE lessons SET detector_json = ? WHERE id = ?").run(det, id);
    writeChannel(id);
    logAction(scope, "sweep", `「${l.title}」找到了稳定触发词, 改为命中时提醒`);
    n++;
  }
  return n;
}

export interface SweepResult { archived: number; merged: number; promoted: number; demoted: number; keyworded: number; residentOn: number; residentOff: number }

/** 定期梳理入口: 闸门到期才跑; 结果全部进推送 */
export function lessonSweep(scope: string, force = false): SweepResult | null {
  if (!force && !lessonSweepDue(scope)) return null;
  const archived = sweepDeadLessons(scope).length;
  const merged = mergeDuplicates(scope);
  const { promoted, demoted } = promoteDemote(scope);
  const keyworded = semanticToKeyword(scope);
  const res = autoResident(scope);
  metaSet(`sweep:${scope}`, now());
  return { archived, merged, promoted, demoted, keyworded, residentOn: res.on.length, residentOff: res.off.length };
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
  // 6 列 6 值: 此前各版少传 kind(真库存量 kind=0.0/1.0 的脏行即此错)
  const db = getLessonsDb();
  db.prepare("INSERT INTO call_log(ts, kind, ok, ms, detail, error) VALUES (?,?,?,?,?,?)").run(now(), kind, ok ? 1 : 0, ms, detail ?? null, error ?? null);
  // 滚动清理: 每天首笔时删 30 天前旧行(防无限增长)
  const today = now().slice(0, 10);
  if (metaGet("cleanup:call_log") !== today) {
    db.prepare("DELETE FROM call_log WHERE ts < datetime('now', '-30 day')").run();
    metaSet("cleanup:call_log", today);
  }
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
    noiseRate: marked.n ? `${marked.noise ?? 0}/${marked.n}` : "0/0",
    topLessons: lessons.map((r) => ({ lesson: r.lesson_id, n: r.n, noise: r.noise ?? 0, useful: r.useful ?? 0 })),
    calls: calls.map((r) => ({ kind: r.kind, n: r.n, ok: r.ok ?? 0, avgMs: Math.round(Number(r.ms ?? 0)) })),
    gateRejected: gate,
  };
}

/** 教训库总览(/memory 用) */
export function lessonStats(scope: string): Record<string, unknown> {
  const db = getLessonsDb();
  const q = (sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as Record<string, unknown>;
  const c = lessonCounts(scope);
  return {
    active: q("SELECT COUNT(*) n FROM lessons WHERE status='active'")?.n,
    archived: q("SELECT COUNT(*) n FROM lessons WHERE status='archived'")?.n,
    resident: q("SELECT COUNT(*) n FROM lessons WHERE status='active' AND resident=1")?.n,
    critical: c.critical,
    bySeverity: db.prepare("SELECT severity, COUNT(*) n FROM lessons WHERE status='active' GROUP BY severity").all(),
    byChannel: c.byChannel,
  };
}
