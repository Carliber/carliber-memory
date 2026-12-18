/**
 * carliber-memory — pi 宿主层(v5; 设计 docs/DESIGN-v5.md)
 *
 * 本文件只做五件事: 事件接线 · 段投递 · 工具注册(7) · 命令注册(见 commands.ts, 6) · 会话键+cwd。
 * 判别/门禁/配额/梳理/交接/检索全在共享层(store/inject/advisor/handoff/recall/actions), 三宿主零判别逻辑。
 *
 * 读管线: 开场装载段(指纹 → 常驻 → 衔接 → facts → diary → 计数 → 推送; 4000 字符预算) + 规则段(detector 命中 → 命中段)
 *        + 硬闸(critical 命中 → block) + 语义段(仅无触发词的教训走小模型判别)
 * 写管线: retain/diary/memorize-lesson/forget 工具 + 纠正信号起草兜底 + 行为审查(信号触发, ≤8/会话) + 会话退出交接
 */
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { factsForLoadBudgeted, markFactsLoaded, retainFact, archiveFact, resolveConflict, diaryRecent, localTimeOf, factsConflictCount, searchFacts } from "./db.ts";
import { getLesson, rejectLesson, searchLessons, logReminder, recordLessonFailure, recordLessonHit, insertLessonDraft, buildDetectorJson, lessonSweep, lessonSweepDue } from "./store.ts";
import { logAction } from "./actions.ts";
import {
  type SessionState, type DueItem, newSessionState, buildOpenSection as buildOpenSectionShared, drainTurn, buildSegment, agentEndSegment,
  hardGateCheck, hardGateReason, isCorrection, MAX_L2, MAX_L3, type OpenSectionDeps,
} from "./inject.ts";
import { judgeSemantic, reviewBehavior, verifyHalt, draftFromCorrection, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, behaviorSignal, maybeConsolidateFacts, MAX_REVIEW_PER_SESSION, type AdvisorNote, type AdvisorResult } from "./advisor.ts";
import { resetDetector, setLastPrompt, noteToolStart, turnHits, hitTriggers } from "./detector.ts";
import { registerMemoryCommands } from "./commands.ts";
import * as TL from "./task.ts";
import * as HO from "./handoff.ts";
import { searchAll } from "./recall.ts";

const CUSTOM_TYPE = "carliber-memory";
const SETTLE_SCRIPT = fileURLToPath(new URL("./settle.mjs", import.meta.url));
const HANDOFF_IDLE_MS = 10 * 60 * 1000; // 空闲刷新交接
const DRAFT_GUARD_MS = 10 * 60 * 1000;   // 主 agent 已起草则不做兜底起草

interface Ctx {
  cwd: string;
  hasUI: boolean;
  ui: { notify: (msg: string, level?: string) => void; setWidget: (name: string, lines: string[] | undefined) => void };
  sessionManager: { getSessionFile: () => string | null; getBranch: () => { type: string; customType?: string; details?: unknown }[] };
}

// ---------- 会话状态 ----------
let sessionSlug = "";
let sessionCwd = "";
const injState: SessionState = newSessionState();
let turnActions: string[] = [];          // 本轮行为序列(脱敏元数据)
let recentActions: string[] = [];        // 最近 2 轮行为(纠正起草素材)
let lastUserText = "";                   // 本 run 用户开场消息(纠正信号判据)
let correctionThisRun = false;
let lastDraftAt = 0;                     // 本会话最近一次 memorize-lesson 调用时间
let lastRunInjected: string[] = [];      // 上一个 run 注入过的教训(纠正时记 failure)
let runInjected: string[] = [];          // 本 run 注入过的
let judgeEnabled = true, judgeFailStreak = 0;
let reviewCount = 0;
let lastHandoffAt = 0;
const advisorNoted = new Set<string>();
let pendingAdvisorNotes: AdvisorNote[] = [];
let piRef: ExtensionAPI | null = null;
let uiNotify: ((msg: string, level?: string) => void) | null = null;
const hasUI = () => !!uiNotify;
const notifyUI = (msg: string) => { if (uiNotify) uiNotify(msg, "info"); };
let compacting = false;
const isCompacting = () => compacting;

function mergeResults(a: AdvisorResult | null, b: AdvisorResult | null): AdvisorResult | null {
  if (!a) return b;
  if (!b) return a;
  return { notes: [...a.notes, ...b.notes], drafts: [...a.drafts, ...b.drafts].slice(0, 2), counters: [...a.counters, ...b.counters].slice(0, 10) };
}

/** notes 注入分流: lesson-hit/drift → nextTurn; correct/halt → steer(空闲触发新回合); 压缩窗口挂起重放 */
function injectNotes(notes: AdvisorNote[]): void {
  const halt = notes.filter((n) => n.kind === "halt").slice(0, 2);
  const correct = notes.filter((n) => n.kind === "correct").slice(0, 2);
  const drift = notes.filter((n) => n.kind === "drift").slice(0, MAX_L3);
  const hits2 = notes.filter((n) => n.kind === "lesson-hit").slice(0, MAX_L2);
  const urgent = [...halt, ...correct];
  if (urgent.length) {
    const parts = urgent.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[审查] ${n.text}`));
    const head = halt.length
      ? `[审查打断 — 非用户输入] ⚠⚠ 止步: 检测到不可逆/复利性错误正在发生, 立即停止当前动作, 先向用户报告再继续:`
      : `[审查打断 — 非用户输入] ⚠ 审查发现错误正在发生, 建议立即改向:`;
    try {
      piRef?.sendUserMessage(`${head}\n\n${parts.join("\n\n")}`, { deliverAs: "steer", triggerTurn: halt.length > 0 });
      for (const n of urgent) logReminder({ session: TL.sessionKey, project: sessionSlug, level: n.kind === "halt" ? "L5" : "L4", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
    } catch {
      pendingAdvisorNotes.push(...urgent);
    }
  }
  const picked = [...drift, ...hits2];
  if (!picked.length) return;
  const parts = picked.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[漂移] ${n.text}`));
  const header = drift.length
    ? `[苗头警示 — 非用户输入] ⚠ 审查发现以下行为模式偏移:`
    : `[教训提示 — 非用户输入] 审查发现以下教训与当前行为相关:`;
  try {
    piRef?.sendMessage({ customType: CUSTOM_TYPE, content: `${header}\n\n${parts.join("\n\n")}`, display: true, details: { lessonIds: picked.map((n) => n.lessonId ?? n.text) } });
    for (const n of picked) logReminder({ session: TL.sessionKey, project: sessionSlug, level: n.kind === "drift" ? "L3" : "L2", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text, trigger: n.trigger ?? null });
    for (const n of picked) if (n.lessonId) runInjected.push(n.lessonId);
  } catch {
    pendingAdvisorNotes.push(...picked);
  }
}

/** 轮末写管线: ④ 语义层判别(有动作的轮) + 行为审查(信号触发, ≤8/会话) + 纠正记账/兜底起草 */
async function dispatchTurnEnd(actions: string[], hits: string[]): Promise<void> {
  const correction = correctionThisRun;
  correctionThisRun = false;
  const taskCtx = TL.sessionTaskContext();
  const input = { projectSlug: sessionSlug, turnActions: actions, detectorHits: hits, sessionTaskLines: taskCtx.lines, queuedCount: taskCtx.queued };
  let result: AdvisorResult | null = null;
  if (judgeEnabled && actions.length) {
    try { result = await judgeSemantic(input); judgeFailStreak = 0; }
    catch {
      judgeFailStreak++;
      if (judgeFailStreak >= 3) { judgeEnabled = false; notifyUI("语义判别通道连续 3 次失败, 本会话停用(规则段、硬闸、常驻教训不受影响)"); }
    }
  }
  const signal = behaviorSignal(actions, false);
  if (signal && reviewCount < MAX_REVIEW_PER_SESSION) {
    reviewCount++;
    try { result = mergeResults(result, await reviewBehavior(input, signal)); } catch { /* 审查失败不影响规则段 */ }
  }
  if (result) {
    const applied = applyAdvisorResult(result, sessionSlug);
    const checked: AdvisorNote[] = [];
    for (const n of sanitizeNotes(result.notes)) {
      if (n.kind === "halt" && !(await verifyHalt(n.text, actions))) continue;
      checked.push(n);
    }
    const notes = dropDuplicateHits(checked, new Set([...hits, ...runInjected, ...lastRunInjected]))
      .filter((n) => { const key = n.lessonId ?? n.text.slice(0, 20); if (advisorNoted.has(key)) return false; advisorNoted.add(key); return true; });
    if (notes.length) injectNotes(notes);
    if (applied.draftIds.length) logReminder({ session: TL.sessionKey, project: sessionSlug, level: "L0", source: "advisor", kind: "draft", text: `生效 ${applied.draftIds.length} 条, 门禁拒 ${applied.rejected.length} 条` });
  }
  if (correction) {
    // 注入了没改: 上一个 run 刚注入过的教训, 用户仍纠正 → failure(确定性, 不靠模型判)
    for (const id of lastRunInjected.slice(0, 3)) recordLessonFailure(id, sessionSlug, "注入后用户仍纠正");
    // 兜底起草: 主 agent 没起草时(纠正轮内无 memorize-lesson 调用)由小模型起草一次
    if (lastUserText && Date.now() - lastDraftAt > DRAFT_GUARD_MS) {
      void draftFromCorrection(sessionSlug, lastUserText, recentActions).catch(() => { /* 下次纠正再试 */ });
    }
  }
}

// ---------- 装载段 ----------
interface SectionEvent { systemPromptOptions: { sections: Record<string, string> } }

function buildOpenSection(): string | null {
  let loaded: Array<{ id: string }> = [];
  const deps: OpenSectionDeps = {
    facts: () => { const r = factsForLoadBudgeted(sessionSlug, 1000); loaded = r.list; return r; },
    conflicts: () => factsConflictCount(sessionSlug),
    diary: () => diaryRecent(3, TL.projectId),
    fmtTime: localTimeOf,
    projectName: TL.projectId == null ? (id: number) => TL.projectName(id) : null,
    handoff: () => {
      const r = HO.recentHandoffs(sessionCwd, TL.sessionKey, 3);
      HO.backfillMissing(r.missing);
      return r.text;
    },
  };
  const section = buildOpenSectionShared(sessionSlug, injState, deps);
  if (loaded.length) markFactsLoaded(loaded);
  return section;
}

// ---------- 扩展主体 ----------
export default function (pi: ExtensionAPI) {
  piRef = pi;

  pi.on("session_start", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    uiNotify = c.hasUI ? (msg: string, level?: string) => c.ui.notify(msg, level ?? "info") : null;
    sessionCwd = c.cwd;
    sessionSlug = basename(c.cwd); // 仅作 facts/lessons 的 scope; 任务/日记不依赖它
    Object.assign(injState, newSessionState());
    advisorNoted.clear();
    pendingAdvisorNotes = [];
    turnActions = []; recentActions = []; lastUserText = ""; lastRunInjected = []; runInjected = [];
    judgeEnabled = true; judgeFailStreak = 0; reviewCount = 0; lastDraftAt = 0; lastHandoffAt = 0;
    resetDetector();
    compacting = false;
    // 去重集合从 branch 重建(custom 消息 details.lessonIds)
    try {
      for (const e of c.sessionManager.getBranch()) {
        if (e.type === "custom_message" && e.customType === CUSTOM_TYPE) {
          const ids = (e.details as { lessonIds?: string[] } | undefined)?.lessonIds;
          if (Array.isArray(ids)) ids.forEach((id) => { injState.injectedCount[id] = (injState.injectedCount[id] ?? 0) + 1; });
        }
      }
    } catch { injState.injectedCount = {}; }
    // 任务台账开账 + 异常结束会话补交接 + 教训定期梳理(7 天闸门)
    const info = TL.initTaskLedger(c.cwd, () => c.sessionManager.getSessionFile());
    if (info?.staleKeys.length) void HO.backfillStale(TL.sessionKey ?? "", info.staleKeys).catch(() => { /* 下次再试 */ });
    if (info && c.hasUI) TL.refreshWidget(c.ui.setWidget);
    if (lessonSweepDue(sessionSlug)) {
      void (async () => { try { lessonSweep(sessionSlug); await maybeConsolidateFacts(sessionSlug); } catch { /* 梳理失败不阻断 */ } })();
    }
  });

  // 压缩窗口: 注入挂起, 压缩后重放; 去重/配额清零允许重注
  pi.on("session_before_compact", async () => { compacting = true; });
  pi.on("session_compact", async () => {
    injState.injectedCount = {};
    advisorNoted.clear();
    compacting = false;
    if (pendingAdvisorNotes.length) { const q = pendingAdvisorNotes; pendingAdvisorNotes = []; injectNotes(q); }
  });
  pi.on("session_compact_failed", async () => { compacting = false; });

  // 每个 run 开始: 装载段(含衔接) + 台账段
  pi.on("before_agent_start", async (event) => {
    const e = event as { messageType?: string; prompt?: string };
    injState.runSegments = 0;
    if (e.messageType === "user" && e.prompt != null) {
      setLastPrompt(e.prompt);
      lastUserText = e.prompt.slice(0, 300);
      correctionThisRun = isCorrection(e.prompt);
    }
    const section = buildOpenSection();
    if (section) (event as unknown as SectionEvent).systemPromptOptions.sections["carliber-memory"] = section;
    const tl = TL.taskLedgerSection();
    if (tl) (event as unknown as SectionEvent).systemPromptOptions.sections["task-ledger"] = tl;
  });

  // 行为采集 + 规则段匹配(命中即记 hit, 在 detector.ts)
  pi.on("tool_execution_start", async (event) => {
    const e = event as { toolName: string; args?: unknown };
    const a = (e.args ?? {}) as Record<string, unknown>;
    if (e.toolName === "read") turnActions.push(`read ${String(a?.path ?? "").slice(-80)}`);
    else if (e.toolName === "edit" || e.toolName === "write") turnActions.push(`${e.toolName} ${String(a?.path ?? "").slice(-80)}`);
    else if (e.toolName === "bash") turnActions.push(`bash: ${String(a?.command ?? "").split("\n")[0].slice(0, 120)}`);
    else if (e.toolName === "task") turnActions.push(`task ${String(a?.action ?? "")} ${String(a?.title ?? a?.id ?? "").slice(0, 50)}`);
    else if (e.toolName === "retain") turnActions.push(`retain ${String(a?.content ?? "").slice(0, 60)}`);
    else if (e.toolName === "memorize-lesson") lastDraftAt = Date.now();
    noteToolStart(e.toolName, e.args);
  });

  // 硬闸: critical 命中 → block(文案无 id; 用户一句话说明即放行并撤下)
  pi.on("tool_call", async (event) => {
    const e = event as { toolName: string; input?: unknown };
    const l = hardGateCheck(sessionSlug, e.toolName, e.input);
    if (!l) return undefined;
    recordLessonHit(l.id);
    logReminder({ session: TL.sessionKey, project: sessionSlug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: e.toolName });
    logAction(sessionSlug, "gate_block", `硬闸拦了 1 次「${l.title}」`);
    return { block: true, reason: hardGateReason(l) };
  });

  // bash 非零退出补记(仅状态码, 不携输出)
  pi.on("tool_execution_end", async (event) => {
    const e = event as { toolName: string; result?: { exitCode?: number; cancelled?: boolean } };
    if (e.toolName === "bash" && typeof e.result?.exitCode === "number" && e.result.exitCode !== 0 && !e.result?.cancelled) {
      turnActions.push(`bash! exit=${e.result.exitCode}`);
    }
  });

  // 写管线(先于软注入注册): 取走本轮行为序列 + detector 命中副本, 异步判别/审查
  pi.on("turn_end", async () => {
    const actions = turnActions.splice(0);
    const hits = [...turnHits];
    recentActions.push(...actions);
    if (recentActions.length > 40) recentActions = recentActions.slice(-40);
    if (!actions.length && !correctionThisRun) return;
    dispatchTurnEnd(actions, hits).catch(() => { /* 失败计数在内部 */ });
  });

  /** 规则段发段: 共享层拼文本+记账, 本地只做 sendMessage/日志 */
  const emit = (seg: { text: string; lessonIds: string[] }, items: DueItem[], tag: "即时" | "回合末") => {
    pi.sendMessage({ customType: CUSTOM_TYPE, content: seg.text, display: true, details: { lessonIds: seg.lessonIds } });
    for (const d of items) {
      runInjected.push(d.l.id);
      logReminder({ session: TL.sessionKey, project: sessionSlug, level: d.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: d.l.id, trigger: `seg=${tag} ${d.why}` });
    }
  };

  // 规则段软注入: 每 run ≤2 段(首段即时, 其余攒到 run 末合并); 配额/选条/延迟全在共享层
  pi.on("turn_end", async () => {
    const { now } = drainTurn(injState, sessionSlug, turnHits, hitTriggers);
    const seg = buildSegment(now, injState, "即时");
    if (seg) emit(seg, now, "即时");
  });

  // run 结束: 合并补注入本 run 攒下的命中(一段) + 空闲刷新交接
  pi.on("agent_end", async () => {
    const due = agentEndSegment(injState, sessionSlug);
    if (due.length) {
      const seg = buildSegment(due, injState, "回合末");
      if (seg) emit(seg, due, "回合末");
    }
    lastRunInjected = runInjected;
    runInjected = [];
    if (TL.sessionKey && Date.now() - lastHandoffAt > HANDOFF_IDLE_MS) {
      lastHandoffAt = Date.now();
      void HO.settleSession(TL.sessionKey, sessionCwd, "", false).then(() => { /* 会话中只刷新交接, 不结账 */ }).catch(() => { /* 下次 */ });
    }
  });

  pi.on("session_shutdown", async () => {
    if (!TL.sessionKey) return;
    // 退出结账: 降级版交接(100%) → 异步升级; 独立进程, 不阻塞退出
    try {
      const child = spawn(process.execPath, [SETTLE_SCRIPT, TL.sessionKey, sessionCwd], { detached: true, stdio: "ignore" });
      child.unref();
    } catch {
      void HO.settleSession(TL.sessionKey, sessionCwd, "").catch(() => { /* 下次开账补 */ });
    }
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    if (c.hasUI) TL.refreshWidget(c.ui.setWidget);
  });
  pi.on("session_tree", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    if (c.hasUI) TL.onTree((msg, level) => c.ui.notify(msg, level ?? "warn"));
  });

  // ---- 工具(7) ----
  pi.registerTool({
    name: "task",
    label: "Task Ledger",
    description:
      "项目任务台账(跨会话持久; 项目→任务两层, 任务记哪些会话做过)。每项目进行中最多 1 个, 其余排队(按 priority 降序)。任务=checklist:建任务时步骤一次性生成,接手后逐步划掉,全部划完自动归档。action: add(title,goal,steps,when,project?,priority?) | continue(id) 本会话接手 | step(id,n) 划掉第 n 步 | update(id,title,goal) | move(id,to) 改归属 | done(id,learned?,outcome?) 完成归档(learned=本任务学到的可长期记住的一句话,可选) | cancel(id 或数组) | list(project?,all?)",
    parameters: Type.Object({
      action: StringEnum(["add", "continue", "step", "update", "move", "done", "cancel", "list"] as const, { description: "动作" }),
      title: Type.Optional(Type.String({ description: "add/update: 任务标题" })),
      goal: Type.Optional(Type.String({ description: "add/update: 目标/完成标准" })),
      steps: Type.Optional(Type.Array(Type.String(), { description: "add: 步骤清单,一次性拆到原子(不可再拆的小步)" })),
      when: Type.Optional(StringEnum(["now", "later"] as const, { description: "add 必填: now=立刻做(成为进行中并由本会话接手, 原进行中任务带进度回排队) | later=排队" })),
      project: Type.Optional(Type.String({ description: "add: 显式指定项目名/别名; list: 只列该项目" })),
      to: Type.Optional(Type.String({ description: "move: 目标项目名/别名 或 none(无项目); list: all=含归档" })),
      id: Type.Optional(Type.Union([Type.Number(), Type.Array(Type.Number())], { description: "任务 ID(T 后的数字); cancel 可传数组批量作废, 其余动作仅单个" })),
      stepDone: Type.Optional(Type.Number({ description: "step: 划掉第 N 步" })),
      priority: Type.Optional(Type.Number({ description: "add: 1-9, 大的先做(默认 1)" })),
      learned: Type.Optional(Type.String({ description: "done/step 归档: 本任务学到的、以后会用到的一句话(环境/口径/决策), 没有就不填" })),
      outcome: Type.Optional(Type.String({ description: "done/step 归档: 结果一句话(≤60 字)" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = ctx as unknown as Ctx;
      const refresh = () => { if (c.hasUI) TL.refreshWidget(c.ui.setWidget); };
      return { content: [{ type: "text", text: TL.executeTaskAction(params, refresh) }], details: {} };
    },
  });

  pi.registerTool({
    name: "retain",
    label: "Retain Fact",
    description: "把一条以后会用得到的事实/偏好/决策写入记忆库(免审, 直接生效)。只记将来会被用到的(环境/口径/决策/偏好), 不记过程细节; 重复或包含关系的内容自动去重(recall++)不新建。content 一句话; tags 可选; scope 默认当前项目, 'global' 为全局。",
    parameters: Type.Object({
      content: Type.String({ description: "事实一句话" }),
      tags: Type.Optional(Type.String({ description: "标签, 逗号分隔: preference|env|entity|decision" })),
      scope: Type.Optional(Type.String({ description: "默认当前项目 slug; 'global' 为全局" })),
      valid_until: Type.Optional(Type.String({ description: "时效到期时间, ISO 8601; 到期自动退出装载" })),
    }),
    async execute(_id, params) {
      const scope = params.scope?.trim() || sessionSlug;
      if (!scope) return { content: [{ type: "text", text: "Error: 会话未初始化, 无 scope" }], details: {} };
      const r = retainFact(params.content, params.tags ?? null, scope, params.valid_until ?? null);
      return { content: [{ type: "text", text: r.status === "created" ? `已记住 [${r.id}] (${scope})` : `已有相近记忆 [${r.id}], 已强化, 未新建` }], details: {} };
    },
  });

  pi.registerTool({
    name: "recall",
    label: "Recall",
    description: "找东西的唯一入口, 五类一起查: 会话(交接摘要+改过的文件, 给会话文件路径) / 任务 / 日记 / 记忆 facts / 教训。凡「上次/之前/说过/在哪/谁让你」类问题必须先调本工具, 禁止扫目录或翻会话目录。",
    parameters: Type.Object({ query: Type.String({ description: "关键词; 多个词用空格分开" }) }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: searchAll(params.query, { scope: sessionSlug, cwd: sessionCwd }) }], details: {} };
    },
  });

  pi.registerTool({
    name: "forget",
    label: "Forget",
    description: "撤下一条记忆或教训(用户说「这条不对」「别再提 X」时用; 归档不物理删除)。传 id(f:… 事实)、content 关键词(模糊匹配事实内容, 唯一命中直接归档)或 title 关键词(匹配教训标题)。",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "事实 id, 如 f:20261121..." })),
      content: Type.Optional(Type.String({ description: "事实内容关键词(模糊匹配); 多条命中时列出供选" })),
      title: Type.Optional(Type.String({ description: "教训标题关键词" })),
    }),
    async execute(_id, params) {
      if (params.id) {
        const ok = archiveFact(params.id);
        return { content: [{ type: "text", text: ok ? `已归档记忆 ${params.id}` : `Error: 无 active 事实 ${params.id}` }], details: {} };
      }
      if (params.content) {
        const hits = searchFacts(params.content).filter((f) => f.status === "active" && (f.scope === "global" || f.scope === sessionSlug));
        if (!hits.length) return { content: [{ type: "text", text: `Error: 无匹配的生效事实「${params.content}」` }], details: {} };
        if (hits.length > 1) {
          return { content: [{ type: "text", text: `命中 ${hits.length} 条, 给精确关键词或直接传 id:\n${hits.map((f) => `- [${f.id}] ${f.content}`).join("\n")}` }], details: {} };
        }
        archiveFact(hits[0].id);
        return { content: [{ type: "text", text: `已归档记忆 [${hits[0].id}] ${hits[0].content}` }], details: {} };
      }
      if (params.title) {
        const l = searchLessons(params.title).find((x) => x.status === "active" && (x.scope === "global" || x.scope === sessionSlug));
        if (!l) return { content: [{ type: "text", text: `Error: 无匹配的生效教训「${params.title}」` }], details: {} };
        rejectLesson(l.id, "用户一句话否决");
        return { content: [{ type: "text", text: `已撤下教训「${l.title}」, 30 天内不再自动加回` }], details: {} };
      }
      return { content: [{ type: "text", text: "Error: id 或 title 必填" }], details: {} };
    },
  });

  pi.registerTool({
    name: "resolve",
    label: "Resolve Conflict",
    description: "裁决冲突记忆: 两条事实矛盾并存时选定保留哪条; 被选条生效, 同源冲突条归档。用户一句话说了留哪个就调它。",
    parameters: Type.Object({ id: Type.String({ description: "保留的事实 id" }) }),
    async execute(_id, params) {
      const r = resolveConflict(params.id);
      return { content: [{ type: "text", text: "error" in r ? `Error: ${r.error}` : `已裁决, 共处理 ${r.resolved} 条` }], details: {} };
    },
  });

  pi.registerTool({
    name: "diary",
    label: "Diary",
    description: "工作日记: 只要是干活了都记(含不值得登台账的简单任务)。一个工作单元一条, 同 task_id 或同会话 30min 内同项目标题相似自动合并, 不要每轮对话记一条。action: add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id, ids) 并条 | list(days?,project?)",
    parameters: Type.Object({
      action: StringEnum(["add", "update", "merge", "list"] as const, { description: "add 默认" }),
      text: Type.Optional(Type.String({ description: "add/update: 一句话概括做了什么(≤80字)" })),
      outcome: Type.Optional(Type.String({ description: "add/update: 结果/结论(≤60字)" })),
      minutes: Type.Optional(Type.Number({ description: "add/update: 工时(分钟, 可选)" })),
      project: Type.Optional(Type.String({ description: "add: 项目名/别名; 不填按 cwd 默认项目, 无则无项目" })),
      id: Type.Optional(Type.Number({ description: "update/merge: 目标条目 id" })),
      ids: Type.Optional(Type.Array(Type.Number(), { description: "merge: 并入 id 的条目" })),
      days: Type.Optional(Type.Number({ description: "list: 近 N 天(默认 3)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const c = ctx as unknown as Ctx;
      const text = TL.diaryAction(params, sessionSlug);
      if (params.action === "list" || /^Error/.test(text)) { if (c.hasUI) c.ui.notify(text, "info"); }
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "memorize-lesson",
    label: "Memorize Lesson",
    description: "被用户纠正、或发现自己反复犯同一类错时, 当场起草一条教训: 过门禁即生效(无需任何人审批), 下次命中自动注入; 新生效的教训会在用户下次开口时被告知。行为准则类(没有可匹配的命令词)会自动常驻每轮提醒。keywords=能匹配 bash 命令/文件路径的 2-4 个词(给不出就不填)。",
    parameters: Type.Object({
      title: Type.String({ description: "教训标题(一句话, 如 'sed -i 脚本改文件')" }),
      advice: Type.String({ description: "可执行指令, ≤3 行" }),
      severity: Type.Optional(Type.String({ description: "low|medium|high(agent 起草上限 high)" })),
      keywords: Type.Optional(Type.Array(Type.String(), { description: "触发关键词数组, 如 ['svn delete','生产库']; 避免裸词 write/cp/ssh" })),
      resident: Type.Optional(Type.Boolean({ description: "true=每轮常驻提醒(用户说「以后每次都提醒」时)" })),
    }),
    async execute(_id, params) {
      if (!sessionSlug) return { content: [{ type: "text", text: "Error: 会话未初始化" }], details: {} };
      const origin = params.resident ? "correction" : "advisor";
      const r = insertLessonDraft(params.title.slice(0, 80), params.advice, params.severity ?? "medium", sessionSlug, buildDetectorJson(params.keywords), origin);
      if (!r.ok) {
        const dup = r.dupOf ? getLesson(r.dupOf) : undefined;
        return { content: [{ type: "text", text: `未写入: ${r.reason}${dup ? `(已有「${dup.title}」)` : ""}` }], details: {} };
      }
      lastDraftAt = Date.now();
      return { content: [{ type: "text", text: `已记下并生效: ${params.title}` }], details: {} };
    },
  });

  registerMemoryCommands(pi, { getSlug: () => sessionSlug, getCwd: () => sessionCwd, getSessionKey: () => TL.sessionKey });
}
