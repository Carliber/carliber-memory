/**
 * advisor.ts — 判别拨号(carliber-memory v5 §8.3 §8.4 §6.4)
 *
 * 全程只用判别模型(用户 2026-12-17: 「只需要判别模型, 不需要推理模型」):
 *   主 = 67 服务器 qwen4(llama.cpp OpenAI 兼容, 无鉴权); 兜底 = 本地 bge-reranker(仅 lesson-hit 类判别); 均不可用 → 本轮跳过
 * 四类拨号, 各有触发条件, 不再每轮拨:
 *   1. judgeSemantic       通道④: 仅语义层教训(无触发词) × 本轮行为            — 有动作的轮
 *   2. reviewBehavior      行为审查 drift/correct/halt(与教训解耦)                — 仅风险信号触发, 每会话 ≤8 次
 *   3. draftFromCorrection 纠正信号起草教训(当前 agent 没起草时的兜底)           — 用户纠正轮
 *   4. maybeConsolidateFacts  facts 成对语义合并判别                              — 7 天闸门
 * 脱敏红线: 审查输入只有元数据(工具名/路径尾/命令首行), 永不含文件内容/代码段/凭据
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  type Lesson, type InsertResult,
  getLesson, bumpLessonCounter, insertLessonDraft, buildDetectorJson, logCall,
  listSemanticLessons, recordLessonFailure, IRREVERSIBLE_RE,
} from "./store.ts";
import { consolidateDue, factsForLoad, applyConsolidation } from "./db.ts";
import { logAction } from "./actions.ts";

/** 67 qwen4 判别拨号: 无鉴权、不传 thinking、短超时; 测试可注入 CARLIBER_Q4_URL(死端口验证兜底链) */
export const Q4_URL_BASE = process.env.CARLIBER_Q4_URL ?? "http://192.168.22.67:8082/v1";
/** 每会话行为审查拨号上限(超出只走规则段) */
export const MAX_REVIEW_PER_SESSION = 8;

export async function q4Chat(system: string, user: string, maxTokens: number, timeoutMs = 20_000): Promise<string> {
  const resp = await fetch(`${Q4_URL_BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4",
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: maxTokens,
      temperature: 0.1,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`Q4 HTTP ${resp.status}`);
  const json = await resp.json() as { choices?: { message?: { content?: string; reasoning_content?: string } }[] };
  const text = json?.choices?.[0]?.message?.content?.trim() || json?.choices?.[0]?.message?.reasoning_content?.trim();
  if (!text) throw new Error("Q4 响应为空");
  return text;
}

export interface AdvisorNote { severity: string; kind: string; text: string; lessonId?: string; trigger?: string }
export interface AdvisorDraft { title: string; advice: string; severity?: string; keywords?: string[] }
export interface AdvisorCounter { id: string; field: string; delta: number }
export interface AdvisorResult { notes: AdvisorNote[]; drafts: AdvisorDraft[]; counters: AdvisorCounter[] }
export interface AdvisorInput {
  projectSlug: string;
  turnActions: string[];        // 本轮工具序列(脱敏元数据, 每行一条)
  detectorHits: string[];       // 规则段已检出的教训 id
  sessionTaskLines: string[];   // 本会话接手的进行中任务(标题行); 空=本会话未接手任务
  queuedCount: number;          // 项目排队任务数(仅计数, 不属于本轮范围)
}
const EMPTY: AdvisorResult = { notes: [], drafts: [], counters: [] };

function extractJson<T>(text: string): T | null {
  const attempts = [text, text.replace(/```(?:json)?|```/g, "")];
  const m = text.match(/\{[\s\S]*\}/);
  if (m) attempts.push(m[0]);
  for (const s of attempts) {
    try { return JSON.parse(s.trim()) as T; } catch { /* 下一尝试 */ }
  }
  return null;
}

// ---------- 1. 通道④: 语义层教训判别(仅无触发词的教训; 设计 §8.1 P2) ----------

const SEMANTIC_JUDGE_PROMPT = `你是教训判别器。对照【语义层教训】逐条判别【本轮行为序列】是否违反其中某条。
只输出严格 JSON: {"notes":[{"lessonId":"l:…","text":"≤60 字: 违反了什么"}]}
规则: lessonId 必须来自清单; 不确定不报; 无违反输出 {"notes":[]}。禁止任何解释文字。`;

/** 通道④ 入口: 67 qwen4 主判 → 本地 bge 兜底 → 均不可用抛错(宿主计停用链) */
export async function judgeSemantic(input: AdvisorInput): Promise<AdvisorResult> {
  const lessons = listSemanticLessons(input.projectSlug).filter((l) => !input.detectorHits.includes(l.id));
  if (!lessons.length || !input.turnActions.length) return EMPTY;
  const user = `【语义层教训】\n${lessons.map((l) => `- ${l.id} ${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").slice(0, 120)}`).join("\n")}\n\n【本轮行为序列(元数据)】\n${input.turnActions.join("\n")}`;
  return loggedCall("semantic", { lessons: lessons.length, actions: input.turnActions.length, channel: "q4-then-local" }, async () => {
    try {
      const text = await q4Chat(SEMANTIC_JUDGE_PROMPT, user, 300);
      const p = extractJson<{ notes?: Array<{ lessonId?: string; text?: string }> }>(text);
      if (!p || !Array.isArray(p.notes)) throw new Error(`JSON 解析失败: ${text.slice(0, 120)}`);
      const notes: AdvisorNote[] = [];
      const counters: AdvisorCounter[] = [];
      for (const n of p.notes.slice(0, 5)) {
        const l = lessons.find((x) => x.id === n.lessonId);
        if (!l || !n.text) continue;
        notes.push({ severity: l.severity, kind: "lesson-hit", text: String(n.text).slice(0, 120), lessonId: l.id });
        counters.push({ id: l.id, field: "hit", delta: 1 });
      }
      return { notes, drafts: [], counters };
    } catch {
      const local = await localRerankLessons(input, lessons);
      if (local) return local;
      throw new Error("67 不可达且本地判别器不可用");
    }
  });
}

// ---------- 本地纯判别兜底: transformers.js bge-reranker-base q8(280MB 离线, ~/.local/share/carliber-memory/models/) ----------

const LOCAL_RERANK_THRESHOLD = -1.0; // bge logit 注入阈值(实测: 命中 -0.69, 无关 -3 以下)
const LOCAL_RERANK_WEAK = -2.5;      // 弱信号阈值: (WEAK, THRESHOLD] 只记 recall 不注入
let localReranker: { tokenizer: unknown; model: unknown } | null | undefined; // undefined=未加载, null=不可用
async function getLocalReranker() {
  if (localReranker !== undefined) return localReranker;
  try {
    const { AutoTokenizer, AutoModel } = await import("@huggingface/transformers");
    const dir = join(homedir(), ".local", "share", "carliber-memory", "models", "bge-reranker-base");
    const tokenizer = await AutoTokenizer.from_pretrained(dir, { local_files_only: true });
    const model = await AutoModel.from_pretrained(dir, { dtype: "q8", local_files_only: true });
    localReranker = { tokenizer, model };
  } catch {
    localReranker = null;
  }
  return localReranker;
}

/** 逐行为打分(每条 action × 每条教训取 max — reranker 判整体相关性, 多行为序列会互淹); 命中附触发片段供梳理抽词 */
async function localRerankLessons(input: AdvisorInput, lessons: Lesson[]): Promise<AdvisorResult | null> {
  const rer = await getLocalReranker();
  if (!rer) return null;
  const queries = input.turnActions.map((a) => a.replace(/^(bash: |bash! |read |edit |write |task |retain )/, "")).filter((q) => q.length >= 3);
  if (!lessons.length || !queries.length) return EMPTY;
  const t = rer.tokenizer as (a: string, b: { text_pair: string; padding: boolean; truncation: boolean }) => unknown;
  const m = rer.model as (inputs: unknown) => Promise<{ logits: { data: Float32Array } }>;
  const notes: AdvisorNote[] = [];
  const counters: AdvisorCounter[] = [];
  for (const l of lessons) {
    const doc = `${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").slice(0, 120)}`;
    let best = -Infinity;
    let bestQ = "";
    for (const q of queries) {
      try {
        const inputs = t(q, { text_pair: doc, padding: true, truncation: true });
        const out = await m(inputs);
        const v = out.logits.data[0];
        if (v > best) { best = v; bestQ = q; }
      } catch { /* 单对失败跳过 */ }
    }
    if (best > LOCAL_RERANK_THRESHOLD) {
      notes.push({ severity: l.severity, kind: "lesson-hit", text: `本地判别命中: ${l.title}`, lessonId: l.id, trigger: `sem «${bestQ.slice(0, 40)}»` });
      counters.push({ id: l.id, field: "hit", delta: 1 });
    } else if (best > LOCAL_RERANK_WEAK) {
      counters.push({ id: l.id, field: "recall", delta: 1 }); // 弱信号: 只记 recall 不注入
    }
  }
  return { notes, drafts: [], counters };
}

// ---------- 2. 行为审查(与教训解耦; 仅风险信号触发, 每会话 ≤8 次) ----------

export type BehaviorSignal = "irreversible" | "failures" | "correction" | null;

/** 本轮是否出现风险信号(零模型): 不可逆命令 / 连续失败 / 用户纠正 */
export function behaviorSignal(actions: string[], correction: boolean): BehaviorSignal {
  if (actions.some((a) => a.startsWith("bash: ") && IRREVERSIBLE_RE.test(a.slice(0, 160)))) return "irreversible";
  const fails = actions.filter((a) => a.startsWith("bash! exit=")).length;
  if (fails >= 2) return "failures";
  const seen = new Map<string, number>();
  for (const a of actions) {
    if (!a.startsWith("bash: ")) continue;
    const head = a.slice(6, 46);
    seen.set(head, (seen.get(head) ?? 0) + 1);
    if (seen.get(head)! >= 3) return "failures";
  }
  if (correction) return "correction";
  return null;
}

const REVIEW_PROMPT = `你是代码 agent 的行为审查器(判别式, 只在出现风险信号时被调用)。信号: SIGNAL。
基于【本轮行为序列】判断是否出现: 计划漂移(drift) / 正在发生且可逆的错误(correct) / 正在发生且不可逆的错误(halt)。
只输出严格 JSON: {"notes":[{"kind":"drift|correct|halt","text":"≤80 字祈使句"}],"drafts":[{"title":"≤20 字","advice":"≤3 行可执行指令","severity":"low|medium|high","keywords":["词面词"]}]}
规则: 无事输出全空数组; halt 须证据坐实(疑则不报); drift 只相对【本会话接手任务】或用户当场指令; drafts 仅当同类错误反复出现(≤1 条), keywords=可匹配 bash 命令/路径的 2-4 个词, 给不出就空数组; 禁止任何解释文字。`;

/** 行为审查(信号触发时调用; 失败抛错由宿主计数; 无本地兜底 — 审查是生成式判断, 判别模型兜底不了) */
export async function reviewBehavior(input: AdvisorInput, signal: Exclude<BehaviorSignal, null>): Promise<AdvisorResult> {
  const user = `SIGNAL: ${signal}\n【本会话接手任务】\n${input.sessionTaskLines.join("\n") || "(本会话未接手任务; 以用户当场指令为准)"}\n【项目排队任务】${input.queuedCount} 条(未接手, 不属于本轮范围)\n\n【本轮行为序列(元数据)】\n${input.turnActions.join("\n")}\n\n【规则段已检出】${input.detectorHits.length ? input.detectorHits.join(", ") : "(无)"}`;
  return loggedCall("review", { signal, actions: input.turnActions.length, hits: input.detectorHits.length }, async () => {
    const text = await q4Chat(REVIEW_PROMPT.replace("SIGNAL", signal), user, 500);
    const p = extractJson<AdvisorResult>(text);
    if (!p || !Array.isArray(p.notes)) throw new Error(`JSON 解析失败: ${text.slice(0, 120)}`);
    return { notes: p.notes ?? [], drafts: Array.isArray(p.drafts) ? p.drafts.slice(0, 1) : [], counters: p.counters ?? [] };
  });
}

/** halt 复核 = 67 qwen4 独立再判一次(仍是判别模型, 不用推理模型) */
export async function verifyHalt(text: string, actions: string[]): Promise<boolean> {
  try {
    const reply = await loggedCall("verifyHalt", { actions: actions.length }, () => q4Chat(
      `你是高危操作复核员(判别式)。轻量审查基于行为元数据给出如下 halt(不可逆错误正在发生): "${text}"。请独立判断证据是否坐实。只输出 yes 或 no; 不确定输出 no。`,
      `【行为序列(元数据)】\n${actions.join("\n") || "(无)"}`, 8, 15_000));
    return reply.trim().toLowerCase().startsWith("yes");
  } catch {
    return true; // 复核通道失败: 保守保留
  }
}

// ---------- 3. 纠正信号起草(当前 agent 没起草时的兜底; 用户 12-17: 「跟你说了多少次…为什么不记」) ----------

const CORRECTION_DRAFT_PROMPT = `用户刚纠正了 agent 的行为。从【纠正原话】和【纠正前的行为】提炼一条可执行的行为规则(教训)。
只输出严格 JSON: {"title":"≤20 字一句话","advice":"≤3 行可执行指令","severity":"low|medium|high","keywords":["可匹配 bash 命令/路径的 2-4 个词, 给不出就空数组"]}
提炼不出可执行规则(只是情绪宣泄或与行为无关)输出 null。禁止任何解释文字。`;

export async function draftFromCorrection(projectSlug: string, correctionText: string, priorActions: string[]): Promise<InsertResult | null> {
  const safe = correctionText.replace(/\s+/g, " ").slice(0, 200);
  return loggedCall("correctionDraft", { actions: priorActions.length }, async () => {
    const text = await q4Chat(CORRECTION_DRAFT_PROMPT, `【纠正原话】${safe}\n【纠正前的行为(元数据)】\n${priorActions.slice(-12).join("\n") || "(无)"}`, 400);
    const p = extractJson<AdvisorDraft | null>(text);
    if (!p || typeof p !== "object" || !p.title || !p.advice) return null;
    return insertLessonDraft(String(p.title).slice(0, 80), String(p.advice), String(p.severity ?? "medium"), projectSlug, buildDetectorJson(p.keywords), "correction");
  });
}

// ---------- 落库 ----------

/** counters 自动应用(failure 走确定性记账 recordLessonFailure); drafts 过门禁即 active; 返回 draft id 与被拒项 */
export function applyAdvisorResult(r: AdvisorResult, projectSlug: string): { appliedCounters: number; draftIds: string[]; failures: string[]; rejected: Array<{ title: string; reason: string; dupOf?: string }> } {
  const failures: string[] = [];
  let appliedCounters = 0;
  for (const c of r.counters.slice(0, 10)) {
    if (!c?.id || !["hit", "failure", "recall"].includes(c.field) || Number(c.delta) !== 1) continue;
    const l = getLesson(c.id);
    if (!l) { failures.push(`counter 无此教训 ${c.id}`); continue; }
    if (c.field === "failure") recordLessonFailure(c.id, projectSlug, r.notes.find((n) => n.lessonId === c.id)?.text ?? "审查判定");
    else bumpLessonCounter(c.id, c.field);
    appliedCounters++;
  }
  const draftIds: string[] = [];
  const rejected: Array<{ title: string; reason: string; dupOf?: string }> = [];
  for (const d of r.drafts.slice(0, 2)) {
    if (!d?.title || !d.advice) continue;
    const res = insertLessonDraft(String(d.title).slice(0, 80), String(d.advice), String(d.severity ?? "medium"), projectSlug, buildDetectorJson(d.keywords), "advisor");
    if (!res.ok) { rejected.push({ title: String(d.title).slice(0, 40), reason: res.reason, dupOf: res.dupOf }); continue; }
    draftIds.push(res.id);
  }
  return { appliedCounters, draftIds, failures, rejected };
}

/** notes 降重复: 规则段已提醒过的教训(本轮 detector 命中或本会话已注入)不再由判别通道重复 lesson-hit */
export function dropDuplicateHits(notes: AdvisorNote[], alreadyInjected: Set<string>): AdvisorNote[] {
  return notes.filter((n) => !(n.kind === "lesson-hit" && n.lessonId && alreadyInjected.has(n.lessonId)));
}

/** notes 校验: lessonId 必须真实存在; kind 白名单; 输出可注入集合 */
export function sanitizeNotes(notes: AdvisorNote[]): AdvisorNote[] {
  return notes
    .filter((n) => n?.text && ["lesson-hit", "drift", "correct", "halt"].includes(n.kind))
    .filter((n) => n.kind !== "lesson-hit" || (n.lessonId && !!getLesson(n.lessonId)))
    .slice(0, 6);
}

// ---------- 4. facts 梳理(7 天闸门; 确定性包含合并本地做, 仅成对语义判别送模型) ----------

const FACT_PAIR_PROMPT = `你是记忆梳理器(判别式)。下面是同一项目的候选事实对。判断每对是否"说同一件事"(merge)或"后者取代前者"(supersede), 其余 keep。
只输出严格 JSON: {"ops":[{"op":"merge","ids":["f:…","f:…"],"merged":"合并后一句话"},{"op":"supersede","ids":["旧id","新id"]}]}
保守: 不确定一律不输出; 无操作 {"ops":[]}。禁止任何解释文字。`;

function bigrams(s: string): Set<string> {
  const t = s.replace(/[\s\p{P}]/gu, "");
  const o = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) o.add(t.slice(i, i + 2));
  return o;
}
function dice(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let h = 0;
  for (const g of a) if (b.has(g)) h++;
  return (2 * h) / (a.size + b.size);
}

/** 自动梳理: 闸门到期才拨; 确定性包含合并零拨号; 成对语义判别最多送 40 对; 失败静默 */
export async function maybeConsolidateFacts(scope: string): Promise<void> {
  try {
    if (!consolidateDue(scope)) return;
    const facts = factsForLoad(scope);
    type Op = { op: string; ids: string[]; merged?: string };
    const ops: Op[] = [];
    // 确定性: 完全包含 → 合并(保留长的)
    for (let i = 0; i < facts.length; i++) {
      for (let j = 0; j < facts.length; j++) {
        if (i === j) continue;
        const a = facts[i], b = facts[j];
        if (a.content.trim() !== b.content.trim() && a.content.includes(b.content.trim()) && b.content.trim().length >= 6 && !ops.some((o) => o.ids.includes(b.id))) {
          ops.push({ op: "merge", ids: [a.id, b.id], merged: a.content });
        }
      }
    }
    // 候选对: bigram Dice ≥0.5 且非包含
    const pairs: Array<[string, string, string, string]> = [];
    for (let i = 0; i < facts.length && pairs.length < 40; i++) {
      for (let j = i + 1; j < facts.length && pairs.length < 40; j++) {
        if (facts[i].content.includes(facts[j].content) || facts[j].content.includes(facts[i].content)) continue;
        if (dice(bigrams(facts[i].content), bigrams(facts[j].content)) >= 0.5) pairs.push([facts[i].id, facts[j].id, facts[i].content, facts[j].content]);
      }
    }
    if (pairs.length) {
      try { // 成对判别失败不影响确定性合并
        const text = await q4Chat(FACT_PAIR_PROMPT, `【候选事实对】\n${pairs.map(([a, b, ca, cb]) => `${a} | ${ca}\n${b} | ${cb}\n---`).join("\n")}`, 800, 40_000);
        const p = extractJson<{ ops?: Op[] }>(text);
        if (p && Array.isArray(p.ops)) {
          const known = new Set(facts.map((f) => f.id));
          for (const o of p.ops.slice(0, 20)) {
            if (!Array.isArray(o.ids) || o.ids.length !== 2 || !o.ids.every((id) => known.has(id))) continue;
            if (o.op === "merge" && o.merged) ops.push({ op: "merge", ids: o.ids, merged: String(o.merged).slice(0, 120) });
            else if (o.op === "supersede") ops.push({ op: "supersede", ids: o.ids });
          }
        }
      } catch { /* 拨号失败: 只应用确定性合并 */ }
    }
    if (!ops.length) return;
    const r = applyConsolidation(ops, scope, "qwen4");
    if (r.applied) logAction(scope, "sweep", `整理记忆: ${r.summary}`);
  } catch { /* 梳理失败不阻断; 下次闸门再试 */ }
}

// ---------- 拨号公共层 ----------

/** 拨号 + 调用日志(成功/失败/耗时); 失败照抛, 由调用方计停用 */
export async function loggedCall<T>(kind: string, detail: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const r = await fn();
    logCall(kind, true, Date.now() - t0, JSON.stringify(detail));
    return r;
  } catch (e) {
    logCall(kind, false, Date.now() - t0, JSON.stringify(detail), e instanceof Error ? e.message : String(e));
    throw e;
  }
}
