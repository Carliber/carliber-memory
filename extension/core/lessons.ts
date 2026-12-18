/**
 * lessons.ts — 教训生命周期 (v6 §7): 门禁四查 / delivery 通道 / 配额 / 计数 / 升降级 / 自动常驻 / 梳理 / 否决
 *
 * 规则: 过门禁即 active(零 pending); critical 只能由「不可逆族 + high + 真实命中≥2」产生;
 * 升级每次只升一级(failure 阈值 3,6,9…记在 promotedAt); 模型永不直接改状态。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDb, now } from "./base.ts";
import { counterInc, getRec, insertRec, listRecs, metaGet, metaSet, updateRec, type Rec } from "./store.ts";
import { logAction } from "./actions.ts";
import { bigrams } from "./scope.ts";

export type Severity = "critical" | "high" | "medium" | "low";
export type Trigger =
  | { type: "argsRegex"; tools: string[]; pattern: string }
  | { type: "builtin"; name: string }
  | { type: "semantic" };
export type Delivery = "always" | "hit" | "semantic";

export interface Lesson {
  id: string; scope: string; title: string; advice: string;
  trigger: Trigger; delivery: Delivery; severity: Severity; origin: string; status: string;
  counters: { hit: number; failure: number; recall: number };
  promotedAt: number[]; criticalCandidate: boolean;
  created_at: string; updated_at: string | null;
}

export const BUILTIN_NAMES = ["edit-before-read", "consecutive-edit", "analysis-then-edit", "no-task-ledger"];
export const RESIDENT_BUDGET = 900;
export const DORMANT_DAYS = 30;
export const SWEEP_INTERVAL_MS = 7 * 86_400_000;
export const VETO_MS = 30 * 86_400_000;
export const IRREVERSIBLE_RE = /rm -rf|svn delete|git rm|git push|drop table|truncate|delete from|update \w+ set|pkill|kill -9|redis-cli (del|flush)|format|mkfs|dd if=/i;
const SEVS: Severity[] = ["critical", "high", "medium", "low"];

export function toSeverity(s: unknown): Severity {
  return SEVS.includes(s as Severity) ? (s as Severity) : "medium";
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function recToLesson(r: Rec): Lesson {
  const d = r.data ?? {};
  return {
    id: r.id, scope: r.scope, title: r.title, advice: r.body ?? "",
    trigger: (d.trigger ?? { type: "semantic" }) as Trigger,
    delivery: (d.delivery ?? "semantic") as Delivery,
    severity: toSeverity(d.severity), origin: String(d.origin ?? "agent"), status: r.status,
    counters: {
      hit: Number(r.counters?.hit ?? 0), failure: Number(r.counters?.failure ?? 0), recall: Number(r.counters?.recall ?? 0),
    },
    promotedAt: Array.isArray(d.promotedAt) ? d.promotedAt.map(Number) : [],
    criticalCandidate: !!d.criticalCandidate,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function getLesson(id: string): Lesson | undefined {
  const r = getRec(id);
  return r && r.kind === "lesson" ? recToLesson(r) : undefined;
}

export function listActiveLessons(scope: string): Lesson[] {
  return listRecs("lesson", { scopes: ["global", scope], statuses: ["active"] }).map(recToLesson);
}

export function listSemanticLessons(scope: string): Lesson[] {
  return listActiveLessons(scope).filter((l) => l.trigger.type === "semantic");
}

export function lessonCounts(scope: string): { global: number; project: number; critical: number } {
  const all = listRecs("lesson", { scopes: ["global", scope], statuses: ["active"] }).map(recToLesson);
  return {
    global: all.filter((l) => l.scope === "global").length,
    project: all.filter((l) => l.scope === scope).length,
    critical: all.filter((l) => l.severity === "critical").length,
  };
}

/** 常驻教训(always): 按入库序装, 字符预算装, 不排序不淘汰; 装不下的仍在库里(原通道照常) */
export function listResidentLessons(scope: string, charBudget = RESIDENT_BUDGET): { list: Lesson[]; hidden: number; chars: number } {
  const rows = listRecs("lesson", { scopes: ["global", scope], statuses: ["active"] }).filter((r) => (r.data?.delivery ?? "") === "always");
  const list: Lesson[] = [];
  let chars = 0;
  for (const r of rows) {
    const l = recToLesson(r);
    const line = `- ${l.title}: ${l.advice.replace(/\s+/g, " ").trim().slice(0, 200)}`;
    if (list.length && chars + line.length + 1 > charBudget) break;
    list.push(l);
    chars += line.length + 1;
  }
  return { list, hidden: rows.length - list.length, chars };
}

/** 每会话注入配额: low 1 / medium 2 / high 3 / critical 不限 */
export function quotaFor(sev: Severity): number {
  if (sev === "critical") return Infinity;
  if (sev === "high") return 3;
  if (sev === "medium") return 2;
  return 1;
}

// ---------- 门禁 ----------

export function normalizePattern(t: Trigger): string | null {
  if (t.type !== "argsRegex") return null;
  return t.pattern.split("|").map((s) => s.trim()).sort().join("|");
}

export function titleSimilar(a: string, b: string): number {
  const x = bigrams(a);
  const y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / (x.size + y.size - inter);
}

const VAGUE_TOKENS = new Set([
  "write", "read", "edit", "file", "backup", "data", "tmp", "test", "cp", "ssh", "rm", "python3", "python",
  "grep", "find", "ls", "cat", "mv", "mkdir", "touch", "原型", "大屏", "透明", "待拍板",
]);
export function isVaguePattern(pattern: string): boolean {
  return pattern.split("|").map((s) => s.trim().toLowerCase()).some((tok) => VAGUE_TOKENS.has(tok));
}

export function agentsRules(): string[] {
  const path = process.env.CARLIBER_AGENTS_MD ?? join(homedir(), ".pi", "agent", "AGENTS.md");
  try {
    return readFileSync(path, "utf8").split("\n")
      .map((l) => l.replace(/^[>\s]*([-*]\s+|\d+\.\s+|#+\s*)?/, "").replace(/\*\*/g, "").trim())
      .filter((l) => l.length >= 8 && !/^\|[-: |]+\|$/.test(l));
  } catch { return []; }
}

export interface GateResult { ok: boolean; reason?: string; dupOf?: string }

/** 规范化(去空白/标点/小写) */
const normText = (s: string) => String(s ?? "").replace(/[\s\p{P}]/gu, "").toLowerCase();
/** 可执行线索: 命令/path/「先…再…」/禁/必须 等 (v7 门禁) */
/** 可执行线索: 命令/path/「先…再…」/禁/必须/具体动作(两字以上); 修 F1.4: 不再收单字 别/只/改/写/读/删/跑(空泛句「下次别这样了」不得过) */
const EXECUTABLE_RE = /(先.{0,30}再|[\/\\][\w.\-]+|\b(?:node|npm|git|svn|bash|grep|read|edit|write|task|recall|retain|diary|project|context_note|mvn|rm)\b|禁|必须|不得|不要|务必|检查|确认|列出|调用|执行|核对|备份|修改|读取|写入|删除|先查|先读|不能)/;

/** advice 与最近一条用户消息规范化 bigram Dice >= 0.6 -> 视为复述原话 */
export function adviceRestatesUser(advice: string, lastUserMessage?: string): boolean {
  if (!lastUserMessage) return false;
  const a = normText(advice).replace(/^按用户纠正执行/, "");
  const u = normText(lastUserMessage);
  if (!a || !u) return false;
  const x = bigrams(a); const y = bigrams(u);
  if (!x.size || !y.size) return false;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return (2 * inter) / (x.size + y.size) >= 0.6;
}

export function gateLesson(title: string, advice: string, trigger: Trigger, scope: string, severity: Severity, lastUserMessage?: string): GateResult {
  // ⓪ v7: title 禁「纠正: 原话」前缀 (agent 应写可执行标题)
  if (/^纠正\s*[:：]/.test(title.trim())) return { ok: false, reason: "title 禁「纠正: 原话」前缀, 请写可执行标题" };
  // ① trigger 合法
  if (trigger.type === "argsRegex") {
    if (!trigger.pattern || !trigger.pattern.trim()) return { ok: false, reason: "argsRegex pattern 为空(永不触发的死条)" };
    try { new RegExp(trigger.pattern); } catch (e) { return { ok: false, reason: `pattern 不可编译: ${String(e).slice(0, 60)}` }; }
    if (isVaguePattern(trigger.pattern)) return { ok: false, reason: `pattern 含裸泛词, 请精确化(加参数/后缀): ${trigger.pattern}` };
  } else if (trigger.type === "builtin") {
    if (!BUILTIN_NAMES.includes(trigger.name)) return { ok: false, reason: `builtin 名不在白名单: ${trigger.name}` };
  } else if (trigger.type !== "semantic") {
    return { ok: false, reason: "trigger 类型未知" };
  }
  // ② advice 可执行
  const lines = (advice ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return { ok: false, reason: "advice 为空" };
  if (lines.length > 3) return { ok: false, reason: `advice ${lines.length} 行 > 3 行(须是可执行指令非叙述)` };
  if (lastUserMessage && adviceRestatesUser(advice, lastUserMessage)) return { ok: false, reason: "advice 是用户原话复述" };
  if (!EXECUTABLE_RE.test(advice)) return { ok: false, reason: "advice 缺可执行线索(命令/path/先…再…/禁/必须)" };
  const pat = normalizePattern(trigger);
  if (pat && isVetoed(`pat:${pat}`)) return { ok: false, reason: "同触发词的教训 30 天内被否决过" };
  const ntitle = title.replace(/\s+/g, " ").trim().toLowerCase();
  if (isVetoed(`title:${scope}:${ntitle}`) || isVetoed(`title:global:${ntitle}`)) return { ok: false, reason: "同标题教训 30 天内被否决过" };
  // ③ 查重
  const dayAgo = Date.now() - 86_400_000;
  for (const r of listRecs("lesson", { scopes: ["global", scope], statuses: ["active"] })) {
    const ex = recToLesson(r);
    const ep = normalizePattern(ex.trigger);
    if (pat && ep === pat) return { ok: false, reason: "与已有教训同触发词", dupOf: ex.id };
    const sim = titleSimilar(title, ex.title);
    if (sim >= 0.6) return { ok: false, reason: "与已有教训标题近似", dupOf: ex.id };
    if (Date.parse(ex.created_at) >= dayAgo && ex.severity === severity && trigger.type === "semantic" && ex.trigger.type === "semantic" && sim >= 0.3) {
      return { ok: false, reason: "近 24h 同 scope 同级且近义的语义层教训已存在, 请合并", dupOf: ex.id };
    }
  }
  // ④ 与全局规则去重(标题 bigram 覆盖率 ≥0.8)
  const bg = bigrams(title);
  if (bg.size) {
    for (const rule of agentsRules()) {
      const rb = bigrams(rule);
      let hit = 0;
      for (const g of bg) if (rb.has(g)) hit++;
      if (hit / bg.size >= 0.8) return { ok: false, reason: "全局规则(AGENTS.md)已有同义条款, 不重复占上下文" };
    }
  }
  return { ok: true };
}

export function writeGateLog(scope: string, title: string, reason: string): void {
  getDb().prepare("INSERT INTO gate_log(ts, scope, title, reason) VALUES (?,?,?,?)").run(now(), scope, title.slice(0, 80), reason.slice(0, 200));
}

// ---------- 落库(零 pending) ----------

export interface InsertLessonInput {
  title: string; advice: string; scope: string;
  severity?: string; keywords?: unknown; trigger?: Trigger; resident?: boolean; origin?: string;
  lastUserMessage?: string; writerModel?: string;
}

export type InsertLessonResult =
  | { ok: true; id: string; delivery: Delivery }
  | { ok: false; reason: string; dupOf?: string };

export function buildTrigger(keywords: unknown): Trigger {
  const kws = (Array.isArray(keywords) ? keywords : [])
    .filter((k) => typeof k === "string" && k.trim().length >= 2).slice(0, 6);
  if (!kws.length) return { type: "semantic" };
  return {
    type: "argsRegex", tools: ["bash", "edit", "write"],
    pattern: kws.map((k) => escapeRegex(String(k).trim())).join("|"),
  };
}

export function insertLesson(input: InsertLessonInput): InsertLessonResult {
  const title = input.title.trim().slice(0, 80);
  if (!title) return { ok: false, reason: "标题为空" };
  const advice = (input.advice ?? "").trim();
  const trigger: Trigger = input.trigger ?? buildTrigger(input.keywords);
  const origin = input.origin ?? "agent";
  // 起草上限 high: 不允许直接建 critical
  let severity = toSeverity(input.severity);
  if (severity === "critical") severity = "high";
  if (origin !== "user") {
    const g = gateLesson(title, advice, trigger, input.scope, severity, input.lastUserMessage);
    if (!g.ok) { writeGateLog(input.scope, title, g.reason ?? "gate"); return { ok: false, reason: g.reason ?? "gate", dupOf: g.dupOf }; }
  }
  // v7 常驻门槛: delivery=always 仅 ① origin=user ② 用户明确要求(resident=true) ③ agent 用户明确说过记住/以后
  // 不再由纠正语义/template 兜底自动常驻
  const delivery: Delivery = input.resident || origin === "user" ? "always" : trigger.type === "semantic" ? "semantic" : "hit";
  const cc = severity === "high" && trigger.type === "argsRegex" && IRREVERSIBLE_RE.test(trigger.pattern) ? 1 : 0;
  const id = `l:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  insertRec({
    id, kind: "lesson", scope: input.scope, status: "active", title, body: advice,
    data: { trigger, delivery, severity, origin, promotedAt: [], criticalCandidate: cc, ...(input.writerModel ? { writer_model: input.writerModel } : {}), ...(input.resident ? { user_resident: true } : {}) },
    counters: { hit: 0, failure: 0, recall: 0 }, actor: origin,
  });
  logAction(input.scope, "lesson_new", title);
  return { ok: true, id, delivery };
}

// ---------- 否决 ----------

function isVetoed(key: string): boolean {
  const v = metaGet(`veto:${key}`);
  return !!v && Date.parse(v) > Date.now();
}
function addVeto(key: string): void {
  metaSet(`veto:${key}`, new Date(Date.now() + VETO_MS).toISOString());
}

export function rejectLesson(id: string, why: string): boolean {
  const rec = getRec(id);
  if (!rec || rec.kind !== "lesson" || rec.status !== "active") return false;
  const l = recToLesson(rec);
  updateRec(id, { status: "archived" }, { type: "record.vetoed", actor: "user", extra: { why: why.slice(0, 120) } });
  addVeto(`sev:${id}`);
  const pat = normalizePattern(l.trigger);
  if (pat) addVeto(`pat:${pat}`);
  addVeto(`title:${l.scope}:${l.title.replace(/\s+/g, " ").trim().toLowerCase()}`);
  logAction(l.scope, "lesson_reject", `已撤下教训「${l.title}」, 30 天内不再自动加回`);
  return true;
}

// ---------- 计数与升降级 ----------

/** 命中记账: hit++; 不可逆族 high -> criticalCandidate; 二次真实命中 -> critical(硬闸); 普通教训永不升 critical */
export function recordHit(id: string, snippet?: string): Lesson | undefined {
  let rec = counterInc(id, "hit", 1, snippet ? { snippet: snippet.slice(0, 120) } : {});
  if (!rec) return undefined;
  let l = recToLesson(rec);
  if (l.status !== "active") return l;
  if (l.severity === "high" && !l.criticalCandidate) {
    const patMatches = l.trigger.type === "argsRegex" && IRREVERSIBLE_RE.test(l.trigger.pattern);
    const snipMatches = !!snippet && IRREVERSIBLE_RE.test(snippet);
    if (patMatches || snipMatches) {
      rec = updateRec(id, { data: { ...(getRec(id)!.data ?? {}), criticalCandidate: 1 } }, { type: "record.status", extra: { critical_candidate: true } })!;
      l = recToLesson(rec);
    }
  }
  if (l.criticalCandidate && l.severity === "high" && l.counters.hit >= 2 && !isVetoed(`sev:${id}`)) {
    const d = { ...(getRec(id)!.data ?? {}), severity: "critical" };
    const rec2 = updateRec(id, { data: d }, { type: "record.promoted", extra: { to: "critical" } })!;
    logAction(l.scope, "lesson_promote", `「${l.title}」已升硬闸, 下次直接拦`);
    l = recToLesson(rec2);
  }
  return l;
}

/** 失败记账: failure++; low/medium 每满 3 次只升一级(promotedAt 记录已用阈值); high/critical 不再自动升 */
export function recordFailure(id: string, why: string): Lesson | undefined {
  const rec = counterInc(id, "failure", 1, { why: why.slice(0, 120) });
  if (!rec) return undefined;
  let l = recToLesson(rec);
  if (l.status !== "active" || isVetoed(`sev:${id}`)) return l;
  if (l.severity === "critical" || l.severity === "high") return l;
  const threshold = (l.promotedAt.length + 1) * 3;
  if (l.counters.failure >= threshold) {
    const nextSev: Severity = l.severity === "low" ? "medium" : "high";
    const d = { ...(getRec(id)!.data ?? {}), severity: nextSev, promotedAt: [...l.promotedAt, threshold] };
    const rec2 = updateRec(id, { data: d }, { type: "record.promoted", extra: { to: nextSev, failure: l.counters.failure } })!;
    logAction(l.scope, "lesson_promote", `「${l.title}」级别升为 ${nextSev}(出错 ${l.counters.failure} 次)`);
    l = recToLesson(rec2);
  }
  return l;
}

// ---------- 自动常驻 / 梳理 ----------

export function autoResident(scope: string): { on: string[]; off: string[] } {
  const on: string[] = []; // v7 常驻门槛: 绝不自动转常驻(仅用户明确要求/明确说记住)
  const off: string[] = [];
  for (const r of listRecs("lesson", { scopes: ["global", scope], statuses: ["active"] })) {
    const l = recToLesson(r);
    if (isVetoed(`sev:${l.id}`)) continue;
    const f = l.counters.failure;
    const h = l.counters.hit;
    if (l.delivery === "always") {
      const anchor = Date.parse(l.created_at) || Date.now();
      const quiet = Date.now() - anchor >= DORMANT_DAYS * 86_400_000;
      if (quiet && f === 0 && h < 5 && l.origin !== "user" && l.severity !== "critical" && !r.data?.user_resident) {
        const delivery: Delivery = l.trigger.type === "semantic" ? "semantic" : "hit";
        updateRec(l.id, { data: { ...(getRec(l.id)!.data ?? {}), delivery } }, { type: "record.resident_off" });
        logAction(l.scope, "resident_off", `「${l.title}」不再每轮提醒`);
        off.push(l.id);
      }
    }
  }
  return { on, off };
}

/** 死条归档: hit=0 且 age>30 天 且非常驻非 critical -> archived */
export function sweepDeadLessons(scope: string): string[] {
  const cutoff = Date.now() - DORMANT_DAYS * 86_400_000;
  const out: string[] = [];
  for (const r of listRecs("lesson", { scopes: ["global", scope], statuses: ["active"] })) {
    const l = recToLesson(r);
    if (l.delivery === "always" || l.severity === "critical") continue;
    if (l.counters.hit !== 0) continue;
    if ((Date.parse(l.created_at) || Date.now()) >= cutoff) continue;
    updateRec(l.id, { status: "archived" }, { type: "record.archived", extra: { reason: "dead" } });
    logAction(l.scope, "lesson_archive", l.title);
    out.push(l.id);
  }
  return out;
}

function mergeDuplicates(scope: string): number {
  const pool = listRecs("lesson", { scopes: ["global", scope], statuses: ["active"] }).map(recToLesson);
  const archived = new Set<string>();
  let merged = 0;
  for (let i = 0; i < pool.length; i++) {
    const a = pool[i];
    if (archived.has(a.id) || getRec(a.id)?.status !== "active") continue;
    for (let j = i + 1; j < pool.length; j++) {
      const b = pool[j];
      if (archived.has(b.id) || getRec(b.id)?.status !== "active") continue;
      let same = false;
      if (a.trigger.type === "argsRegex" && b.trigger.type === "argsRegex") {
        same = normalizePattern(a.trigger) === normalizePattern(b.trigger);
      } else if (a.trigger.type === "semantic" && b.trigger.type === "semantic") {
        same = titleSimilar(a.title, b.title) >= 0.6;
      }
      if (!same) continue;
      const [keep, drop] = a.counters.hit >= b.counters.hit ? [a, b] : [b, a];
      const c = {
        hit: keep.counters.hit + drop.counters.hit, failure: keep.counters.failure + drop.counters.failure,
        recall: keep.counters.recall + drop.counters.recall,
      };
      updateRec(keep.id, { counters: c }, { type: "record.merged", extra: { merged_from: drop.id } });
      updateRec(drop.id, { status: "archived" }, { type: "record.merged", extra: { merged_into: keep.id } });
      logAction(keep.scope, "lesson_merge", `把「${drop.title}」并入「${keep.title}」`);
      archived.add(drop.id);
      merged++;
    }
  }
  return merged;
}

/** 语义层转词面: 历史命中片段里同一 token 出现 ≥3 次 → 自动补 argsRegex 转 hit */
function semanticToHit(scope: string): number {
  const rows = getDb().prepare("SELECT record_id, payload FROM events WHERE type='record.counter' AND record_id LIKE 'l:%'").all() as unknown as Array<{ record_id: string; payload: string }>;
  const tokens = new Map<string, Map<string, number>>();
  for (const r of rows) {
    let p: any;
    try { p = JSON.parse(r.payload); } catch { continue; }
    if (p?.field !== "hit" || !p?.snippet) continue;
    const toks = String(p.snippet).match(/[A-Za-z0-9_./-]{3,}/g) ?? [];
    for (const tok of toks) {
      const low = tok.toLowerCase();
      if (VAGUE_TOKENS.has(low)) continue;
      if (!tokens.has(r.record_id)) tokens.set(r.record_id, new Map());
      const m = tokens.get(r.record_id)!;
      m.set(low, (m.get(low) ?? 0) + 1);
    }
  }
  let n = 0;
  for (const [id, m] of tokens) {
    const l = getLesson(id);
    if (!l || l.status !== "active" || l.trigger.type !== "semantic") continue;
    const top = [...m.entries()].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1])[0];
    if (!top) continue;
    const trigger: Trigger = { type: "argsRegex", tools: ["bash", "edit", "write"], pattern: escapeRegex(top[0]) };
    updateRec(id, { data: { ...(getRec(id)!.data ?? {}), trigger, delivery: "hit" } }, { type: "record.status", extra: { semantic_to_hit: top[0] } });
    logAction(l.scope, "sweep", `「${l.title}」找到了稳定触发词, 改为命中时提醒`);
    n++;
  }
  return n;
}

export interface SweepResult { archived: number; merged: number; keyworded: number; residentOn: number; residentOff: number }

export function lessonSweepDue(scope: string): boolean {
  const last = metaGet(`sweep:${scope}`);
  return !last || Date.now() - Date.parse(last) >= SWEEP_INTERVAL_MS;
}

export function lessonSweep(scope: string, force = false): SweepResult | null {
  if (!force && !lessonSweepDue(scope)) return null;
  const archived = sweepDeadLessons(scope).length;
  const merged = mergeDuplicates(scope);
  const keyworded = semanticToHit(scope);
  const res = autoResident(scope);
  metaSet(`sweep:${scope}`, now());
  return { archived, merged, keyworded, residentOn: res.on.length, residentOff: res.off.length };
}

/** 应用语义判别结果(本地 bge): hit -> hit++/recall++; weak -> recall++ */
export function applySemanticOutcome(res: { hits: Array<{ id: string; score: number }>; weak: string[] }): Lesson[] {
  const due: Lesson[] = [];
  for (const h of res.hits) {
    const l = recordHit(h.id, `sem ${String(h.score).slice(0, 6)}`);
    counterInc(h.id, "recall", 1);
    if (l && l.status === "active") due.push(l);
  }
  for (const id of res.weak) counterInc(id, "recall", 1);
  return due;
}

export function searchLessons(kw: string): Lesson[] {
  const terms = kw.trim().split(/\s+/).filter(Boolean).map((t) => t.toLowerCase());
  if (!terms.length) return [];
  return listRecs("lesson").map(recToLesson).filter((l) => {
    const hay = `${l.title} ${l.advice}`.toLowerCase();
    return terms.some((t) => hay.includes(t));
  });
}
