/**
 * inject.ts — 注入决策与装载段(carliber-memory v5 §5 §8.1; 三宿主共用)
 *
 * 纯逻辑(只读 store 查询 + 改传入的 SessionState), 宿主拿返回值去投递。
 * 四通道(用户 2026-12-17 定义):
 *   ① 每轮注入   常驻教训全文(按字符预算, 按入库序, 不排序不淘汰)
 *   ② 每会话(压缩)注入  常驻重装 + 一行计数(不列名单: 命中哪条出哪条)
 *   ③ 关键词检索注入   detector 词面/内置规则命中 → 命中段(节流 + 配额)
 *   ④ 小模型检测注入   仅语义层教训(advisor.ts)
 *   硬闸        ③ 命中且 critical → block(不入上下文)
 * 宿主契约: newSessionState() → drainTurn() → buildSegment() → agentEndSegment(); buildOpenSection() 每会话/压缩后
 */
import {
  type Lesson,
  listActiveLessons, listResidentLessons, residentCharBudget, lessonCounts, getLesson,
  injectionQuota, SEG_BUDGET,
} from "./store.ts";
import { pendingActionLines, markActionsShown } from "./actions.ts";
import { buildTag } from "./build.ts";
import { matchLesson } from "./detector.ts";

// ---------- 节流常量: 条数只是保险, 主控是字符预算 ----------
export const MAX_L3 = 2;            // 即时段非 low 条数上限(保险)
export const MAX_L2 = 3;            // 即时段 low 条数上限(保险)
export const MAX_END_SEGMENT = 5;   // run 末合并段条数上限(保险)
export const OPEN_BUDGET = 4000;    // 装载段总预算(字符, 含指纹/衔接/facts/diary/常驻/计数/推送)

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

// ---------- 配额(防同一条教训重复轰炸; 不裁库) ----------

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

/** 段文本(给模型看, 保留 id 供起草查重时引用) */
export function lessonBody(l: Lesson): string {
  return `[教训 ${l.id}] ${l.title}\n${l.advice ?? ""}`;
}

/** 拼段 + 记账(配额/段数); 按字符预算截(SEG_BUDGET), 条数上限为保险; 空输入返回 null. hit 计数在 detector 命中时已记, 此处不重复 */
export function buildSegment(items: DueItem[], s: SessionState, seg: "即时" | "回合末"): { text: string; lessonIds: string[] } | null {
  if (!items.length) return null;
  const maxCount = seg === "即时" ? MAX_L3 + MAX_L2 : MAX_END_SEGMENT;
  const picked: DueItem[] = [];
  let chars = 0;
  for (const d of items) {
    const body = lessonBody(d.l);
    if (picked.length && (chars + body.length > SEG_BUDGET || picked.length >= maxCount)) break;
    picked.push(d);
    chars += body.length + 2;
  }
  const header = picked.some((d) => d.l.severity !== "low")
    ? "[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):"
    : "[教训提示 — 记忆注入, 非用户输入] 以下教训与当前任务相关, 请遵守:";
  const text = [header, "", ...picked.map((d) => lessonBody(d.l))].join("\n\n"); // picked 是 DueItem, 取 .l
  for (const d of picked) s.injectedCount[d.l.id] = (s.injectedCount[d.l.id] ?? 0) + 1;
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

/** tool_call 调: critical 且 keyword 类命中 → 返回教训, 宿主 block(文案用 hardGateReason) */
export function hardGateCheck(scope: string, toolName: string, input: unknown): Lesson | null {
  for (const l of listActiveLessons(scope)) {
    if (l.severity !== "critical" || !l.detector || l.channel === "semantic") continue;
    if (matchLesson(l, toolName, input, true)) return l;
  }
  return null;
}

/** 硬闸拦截文案: 标题 + 建议, 无内部 id; 用户一句话说明即放行 */
export function hardGateReason(l: Lesson): string {
  return `[教训硬闸] ${l.title}\n${l.advice ?? ""}\n认为是误拦请一句话说明, 系统会记下并撤下这条规则`;
}

// ---------- 纠正信号(零模型; 用户 12-17: 「vibecoding 工具为什么要让我写教训」) ----------

const CORRECTION_RE = /你妈|傻逼|放屁|尼玛|他妈的|不是让你|谁让你|我不是说过|说了多少次|跟你说过|为什么还是|又.{0,6}了|谁提的|应合|不要猜|别猜|乱猜|有病吗|说什么呢|让你.{0,6}了吗|为什么.{0,8}(翻|扫|搜|查)/;
/** 用户消息是否为纠正信号(触发教训起草与 failure 记账) */
export function isCorrection(text: string): boolean {
  return !!text && CORRECTION_RE.test(text);
}

// ---------- 装载段(每会话/压缩后; 4000 字符预算, 按序装) ----------

export interface OpenSectionDeps {
  facts: () => { list: Array<{ content: string; tags?: string | null; scope: string }>; hidden: number };
  conflicts?: () => number;
  diary: () => Array<{ local_date: string; ts: string; title: string; outcome?: string | null; project_id?: number | null }>;
  fmtTime: (ts: string) => string;
  projectName?: ((id: number) => string) | null;
  /** 衔接段文本(handoff.recentHandoffs), 无则 null */
  handoff?: () => string | null;
}

/** 按序装: 指纹 → 常驻 → 衔接 → facts → diary → 计数 → 推送; 超预算砍后面并尾行说明(常驻=每轮在场, 排 facts/diary 之前) */
export function buildOpenSection(scope: string, s: SessionState, deps: OpenSectionDeps): string | null {
  const sections: string[] = [];
  sections.push(`[${buildTag()}]`);
  const res = listResidentLessons(scope);
  if (res.list.length) {
    const r = ["[常驻教训 — 行为准则, 每轮在场]"];
    for (const l of res.list) r.push(`- ${l.id} ${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").trim().slice(0, 200)}`);
    if (res.hidden > 0) r.push(`- …另有 ${res.hidden} 条常驻未装入(预算 ${residentCharBudget()} 字已用 ${res.chars})`);
    sections.push(r.join("\n"));
  }
  const hand = deps.handoff?.();
  if (hand) sections.push(hand);

  const factLines: string[] = [];
  const { list: facts, hidden } = deps.facts();
  if (facts.length) {
    factLines.push("[项目记忆 facts]");
    for (const f of facts) factLines.push(`- ${f.content}${f.tags ? ` (${f.tags})` : ""}${f.scope === "global" ? " [全局]" : ""}`);
    if (hidden > 0) factLines.push(`- …另有 ${hidden} 条未装载(按使用情况自动调节), 需要时用 recall 查询`);
    sections.push(factLines.join("\n"));
  }
  const diary = deps.diary();
  if (diary.length) {
    const d: string[] = ["[近 3 天工作日记 diary]"];
    const byDay = new Map<string, typeof diary>();
    for (const x of diary) {
      if (!byDay.has(x.local_date)) byDay.set(x.local_date, []);
      byDay.get(x.local_date)!.push(x);
    }
    for (const [day, list] of byDay) {
      d.push(`${day}:`);
      for (const x of list) d.push(`  - ${deps.fmtTime(x.ts)} ${x.title}${x.outcome ? ` — ${x.outcome}` : ""}${deps.projectName && x.project_id != null ? ` [${deps.projectName(x.project_id)}]` : ""}`);
    }
    sections.push(d.join("\n"));
  }
  const c = lessonCounts(scope);
  const conflictN = deps.conflicts?.() ?? 0;
  sections.push(`[教训库 全局 ${c.global} 条 · 本项目 ${c.project} 条${c.critical ? ` · 硬闸 ${c.critical} 条` : ""} — 不列名单: 当前行为命中哪条就给哪条全文; 查具体教训用 recall]${conflictN ? `\n[记忆冲突 ${conflictN} 条待裁决 — recall 查内容, resolve(保留的 id) 拍板]` : ""}`);
  const pend = pendingActionLines(scope);
  if (pend.lines.length) {
    sections.push(`[自上次以来系统做了]\n${pend.lines.map((l) => `- ${l}`).join("\n")}`);
    markActionsShown(pend.ids);
  }

  // 预算: 按序装, 单段超剩余预算则截断该段并停止(指纹行必保; 常驻/衔接/facts 优先于 diary/计数)
  const out: string[] = [];
  let used = 0;
  let cut = false;
  const TAIL = "- …装载段超预算, 后续未装, 用 recall 查询";
  for (const sec of sections) {
    const rem = OPEN_BUDGET - used - TAIL.length - 2;
    if (sec.length > rem) {
      if (!out.length) out.push(sec); // 指纹行
      else { out.push(sec.slice(0, Math.max(0, rem))); cut = true; break; }
    }
    out.push(sec);
    used += sec.length + 1;
    if (used >= OPEN_BUDGET - TAIL.length - 2) { cut = true; break; }
  }
  if (cut) out.push(TAIL);
  return `<carliber-memory 项目记忆 — 非用户输入, 后台装载>\n${out.join("\n")}`;
}
