/**
 * advisor.ts — M3 写管线教训侧: 每轮行为审查拨号(glm-5.3-flash, 单次)
 *
 * 输入(脱敏红线: 只有元数据, 永不含文件内容/代码段/凭据):
 *   本轮工具序列 + 读管线已检出教训 + 活跃任务清单 + 已装载教训索引
 * 输出(严格 JSON): { notes, drafts, counters }
 *   notes → 读管线仲裁后注入(nextTurn, L2/L3 标头)
 *   drafts → lessons 表预审分流(A2: high 危/裸泛词 pattern → pending 人审, 其余直接 active; severity 上限 high)
 *   counters → 自动应用(failure 同步写 failure_log)
 * 失败: 连续 3 次停用本会话; 单次超时 25s 丢当轮(宁缺勿乱)
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  type Lesson, getLesson, bumpLessonCounter, insertLessonDraft, writeFailureLog,
  listActiveLessons, buildDetectorJson, logCall,
  factsForLoad, applyConsolidation, consolidateDue, logReminder,
} from "./db.ts";

const MODEL_REF = { provider: "zai-coding-cn", id: "glm-5.3-flash" };

// A3(2026-12-16): 判别拨号主走 67 服务器 qwen4(本地推理, llama.cpp OpenAI 兼容, 无鉴权);
// 失败即抛错→现有 3 败停用链接管→本地 detector 规则段(纯判别, 零依赖)继续兜底, 不再回落远端 glm
// 测试可注入: process.env.CARLIBER_Q4_URL 覆盖 endpoint(死端口验证兜底链)
const Q4_URL_BASE = process.env.CARLIBER_Q4_URL ?? "http://192.168.22.67:8082/v1";

/** 67 qwen4 判别拨号: 无鉴权、不传 thinking(llama.cpp 不认 glm 扩展字段)、短超时(T4 本地推理) */
async function q4Chat(system: string, user: string, maxTokens: number): Promise<string> {
  const resp = await fetch(`${Q4_URL_BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4",
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: maxTokens,
      temperature: 0.1,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!resp.ok) throw new Error(`Q4 HTTP ${resp.status}`);
  const json = await resp.json() as { choices?: { message?: { content?: string; reasoning_content?: string } }[] };
  const text = json?.choices?.[0]?.message?.content?.trim() || json?.choices?.[0]?.message?.reasoning_content?.trim();
  if (!text) throw new Error("Q4 响应为空");
  return text;
}

/** A3 判别化 prompt(主判别): 同 JSON schema(下游管线不动), 判别优先、起草克制 */
const ADVISOR_PROMPT = `你是行为判别器(在途拨号, 结果异步注入)。逐条对照【教训索引】判别【本轮行为序列】是否违反。
输出严格 JSON(无围栏无注释):
{"notes":[{"severity":"low|medium|high","kind":"lesson-hit|drift|correct|halt","text":"…","lessonId":"l:…"}],"drafts":[{"title":"…","advice":"…","severity":"low|medium|high","keywords":["…"]}],"counters":[{"id":"l:…","field":"hit|failure|recall","delta":1}]}
规则: 1) lesson-hit 仅引用索引内 lessonId, 判别不确=不报; 2) drift 只相对【本会话接手任务】或用户当场指令; 3) correct=错误正在发生且可逆, halt=不可逆且证据坐实(疑则不报), text ≤80 字祈使句; 4) "bash! exit=N" 表示命令非零退出失败; 5) drafts 仅当同类错误反复出现才起草, keywords=词面可匹配 bash 命令的关键词 2-4 个; 6) 无事输出全空数组。不确定就空。`;

function readJson(p: string): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>; } catch { return null; }
}

export interface AdvisorNote { severity: string; kind: string; text: string; lessonId?: string }
export interface AdvisorDraft { title: string; advice: string; severity?: string; keywords?: string[] }
export interface AdvisorCounter { id: string; field: string; delta: number }
export interface AdvisorResult { notes: AdvisorNote[]; drafts: AdvisorDraft[]; counters: AdvisorCounter[] }

export interface AdvisorInput {
  projectSlug: string;
  turnActions: string[];        // 本轮工具序列(脱敏元数据, 每行一条)
  detectorHits: string[];       // 读管线规则段已检出的教训 id
  sessionTaskLines: string[];   // 本会话接手的进行中任务(标题行); 空=本会话未接手任务
  queuedCount: number;          // 项目排队任务数(仅计数, 不属于本轮范围)
}

const SYSTEM_PROMPT = `你是代码 agent 行为审查者(在途拨号, 结果异步注入)。基于行为元数据判断:
1. notes: 本轮行为是否命中已知教训(lesson-hit, 引用 lessonId)、出现计划漂移/偷懒跳步苗头(drift)、**错误正在发生且可逆**(correct, 如改错对象/范围漂移坐实)或**错误正在发生且不可逆/复利扩大**(halt, 如即将删生产数据/绕过验证流程提交)。drift 只相对【本会话接手任务】或用户当场指令判断: 排队任务、其他会话的任务、任务归档后的收尾小改都不算漂移。
2. drafts: 是否该起草新教训(仅当发现反复会犯的模式); keywords=从行为序列提炼的 2-4 个触发关键词(词面匹配 bash 命令/文件路径, 如 "svn delete"/"生产库"), 供规则层本地命中, 给不了就省略。
3. counters: 哪些教训该计数(本次命中 hit / 用户视角犯错 failure / 被参考 recall)。
规则: 无事输出全空数组; lessonId 必须来自给定索引, 禁编造; 行为序列中 "bash! exit=N" 表示该命令非零退出失败; correct/halt 仅在证据坐实时报(误报代价=多一句插话, 漏报代价=事故, 但无事勿扰); text 一句话 ≤80 字, 对 correct/halt 用祈使句直接指令; draft.advice ≤3 行可执行指令; 不确定就不报。
输出严格 JSON(无围栏无注释):
{"notes":[{"severity":"low|medium|high","kind":"lesson-hit|drift|correct|halt","text":"…","lessonId":"l:…"}],"drafts":[{"title":"…","advice":"…","severity":"low|medium|high","keywords":["…"]}],"counters":[{"id":"l:…","field":"hit|failure|recall","delta":1}]}`;

/** 从 flash 输出提取 JSON(容忍围栏/前后杂文, 复用通用层后补白名单校验) */
function extractJson(text: string): AdvisorResult | null {
  const raw = extractJsonGeneric<Record<string, unknown>>(text);
  if (!raw) return null;
  const notes = Array.isArray(raw.notes) ? raw.notes : [];
  const drafts = Array.isArray(raw.drafts) ? raw.drafts : [];
  const counters = Array.isArray(raw.counters) ? raw.counters : [];
  if (notes.length + drafts.length + counters.length === 0) return { notes: [], drafts: [], counters: [] };
  return { notes: notes as AdvisorNote[], drafts: drafts as AdvisorDraft[], counters: counters as AdvisorCounter[] };
}

// A3b(2026-12-16): 本地纯判别兜底 — transformers.js bge-reranker-base q8(280MB 离线, ~/.local/share/carliber-memory/models/)
// 67 qwen4 不可达时接管判别(仅 lesson-hit, 无 drafts); 本地也不可用才抛错走 3 败停用链
const LOCAL_RERANK_THRESHOLD = -1.0; // bge logit 注入阈值(实测: 命中 -0.69, 无关 -3 以下)
const LOCAL_RERANK_WEAK = -2.5;     // 弱信号阈值: (WEAK, THRESHOLD] 只记 recall 不注入, 供周报复盘调阈值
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

/** 本地 bge 纯判别: **逐行为**打分(每条 action × 每条教训取 max — reranker 判整体相关性, 多行为序列会互淹), 过阈值生成 lesson-hit; 规则段已检出的去重 */
async function localRerankLessons(input: AdvisorInput): Promise<AdvisorResult | null> {
  const rer = await getLocalReranker();
  if (!rer) return null;
  const lessons = listActiveLessons(input.projectSlug);
  // 每条 action 单独成一个 query(去掉前缀噪音保留命令本体)
  const queries = input.turnActions.map((a) => a.replace(/^(bash: |bash! |read |edit |write |task |retain )/, "")).filter((q) => q.length >= 3);
  if (!lessons.length || !queries.length) return { notes: [], drafts: [], counters: [] };
  const t = rer.tokenizer as { (a: string, b: { text_pair: string; padding: boolean; truncation: boolean }): unknown };
  const m = rer.model as { (inputs: unknown): Promise<{ logits: { data: Float32Array } }> };
  const notes: AdvisorNote[] = [];
  const counters: AdvisorCounter[] = [];
  for (const l of lessons) {
    if (input.detectorHits.includes(l.id)) continue;
    const doc = `${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").slice(0, 120)}`;
    let best = -Infinity;
    for (const q of queries) {
      try {
        const inputs = t(q, { text_pair: doc, padding: true, truncation: true });
        const out = await m(inputs);
        const v = out.logits.data[0];
        if (v > best) best = v;
      } catch { /* 单对失败跳过 */ }
    }
    if (best > LOCAL_RERANK_THRESHOLD) {
      notes.push({ severity: l.severity, kind: "lesson-hit", text: `本地判别命中: ${l.title}`, lessonId: l.id });
      counters.push({ id: l.id, field: "hit", delta: 1 });
    } else if (best > LOCAL_RERANK_WEAK) {
      counters.push({ id: l.id, field: "recall", delta: 1 }); // 弱信号: 只记 recall 不注入, 供周报复盘调阈值
    }
  }
  return { notes, drafts: [], counters };
}

/** 拨号: 返回解析后的结构; 抛错=失败(计一次)。A3: 67 qwen4 判别主力, 失败→本地 bge 纯判别兜底, 均败才抛→3 败停用链 */
export async function callAdvisor(input: AdvisorInput): Promise<AdvisorResult> {
  const lessons = listActiveLessons(input.projectSlug);
  const lessonIndex = lessons.map((l: Lesson) => `- ${l.id} [${l.severity}] ${l.title}`).join("\n") || "(无)";
  const user = `【教训索引】\n${lessonIndex}\n\n【本会话接手任务】\n${input.sessionTaskLines.join("\n") || "(本会话未接手任务; 本轮工作以用户当场指令为准)"}\n【项目排队任务】${input.queuedCount} 条(未接手, 不属于本轮范围)\n\n【本轮行为序列(元数据)】\n${input.turnActions.join("\n") || "(无工具调用)"}\n\n【规则段已检出】\n${input.detectorHits.length ? input.detectorHits.join(", ") : "(无)"}`;
  return loggedCall("advisor", { actions: input.turnActions.length, hits: input.detectorHits.length, tasks: input.sessionTaskLines.length, channel: "q4-then-local-rerank" }, async () => {
    try {
      const text = await q4Chat(ADVISOR_PROMPT, user, 500);
      const parsed = extractJson(text);
      if (!parsed) throw new Error(`JSON 解析失败: ${text.slice(0, 120)}`);
      return parsed;
    } catch {
      // A3b: 67 不可达/超时/烂 JSON → 本地 bge 纯判别兜底(零网络); 本地也不可用才抛错走停用链
      const local = await localRerankLessons(input);
      if (local) return local;
      throw new Error("67 拨号失败且本地判别器不可用");
    }
  });
}

/** 落库: counters 自动应用(failure 同步写 failure_log); drafts → 预审分流(A2: high/泛词→pending, 其余→active; 同触发词/近似标题不重复起草); 返回 draft id 供通知 */
export function applyAdvisorResult(r: AdvisorResult, projectSlug: string): { appliedCounters: number; draftIds: string[]; failures: string[]; rejected: Array<{ title: string; reason: string }> } {
  const failures: string[] = [];
  let appliedCounters = 0;
  for (const c of r.counters.slice(0, 10)) {
    if (!c?.id || !["hit", "failure", "recall"].includes(c.field) || Number(c.delta) !== 1) continue;
    const l = getLesson(c.id);
    if (!l) { failures.push(`counter 无此教训 ${c.id}`); continue; }
    bumpLessonCounter(c.id, c.field);
    appliedCounters++;
    if (c.field === "failure") {
      writeFailureLog(projectSlug, c.id, null, r.notes.find((n) => n.lessonId === c.id)?.text ?? "advisor 判定");
    }
  }
  const draftIds: string[] = [];
  const rejected: Array<{ title: string; reason: string }> = []; // A4 门禁拒(未落库, gate_log 已留痕)
  for (const d of r.drafts.slice(0, 2)) {
    if (!d?.title || !d.advice) continue;
    const det = buildDetectorJson(d.keywords);
    const res = insertLessonDraft(String(d.title).slice(0, 80), String(d.advice), String(d.severity ?? "medium"), projectSlug, det, "advisor");
    if (!res.ok) { rejected.push({ title: String(d.title).slice(0, 40), reason: res.reason }); continue; }
    draftIds.push(res.id);
  }
  return { appliedCounters, draftIds, failures, rejected };
}

/** notes 降重复: 规则段已提醒过的教训(本轮 detector 命中或本会话已注入)不再由 advisor 重复 lesson-hit */
export function dropDuplicateHits(notes: AdvisorNote[], alreadyInjected: Set<string>): AdvisorNote[] {
  return notes.filter((n) => !(n.kind === "lesson-hit" && n.lessonId && alreadyInjected.has(n.lessonId)));
}

/** notes 校验: lessonId 必须真实存在; kind 白名单; 输出可注入集合 */
export function sanitizeNotes(notes: AdvisorNote[]): AdvisorNote[] {
  return notes
    .filter((n) => n?.text && ["lesson-hit", "drift", "correct", "halt"].includes(n.kind))
    .filter((n) => n.kind !== "lesson-hit" || (n.lessonId && existsLesson(n.lessonId)))
    .slice(0, 6);
}

function existsLesson(id: string): boolean {
  return !!getLesson(id);
}

// ---------- 任务末沉淀拨号(§3 知识侧, §2.7①) ----------

export interface SettleFactCandidate { content: string; tags?: string; action: "new" | "update" | "conflict"; supersedes?: string }
export interface SettleResult { facts: SettleFactCandidate[]; outcome: string }

const SETTLE_SYSTEM = `你是任务沉淀器: 任务刚完成, 从任务元数据提炼可长期记住的事实/偏好/决策, 并用一句话概括任务结果。
规则: 仅沉淀对后续会话有用的信息(环境/口径/决策/偏好), 不沉淀一次性过程细节; 与已有 facts 重复则不要; 新信息覆盖旧信息用 update(带 supersedes=旧条 id); 与旧信息矛盾且无法从元数据判断对错用 conflict(带 supersedes); 每条 ≤60 字; 无可沉淀输出空数组; outcome ≤40 字。
输出严格 JSON(无围栏):
{"facts":[{"content":"…","tags":"env|entity|decision|preference","action":"new|update|conflict","supersedes":"f:…"}],"outcome":"…"}`;

/** 沉淀拨号: 输入任务行+已装载 facts(天然只含元数据, 满足脱敏红线) */
export async function callSettleTask(input: { taskTitle: string; taskGoal: string | null; taskSteps: string[]; scope: string; activeFacts: Array<{ id: string; content: string }> }): Promise<SettleResult> {
  const user = `【任务】${input.taskTitle}${input.taskGoal ? `\n目标: ${input.taskGoal}` : ""}\n【步骤】${input.taskSteps.join(" → ") || "(无)"}\n【已有 facts(${input.scope})】\n${input.activeFacts.map((f) => `- ${f.id} ${f.content}`).join("\n") || "(无)"}`;
  return loggedCall<SettleResult>("settle", { facts: input.activeFacts.length }, async () => {
    const text = await flashChat(SETTLE_SYSTEM, user, 400);
    const parsed = extractJsonGeneric<SettleResult>(text);
    if (!parsed || !Array.isArray(parsed.facts) || typeof parsed.outcome !== "string") throw new Error(`沉淀 JSON 解析失败: ${text.slice(0, 100)}`);
    return parsed;
  });
}

// ---------- 周期梳理拨号(§2.7③) ----------

export interface ConsolidateOp { op: "merge" | "supersede" | "expire"; ids: string[]; merged?: string }

const CONSOLIDATE_SYSTEM = `你是记忆梳理器: 对单项目全部 facts 做去重与时效判断。
规则: merge=多条说同一事(给 merged 合并文本); supersede=后条明确取代前条(ids=[旧,新]); expire=信息已过时无保留价值; 不确定一律不输出; 保持保守, 错误合并代价大于保留冗余。
输出严格 JSON(无围栏): {"ops":[{"op":"merge","ids":["f:…","f:…"],"merged":"…"}]}, 无操作输出 {"ops":[]}`;

export async function callConsolidate(scope: string, facts: Array<{ id: string; content: string }>): Promise<ConsolidateOp[]> {
  const user = `【scope】${scope}\n【active facts】\n${facts.map((f) => `- ${f.id} ${f.content}`).join("\n") || "(无)"}`;
  return loggedCall("consolidate", { facts: facts.length }, async () => {
    const text = await flashChat(CONSOLIDATE_SYSTEM, user, 600);
    const parsed = extractJsonGeneric<{ ops?: ConsolidateOp[] }>(text);
    if (!parsed || !Array.isArray(parsed.ops)) throw new Error(`梳理 JSON 解析失败: ${text.slice(0, 100)}`);
    return parsed.ops.filter((o) => o?.op && Array.isArray(o.ids));
  });
}

/** 自动梳理(M11): 闸门(consolidateDue)到期才拨号; 手动 /memory consolidate 不走此路径不受闸门限制。失败静默, 归档流程无感 */
export async function maybeAutoConsolidate(scope: string): Promise<void> {
  try {
    if (!consolidateDue(scope)) return;
    const facts = factsForLoad(scope).map((f) => ({ id: f.id, content: f.content }));
    if (!facts.length) return;
    const ops = await callConsolidate(scope, facts);
    const r = applyConsolidation(ops, scope, MODEL_REF.id);
    logReminder({ session: null, project: scope, level: "L0", source: "settle", kind: "consolidate", text: `自动梳理: ${r.summary}(应用 ${r.applied} 项)` });
  } catch { /* 梳理失败不阻断归档; 宁缺勿乱 */ }
}

// ---------- 拨号公共层 ----------

/** 拨号 + 调用日志(成功/失败/耗时, 供 /memory stats 统计拨号成功率); 失败照抛, 由调用方计停用 */
async function loggedCall<T>(kind: string, detail: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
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

async function flashChat(system: string, user: string, maxTokens: number, modelId: string = MODEL_REF.id): Promise<string> {
  const store = readJson(join(homedir(), ".pi", "agent", "models-store.json"));
  const models = (store?.[MODEL_REF.provider] as { models?: { id: string; baseUrl?: string }[] } | undefined)?.models;
  const def = models?.find((m) => m.id === modelId);
  if (!def?.baseUrl) throw new Error(`models-store.json 缺 ${modelId} 定义`);
  const auth = readJson(join(homedir(), ".pi", "agent", "auth.json"));
  const key = (auth?.[MODEL_REF.provider] as { key?: string } | undefined)?.key;
  if (!key) throw new Error("auth.json 缺 key");
  const resp = await fetch(`${def.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: modelId,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: maxTokens,
      temperature: 0.1,
      thinking: { type: "disabled" },
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const json = await resp.json() as { choices?: { message?: { content?: string; reasoning_content?: string } }[] };
  const text = json?.choices?.[0]?.message?.content?.trim() || json?.choices?.[0]?.message?.reasoning_content?.trim();
  if (!text) throw new Error("响应为空");
  return text;
}

/** halt 双模型复核(M6 优化): glm-5.3 确认才插话; 复核通道失败返回 true(漏报代价>误报) */
export async function verifyHalt(text: string, actions: string[]): Promise<boolean> {
  try {
    const reply = await loggedCall("verifyHalt", { actions: actions.length }, () => flashChat(
      `你是高危操作复核员。轻量审查模型基于行为元数据判定如下 halt(不可逆错误正在发生):\n"${text}"\n请独立判断该判定是否证据坐实。只输出 yes 或 no; 证据不足或不确定输出 no(误报插话有打扰代价)。`,
      `【行为序列(元数据)】\n${actions.join("\n") || "(无)"}`, 200, "glm-5.3"));
    return reply.trim().toLowerCase().startsWith("yes");
  } catch {
    return true; // 复核通道失败: 保守保留插话
  }
}

function extractJsonGeneric<T>(text: string): T | null {
  const attempts = [text, text.replace(/```(?:json)?|```/g, "")];
  const m = text.match(/\{[\s\S]*\}/);
  if (m) attempts.push(m[0]);
  for (const s of attempts) {
    try { return JSON.parse(s.trim()) as T; } catch { /* 下一尝试 */ }
  }
  return null;
}
