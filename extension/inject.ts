/**
 * inject.ts — 注入决策(lessons-v5 §2/§5/§6; 2026-12-16 新建, 三宿主共用)
 *
 * 纯逻辑(只读 store 查询 + 改传入的 SessionState), 宿主拿返回值去 sendMessage。
 * 通道: ①常驻 ②索引+攒账 ③关键词命中(节流+配额) ④小模型(在 advisor.ts) + 硬闸
 * 宿主契约: newSessionState() → drainTurn() → buildSegment() → agentEndSegment()
 */

import {
  type Lesson,
  listActiveLessons, listResidentLessons, listIndexLessons, listPendingBrief, pendingReportDue, getLesson,
  injectionQuota, bumpLessonCounter,
} from "./store.ts";
import { matchLesson } from "./detector.ts";

// ---------- 节流常量(原两宿主各自一份, 现唯一) ----------

export const MAX_L3 = 2;            // 即时段非 low 条数
export const MAX_L2 = 3;            // 即时段 low 条数
export const MAX_END_SEGMENT = 5;   // run 末合并段条数
export const INDEX_LIMIT = 15;
export const PENDING_LIST_LIMIT = 10;

// ---------- 会话状态(宿主持有, 压缩/快照由宿主序列化) ----------

export interface DueItem { l: Lesson; why: string }
export interface SessionState {
  injectedCount: Record<string, number>;     // 教训 id → 本会话已注入次数(配额)
  deferred: Map<string, string>;             // run 内留到回合末的 教训 id → why
  runSegments: number;                       // 本 run 已发段数(每 run ≤2)
}

export function newSessionState(): SessionState {
  return { injectedCount: {}, deferred: new Map(), runSegments: 0 };
}
export function snapshotState(s: SessionState): string {
  return JSON.stringify({ injectedCount: s.injectedCount, deferred: [...s.deferred], runSegments: s.runSegments });
}
export function restoreState(json: string | null): SessionState {
  const s = newSessionState();
  if (!json) return s;
  try {
    const o = JSON.parse(json) as { injectedCount?: Record<string, number>; deferred?: Array<[string, string]>; runSegments?: number };
    s.injectedCount = o.injectedCount ?? {};
    s.deferred = new Map(o.deferred ?? []);
    s.runSegments = o.runSegments ?? 0;
  } catch { /* 坏快照=全新状态 */ }
  return s;
}

// ---------- 配额 ----------

/** 本会话还能不能注这条(配额; critical 无限) */
export function quotaAllows(s: SessionState, l: Lesson): boolean {
  return (s.injectedCount[l.id] ?? 0) < injectionQuota(l.severity);
}

// ---------- ③ 关键词命中 → 段 ----------

/** turn_end 调: 本轮命中 → 即时发 / 延迟到回合末; 清空 hits/triggers */
export function drainTurn(s: SessionState, scope: string, hits: Set<string>, triggers: Map<string, string>): { now: DueItem[]; deferred: DueItem[] } {
  const lessons = listActiveLessons(scope);
  const fresh: DueItem[] = [];
  for (const id of hits) {
    const l = lessons.find((x) => x.id === id);
    if (!l || s.deferred.has(id) || !quotaAllows(s, l)) continue;
    fresh.push({ l, why: triggers.get(id) ?? "" });
  }
  hits.clear();
  triggers.clear();
  if (!fresh.length) return { now: [], deferred: [] };
  if (s.runSegments > 0) {
    for (const d of fresh) s.deferred.set(d.l.id, d.why);
    return { now: [], deferred: fresh };
  }
  const now = pickImmediate(fresh);
  for (const d of fresh) if (!now.includes(d)) s.deferred.set(d.l.id, d.why);
  return { now, deferred: fresh.filter((d) => !now.includes(d)) };
}

/** 即时段选条: 非 low ≤MAX_L3 + low ≤MAX_L2 */
export function pickImmediate(fresh: DueItem[]): DueItem[] {
  const hi = fresh.filter((d) => d.l.severity !== "low");
  const lo = fresh.filter((d) => d.l.severity === "low");
  return [...hi.slice(0, MAX_L3), ...lo.slice(0, MAX_L2)];
}

/** 拼段 + 记账(配额/hit 计数/段数); 空输入返回 null */
export function buildSegment(items: DueItem[], s: SessionState, seg: "即时" | "回合末"): { text: string; lessonIds: string[] } | null {
  if (!items.length) return null;
  const cap = seg === "即时" ? items.length : MAX_END_SEGMENT;
  const picked = items.slice(0, cap);
  const header = picked.some((d) => d.l.severity !== "low")
    ? "[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):"
    : "[教训提示 — 记忆注入, 非用户输入] 以下教训与当前任务相关, 请遵守:";
  const text = [header, "", ...picked.map((d) => `[教训 ${d.l.id}] ${d.l.title}\n${d.l.advice ?? ""}`)].join("\n\n");
  for (const d of picked) {
    s.injectedCount[d.l.id] = (s.injectedCount[d.l.id] ?? 0) + 1;
    bumpLessonCounter(d.l.id, "hit");
  }
  s.runSegments++;
  return { text, lessonIds: picked.map((d) => d.l.id) };
}

/** agent_end 调: 合并本 run 延迟项(≤MAX_END_SEGMENT), 清 runSegments; 宿主拿到非空就 buildSegment(…,"回合末") */
export function agentEndSegment(s: SessionState, scope: string): DueItem[] {
  s.runSegments = 0;
  if (!s.deferred.size) return [];
  const lessons = listActiveLessons(scope);
  const due: DueItem[] = [];
  for (const [id, why] of s.deferred) {
    const l = lessons.find((x) => x.id === id);
    if (l && quotaAllows(s, l)) due.push({ l, why });
  }
  s.deferred.clear();
  return due.slice(0, MAX_END_SEGMENT);
}

// ---------- 硬闸 ----------

/** tool_call 调: critical 命中 → 返回教训, 宿主 block */
export function hardGateCheck(scope: string, toolName: string, input: unknown): Lesson | null {
  for (const l of listActiveLessons(scope)) {
    if (l.severity !== "critical" || !l.detector) continue;
    if (matchLesson(l, toolName, input, true)) {
      bumpLessonCounter(l.id, "hit");
      return l;
    }
  }
  return null;
}

// ---------- ①② 装载段(facts + diary + 教训, 两宿主共用; 消灭 DSH 的落后副本) ----------

const SEV_MARK: Record<string, string> = { critical: "‼", high: "⚠", medium: "·", low: "·" };

export interface OpenSectionDeps {
  /** facts 装载(带预算): 返回 {list:[{content,tags,scope}], hidden} */
  facts: () => { list: Array<{ content: string; tags?: string | null; scope: string }>; hidden: number };
  /** 近 N 天日记: 返回 [{local_date, ts, title, outcome, project_id?}] */
  diary: () => Array<{ local_date: string; ts: string; title: string; outcome?: string | null; project_id?: number | null }>;
  /** 日记时间列格式化(HH:mm) */
  fmtTime: (ts: string) => string;
  /** 项目名解析(跨项目日记用; 单项目传 null) */
  projectName?: ((id: number) => string) | null;
}

/** 每次 before_agent_start 调(压缩后下一 run 自动重建); 返回整段或 null */
export function buildOpenSection(scope: string, s: SessionState, deps: OpenSectionDeps): string | null {
  const parts: string[] = [];
  // facts(M11 预算装载, 溢出走 recall 惰性加载)
  const { list: facts, hidden } = deps.facts();
  if (facts.length) {
    parts.push("[项目记忆 facts]");
    for (const f of facts) parts.push(`- ${f.content}${f.tags ? ` (${f.tags})` : ""}${f.scope === "global" ? " [全局]" : ""}`);
    if (hidden > 0) parts.push(`- …另有 ${hidden} 条更早记忆未装载, 需要时用 recall 查询`);
  }
  // diary(按本地日分组)
  const diary = deps.diary();
  if (diary.length) {
    parts.push("[近 3 天工作日记 diary]");
    const byDay = new Map<string, typeof diary>();
    for (const d of diary) {
      if (!byDay.has(d.local_date)) byDay.set(d.local_date, []);
      byDay.get(d.local_date)!.push(d);
    }
    for (const [day, list] of byDay) {
      parts.push(`${day}:`);
      for (const d of list) parts.push(`  - ${deps.fmtTime(d.ts)} ${d.title}${d.outcome ? ` — ${d.outcome}` : ""}${deps.projectName && d.project_id != null ? ` [${deps.projectName(d.project_id)}]` : ""}`);
    }
  }
  // ① 常驻教训(全文, ≤RESIDENT_LIMIT FIFO 已在 store 保证)
  const resident = listResidentLessons(scope);
  if (resident.length) {
    parts.push("[常驻教训 — 每轮装载, 不等触发]");
    for (const l of resident) parts.push(`- ${l.id} ${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").trim().slice(0, 200)}`);
  }
  // ② 索引(severity 维度: critical/high 任何 scope + 本项目; 常驻/休眠不重复列)
  const { list, overflow } = listIndexLessons(scope, INDEX_LIMIT);
  if (list.length) {
    parts.push("[教训索引(critical/high+本项目) — 完整教训在命中时自动注入, 勿凭索引自行猜测内容]");
    for (const l of list) parts.push(`- ${SEV_MARK[l.severity] ?? "·"} ${l.id} | ${l.severity} | ${l.title}`);
    if (overflow > 0) parts.push(`- …另有 ${overflow} 条未列(休眠/溢出), 命中时照常注入`);
  }
  // 配额耗尽提示
  const exhausted = Object.keys(s.injectedCount)
    .map((id) => getLesson(id))
    .filter((l): l is Lesson => !!l && !quotaAllows(s, l));
  if (exhausted.length) parts.push(`[本会话已达注入上限的教训 ${exhausted.length} 条: ${exhausted.map((l) => l.id).join(", ")}]`);
  // ⑥ 攒账: pending ≥5 或最老 ≥24h
  const pend = listPendingBrief(scope);
  if (pendingReportDue(pend)) {
    const oldest = pend.reduce((m, p) => Math.max(m, p.ageHours), 0);
    parts.push(`[教训待审 ${pend.length} 条(最老 ${oldest}h)— agent 先预审给批/毙建议, 用户一句话定]`);
    for (const p of pend.slice(0, PENDING_LIST_LIMIT)) parts.push(`- ${p.id} [${p.severity}] ${p.title}${p.ageHours >= 24 ? ` (滞留${p.ageHours}h)` : ""}`);
    if (pend.length > PENDING_LIST_LIMIT) parts.push(`- …另有 ${pend.length - PENDING_LIST_LIMIT} 条, /memory lessons --pending 查全量`);
  }
  if (!parts.length) return null;
  return `<carliber-memory 项目记忆 — 非用户输入, 后台装载>\n${parts.join("\n")}`;
}

/** ④ 拨号条件: 有动作的轮 */
export function qualifiesForAdvisor(actions: string[]): boolean {
  return actions.some((a) => /^(bash|edit|write|task|retain)/.test(a));
}
