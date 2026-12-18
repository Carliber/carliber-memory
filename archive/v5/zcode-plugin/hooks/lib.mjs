/**
 * lib.mjs — ZCode 宿主层公共库(carliber-memory v5; 判别/门禁/配额/交接全在共享层 extension/, 本文件零判别逻辑)
 *
 * 与 pi/DSH 的本质差异: ZCode hook 逐事件起独立进程(无内存状态), 因此
 * - detector/task 的模块级全局每进程经 restoreDetector/openLedger 灌回
 * - 注入状态(配额/延迟段)用共享层 INJ.SessionState, 与 detector 快照、pending 队列一起持久化在 STATE_DIR/zcode/<session_id>.json(原子写)
 * - 注入通道: Stop(≈turn_end)攒的软注入入 pendingQueue, 下一次 UserPromptSubmit 以 additionalContext flush
 *   (无 steer 通道: L4/L5 审查打断降级为 urgent 队列头)
 * - 台账 key 项目级 zcode:<slug>(hooks 与 mcp-server.mjs 同 key, 与「任务归项目不随会话绑定」一致)
 */
import { basename, join } from "node:path";
import { mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import * as DB from "../../extension/db.ts";
import * as DET from "../../extension/detector.ts";
import * as TL from "../../extension/task.ts";
import * as INJ from "../../extension/inject.ts";
import * as HO from "../../extension/handoff.ts";
import { logReminder, recordLessonFailure, recordLessonHit, lessonSweep, lessonSweepDue } from "../../extension/store.ts";
import { logAction } from "../../extension/actions.ts";
import {
  judgeSemantic, reviewBehavior, verifyHalt, draftFromCorrection, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, behaviorSignal,
  maybeConsolidateFacts, MAX_REVIEW_PER_SESSION,
} from "../../extension/advisor.ts";

export { DB, DET, TL, INJ, HO };

// ---------- hook 进程 IO ----------
export function readHookInput() {
  let raw = "";
  try { raw = readFileSync(0, "utf8"); } catch { /* 无 stdin */ }
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}
export function emit(obj) {
  if (obj) writeSync(1, JSON.stringify(obj) + "\n");
}
export async function runHook(main) {
  let input = {};
  try { input = readHookInput(); } catch { /* 容错 */ }
  try {
    emit(await main(input));
  } catch (e) {
    console.error(`[carliber-memory] ${(e && e.message) || e}`);
  }
  process.exit(0);
}

// ---------- 工具名/入参归一 ----------
export function normTool(name) {
  const t = String(name ?? "").toLowerCase();
  if (t.startsWith("mcp__carliber__")) return t.slice("mcp__carliber__".length);
  if (t === "task") return "agent";
  if (t === "todowrite") return "todo_write";
  if (t === "applypatch") return "edit";
  return t;
}
export function normArgs(args) {
  if (args && typeof args === "object" && args.path == null && args.file_path != null) return { ...args, path: args.file_path };
  return args ?? {};
}

// ---------- 会话状态文件(v2) ----------
export function ledgerKey(cwd) { return `zcode:${basename(cwd || "global")}`; }
const stateDir = () => join(DB.STATE_DIR, "zcode");
function statePath(sessionId) {
  const safe = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "anon";
  return join(stateDir(), `${safe}.json`);
}
export function newState(sessionId, cwd) {
  return {
    v: 2, sessionId, cwd: cwd ?? "", slug: basename(cwd || "global"), key: ledgerKey(cwd),
    inj: INJ.newSessionState(),       // 配额/延迟段/run 段数(共享层状态, 可序列化)
    injected: [], advisorNoted: [],
    turnActions: [], recentActions: [], lastRunInjected: [], runInjected: [],
    pendingQueue: [], lastUserPrompt: "", lastAssistantText: "", correctionThisRun: false,
    judgeEnabled: true, judgeFailStreak: 0, reviewCount: 0, lastDraftAt: 0,
    detector: null,
  };
}
export function loadState(sessionId, cwd) {
  mkdirSync(stateDir(), { recursive: true });
  let st = null;
  try { st = JSON.parse(readFileSync(statePath(sessionId), "utf8")); } catch { /* 新会话/损坏即重建 */ }
  if (!st || st.v !== 2) st = newState(sessionId, cwd);
  st.inj = INJ.restoreState(JSON.stringify({ injectedCount: st.inj?.injectedCount, deferred: st.inj?.deferred, runSegments: st.inj?.runSegments }));
  if (cwd && st.cwd !== cwd) { st.cwd = cwd; st.slug = basename(cwd); st.key = ledgerKey(cwd); }
  return st;
}
export function saveState(st) {
  mkdirSync(stateDir(), { recursive: true });
  st.inj = { injectedCount: st.inj.injectedCount, deferred: [...st.inj.deferred], runSegments: st.inj.runSegments };
  const p = statePath(st.sessionId);
  const tmp = `${p}.${process.pid}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(st)); renameSync(tmp, p); } catch { /* 状态丢失不阻断 */ }
}

// ---------- 内核绑定 ----------
export function bindLedger(cwd, { openSession = false } = {}) {
  const key = ledgerKey(cwd);
  TL.openLedger(cwd, key);
  if (openSession) {
    TL.openSession(key);
    TL.normalizeProjects();
    const stale = TL.staleSessionKeys(key);
    if (stale.length) void HO.backfillStale(key, stale).catch(() => { /* 下次再试 */ });
    if (lessonSweepDue(TL.projectSlug)) {
      void (async () => { try { lessonSweep(TL.projectSlug); await maybeConsolidateFacts(TL.projectSlug); } catch { /* 梳理失败不阻断 */ } })();
    }
  }
  return key;
}
export function hydrate(st) { DET.restoreDetector(st.detector ?? null); }
export function persist(st) { st.detector = DET.snapshotDetector(); }

// ---------- 装载段(共享层拼装: 指纹/衔接/facts/diary/常驻/计数/推送) ----------
export function buildOpenSection(st) {
  let loaded = [];
  const text = INJ.buildOpenSection(st.slug, st.inj, {
    facts: () => { const r = DB.factsForLoadBudgeted(st.slug, 1000); loaded = r.list; return r; },
    diary: () => DB.diaryRecent(3, TL.projectId).map((d) => ({ ...d })),
    fmtTime: (ts) => DB.localTimeOf(ts),
    projectName: TL.projectId == null ? (id) => TL.projectName(id) : null,
    handoff: () => HO.recentHandoffs(st.cwd, null, 3).text,
  });
  if (loaded.length) DB.markFactsLoaded(loaded);
  return text ?? "";
}

// ---------- 行为采集 ----------
export function pushAction(st, toolName, args) {
  const a = args ?? {};
  if (toolName === "read" || toolName === "grep" || toolName === "glob") st.turnActions.push(`read ${String(a?.path ?? a?.pattern ?? "").slice(-80)}`);
  else if (toolName === "edit" || toolName === "write") st.turnActions.push(`${toolName} ${String(a?.path ?? "").slice(-80)}`);
  else if (toolName === "bash") st.turnActions.push(`bash: ${String(a?.command ?? "").split("\n")[0].slice(0, 120)}`);
  else if (toolName === "task") st.turnActions.push(`task ${String(a?.action ?? "")} ${String(a?.title ?? a?.id ?? "").slice(0, 50)}`);
  else if (toolName === "retain") st.turnActions.push(`retain ${String(a?.content ?? "").slice(0, 60)}`);
  else if (toolName === "memorize-lesson") st.lastDraftAt = Date.now();
}
export function extractExitCode(result) {
  try {
    if (typeof result?.exitCode === "number") return result.exitCode;
    if (typeof result?.value?.exitCode === "number") return result.value.exitCode;
    const m = JSON.stringify(result).match(/"exitCode"\s*:\s*(-?\d+)/);
    if (m) return Number(m[1]);
  } catch { /* 容错 */ }
  return undefined;
}

// ---------- 注入队列 ----------
export function queueInject(st, text, meta = {}) {
  st.pendingQueue.push({ text, urgent: !!meta.urgent });
}
export function flushQueue(st) {
  if (!st.pendingQueue.length) return "";
  const urgent = st.pendingQueue.filter((q) => q.urgent);
  const rest = st.pendingQueue.filter((q) => !q.urgent);
  st.pendingQueue = [];
  return [...urgent, ...rest].map((q) => q.text).join("\n\n").slice(0, 6000);
}

// ---------- 规则段(③: 共享层 buildSegment) ----------
export function emitLessons(st, due, seg) {
  const s = INJ.buildSegment(due, st.inj, seg);
  if (!s) return;
  queueInject(st, s.text, { summary: `教训注入(${seg})` });
  for (const id of s.lessonIds) {
    st.injected.push(id);
    st.runInjected.push(id);
    const why = due.find((d) => d.l.id === id)?.why ?? "";
    logReminder({ session: st.key, project: st.slug, level: due.find((d) => d.l.id === id)?.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: id, trigger: `seg=${seg} ${why}` });
  }
}

/** notes 注入: L4/L5 urgent 队列头(无 steer 通道的降级), L2/L3 常规队尾 */
export function injectNotes(st, notes) {
  const halt = notes.filter((n) => n.kind === "halt").slice(0, 2);
  const correct = notes.filter((n) => n.kind === "correct").slice(0, 2);
  const drift = notes.filter((n) => n.kind === "drift").slice(0, INJ.MAX_L3);
  const hits2 = notes.filter((n) => n.kind === "lesson-hit").slice(0, INJ.MAX_L2);
  const urgent = [...halt, ...correct];
  if (urgent.length) {
    const parts = urgent.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[审查] ${n.text}`));
    const head = halt.length
      ? "[审查打断 — 非用户输入] ⚠⚠ 止步: 检测到不可逆/复利性错误正在发生, 立即停止当前动作, 先向用户报告再继续:"
      : "[审查打断 — 非用户输入] ⚠ 审查发现错误正在发生, 建议立即改向:";
    queueInject(st, `${head}\n\n${parts.join("\n\n")}`, { urgent: true });
    for (const n of urgent) logReminder({ session: st.key, project: st.slug, level: n.kind === "halt" ? "L5" : "L4", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
  }
  const picked = [...drift, ...hits2];
  if (!picked.length) return;
  const parts = picked.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[漂移] ${n.text}`));
  const header = drift.length
    ? "[苗头警示 — 非用户输入] ⚠ 审查发现以下行为模式偏移:"
    : "[教训提示 — 非用户输入] 审查发现以下教训与当前行为相关:";
  queueInject(st, `${header}\n\n${parts.join("\n\n")}`);
  for (const n of picked) {
    logReminder({ session: st.key, project: st.slug, level: n.kind === "drift" ? "L3" : "L2", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text, trigger: n.trigger ?? null });
    if (n.lessonId) st.runInjected.push(n.lessonId);
  }
}

// ---------- 轮末写管线: ④ 语义层判别 + 行为审查(信号触发) + 纠正记账/兜底起草 ----------
function mergeResults(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { notes: [...a.notes, ...b.notes], drafts: [...a.drafts, ...b.drafts].slice(0, 2), counters: [...a.counters, ...b.counters].slice(0, 10) };
}
export async function dispatchTurnEnd(st, actions, hits) {
  const correction = st.correctionThisRun;
  st.correctionThisRun = false;
  const taskCtx = TL.sessionTaskContext();
  const input = { projectSlug: st.slug, turnActions: actions, detectorHits: hits, sessionTaskLines: taskCtx.lines, queuedCount: taskCtx.queued };
  let result = null;
  if (st.judgeEnabled && actions.length) {
    try { result = await judgeSemantic(input); st.judgeFailStreak = 0; }
    catch { st.judgeFailStreak++; if (st.judgeFailStreak >= 3) st.judgeEnabled = false; }
  }
  const signal = behaviorSignal(actions, false);
  if (signal && st.reviewCount < MAX_REVIEW_PER_SESSION) {
    st.reviewCount++;
    try { result = mergeResults(result, await reviewBehavior(input, signal)); } catch { /* 审查失败不影响规则段 */ }
  }
  if (result) {
    const applied = applyAdvisorResult(result, st.slug);
    const checked = [];
    for (const n of sanitizeNotes(result.notes)) {
      if (n.kind === "halt" && !(await verifyHalt(n.text, actions))) continue;
      checked.push(n);
    }
    const notes = dropDuplicateHits(checked, new Set([...hits, ...st.runInjected, ...st.lastRunInjected]))
      .filter((n) => { const key = n.lessonId ?? n.text.slice(0, 20); if (st.advisorNoted.includes(key)) return false; st.advisorNoted.push(key); return true; });
    if (notes.length) injectNotes(st, notes);
    if (applied.draftIds.length || applied.rejected.length) {
      logReminder({ session: st.key, project: st.slug, level: "L0", source: "advisor", kind: "draft", text: `生效 ${applied.draftIds.length} 条, 门禁拒 ${applied.rejected.length} 条` });
    }
  }
  if (correction) {
    for (const id of st.lastRunInjected.slice(0, 3)) recordLessonFailure(id, st.slug, "注入后用户仍纠正");
    if (st.lastUserPrompt && Date.now() - st.lastDraftAt > 600_000) await draftFromCorrection(st.slug, st.lastUserPrompt, st.recentActions).catch(() => null);
  }
}

/** 硬闸: critical 命中 → 拦截文案(无 id) */
export function hardGate(st, tool, args) {
  const l = INJ.hardGateCheck(st.slug, tool, args);
  if (!l) return null;
  recordLessonHit(l.id);
  logReminder({ session: st.key, project: st.slug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: tool });
  logAction(st.slug, "gate_block", `硬闸拦了 1 次「${l.title}」`);
  return INJ.hardGateReason(l);
}

// ---------- turn 末(③ 即时段 + 回合末段 + 写管线) ----------
export async function onTurnEnd(st) {
  const hitsCopy = [...DET.turnHits];
  const { now } = INJ.drainTurn(st.inj, st.slug, DET.turnHits, DET.hitTriggers);
  emitLessons(st, now, "即时");
  const due = INJ.agentEndSegment(st.inj, st.slug);
  emitLessons(st, due, "回合末");
  st.lastRunInjected = st.runInjected;
  st.runInjected = [];
  const actions = st.turnActions.splice(0);
  st.recentActions.push(...actions);
  if (st.recentActions.length > 40) st.recentActions = st.recentActions.slice(-40);
  if (!actions.length && !st.correctionThisRun) return;
  await dispatchTurnEnd(st, actions, hitsCopy).catch(() => { /* 内部计数 */ });
}

/** 会话摘要/交接(ZCode 无 pi 会话文件: 降级版 = 最后一条回复) */
export async function settleSummary(st) {
  try { await HO.settleSession(st.key, st.cwd, st.lastAssistantText); } catch { /* 摘要失败不阻断 */ }
}
