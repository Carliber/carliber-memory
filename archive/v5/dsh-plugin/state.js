/**
 * state.js — DSH 插件的会话状态层(carliber-memory v5; 判别/门禁/配额/交接全在共享层, 本文件零判别逻辑)
 *
 * 差异于 pi 版(保留): DSH 一个 Host 进程多会话, 每 sessionId 一份状态; extension 模块全局由 bind() 在会话切换时重绑;
 * 注入消息: user 角色 + source.kind='carliber-memory' + form('notice'|'snapshot'); UI notify 无对应物 → 降级为流水。
 */
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import * as DET from "../extension/detector.ts";
import * as INJ from "../extension/inject.ts";
import * as HO from "../extension/handoff.ts";
import { logReminder, recordLessonFailure, recordLessonHit, lessonSweep, lessonSweepDue } from "../extension/store.ts";
import { logAction } from "../extension/actions.ts";
import {
  judgeSemantic, reviewBehavior, verifyHalt, draftFromCorrection, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, behaviorSignal,
  maybeConsolidateFacts, MAX_REVIEW_PER_SESSION,
} from "../extension/advisor.ts";

/** createUserMessage 可用则用(dsh-llm), 不可用则手搓同构消息 */
let makeUserMessage = (text, form, summary) => ({
  role: "user",
  id: randomUUID(),
  content: [{ type: "text", text }],
  source: { kind: "carliber-memory", ...(form === "notice" ? { form, summary: summary.slice(0, 120) } : { form, sections: [{ name: "carliber-memory", text }] }) },
});
export async function initMessageFactory() {
  try {
    const m = await import("@deepseek-ai/dsh-llm");
    if (typeof m.createUserMessage === "function") {
      makeUserMessage = (text, form, summary) =>
        m.createUserMessage({
          content: [{ type: "text", text }],
          source: { kind: "carliber-memory", ...(form === "notice" ? { form, summary: summary.slice(0, 120) } : { form, sections: [{ name: "carliber-memory", text }] }) },
        });
    }
  } catch { /* 手搓兜底已就位 */ }
}

// ---------- 会话状态 ----------
export const sessions = new Map(); // sessionId → st
let boundId = null;

export function getSt(agent) {
  if (!agent?.session) return undefined;
  const id = agent.session.id;
  let st = sessions.get(id);
  if (!st) {
    st = newSt(id, agent);
    sessions.set(id, st);
  }
  st.agent = agent; // 永远指向最新 agent 实例(compaction 后会重建)
  return st;
}

function newSt(id, agent) {
  const cwd = agent.session.header?.cwd ?? "";
  return {
    key: String(id), slug: basename(cwd || "global"), cwd,
    agent, advisorNoted: new Set(),
    inj: INJ.newSessionState(),
    turnActions: [], recentActions: [], lastRunInjected: [], runInjected: [], pendingNotes: [],
    judgeEnabled: true, judgeFailStreak: 0, reviewCount: 0, lastDraftAt: 0,
    compacting: false, lastAssistantText: "", lastUserPrompt: "", correctionThisRun: false,
  };
}

/** 把 extension 模块全局绑到该会话(切换时重置 detector + 重开台账) */
export function bind(agent) {
  const st = getSt(agent);
  if (!st) return undefined;
  if (boundId !== st.key) {
    DET.resetDetector();
    DET.setLastPrompt(st.lastUserPrompt);
    TL.openLedger(st.cwd, st.key);
    boundId = st.key;
  }
  return st;
}
export function bindSt(st) {
  if (!st?.agent) return undefined;
  return bind(st.agent);
}

// ---------- 会话生命周期 ----------
export function initSession(agent) {
  const st = getSt(agent);
  bind(agent);
  TL.openSession(st.key);
  const normalized = TL.normalizeProjects();
  const staleKeys = TL.staleSessionKeys(st.key);
  if (staleKeys.length) void HO.backfillStale(st.key, staleKeys).catch(() => { /* 下次再试 */ });
  if (lessonSweepDue(st.slug)) {
    void (async () => { try { lessonSweep(st.slug); await maybeConsolidateFacts(st.slug); } catch { /* 梳理失败不阻断 */ } })();
  }
  return { staleKeys, normalized };
}

export function disposeSession(agent) {
  const id = agent?.session?.id;
  const st = sessions.get(id);
  if (!st) return;
  try {
    // DSH 会话无 pi 会话文件: 交接降级版 = 最后一条回复; 同步落 ended_at+summary, 异步补 handoff
    const summary = (st.lastAssistantText || "").replace(/\s+/g, " ").trim().slice(0, 120);
    TL.getTasksDb().prepare("UPDATE sessions SET ended_at = ?, summary = COALESCE(summary, ?) WHERE session_key = ? AND ended_at IS NULL")
      .run(new Date().toISOString(), summary || "(异常结束)", st.key);
    if (summary) void HO.settleSession(st.key, st.cwd, st.lastAssistantText).catch(() => { /* 下次开账补 */ });
  } catch { /* 结账失败不阻断卸载 */ }
  if (st.agent === agent) sessions.delete(id);
}

// ---------- 行为采集 ----------
export function pushAction(st, toolName, args) {
  const a = (args ?? {});
  if (toolName === "read" || toolName === "grep" || toolName === "glob") {
    st.turnActions.push(`read ${String(a?.path ?? a?.pattern ?? "").slice(-80)}`);
  } else if (toolName === "edit" || toolName === "write") {
    st.turnActions.push(`${toolName} ${String(a?.path ?? "").slice(-80)}`);
  } else if (toolName === "bash") {
    st.turnActions.push(`bash: ${String(a?.command ?? "").split("\n")[0].slice(0, 120)}`);
  } else if (toolName === "task") {
    st.turnActions.push(`task ${String(a?.action ?? "")} ${String(a?.title ?? a?.id ?? "").slice(0, 50)}`);
  } else if (toolName === "retain") {
    st.turnActions.push(`retain ${String(a?.content ?? "").slice(0, 60)}`);
  } else if (toolName === "memorize-lesson") {
    st.lastDraftAt = Date.now();
  }
}

/** tools/result 里抠 bash exit code(结构未知, 多路尝试) */
export function extractExitCode(result) {
  try {
    if (typeof result?.value?.exitCode === "number") return result.value.exitCode;
    const s = JSON.stringify(result);
    const m = s.match(/"exitCode"\s*:\s*(-?\d+)/);
    if (m) return Number(m[1]);
  } catch { /* 容错 */ }
  return undefined;
}

// ---------- 注入原语 ----------
function injectNext(st, text, summary) {
  st.agent?.inject(makeUserMessage(text, "notice", summary));
}
function injectSteer(st, text, summary) {
  st.agent?.steer(makeUserMessage(text, "notice", summary));
}

// ---------- 装载段(指纹/衔接/facts/diary/常驻/计数/推送; 共享层拼装) ----------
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

// ---------- 规则段(③: 共享层 drainTurn/buildSegment) ----------
function emit(st, seg, items, tag) {
  injectNext(st, seg.text, `教训注入(${tag})`);
  for (const d of items) {
    st.runInjected.push(d.l.id);
    logReminder({ session: st.key, project: st.slug, level: d.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: d.l.id, trigger: `seg=${tag} ${d.why}` });
  }
}

/** notes 注入分流: L4/L5 steer / L2/L3 inject; 压缩窗口挂起 */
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
    if (st.agent && !st.compacting) {
      injectSteer(st, `${head}\n\n${parts.join("\n\n")}`, "审查打断");
      for (const n of urgent) logReminder({ session: st.key, project: st.slug, level: n.kind === "halt" ? "L5" : "L4", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
    } else st.pendingNotes.push(...urgent);
  }
  const picked = [...drift, ...hits2];
  if (!picked.length) return;
  const parts = picked.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[漂移] ${n.text}`));
  const header = drift.length
    ? "[苗头警示 — 非用户输入] ⚠ 审查发现以下行为模式偏移:"
    : "[教训提示 — 非用户输入] 审查发现以下教训与当前行为相关:";
  if (!st.agent || st.compacting) { st.pendingNotes.push(...picked); return; }
  injectNext(st, `${header}\n\n${parts.join("\n\n")}`, "提示");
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
      .filter((n) => { const key = n.lessonId ?? n.text.slice(0, 20); if (st.advisorNoted.has(key)) return false; st.advisorNoted.add(key); return true; });
    if (notes.length) injectNotes(st, notes);
    if (applied.draftIds.length || applied.rejected.length) {
      logReminder({ session: st.key, project: st.slug, level: "L0", source: "advisor", kind: "draft", text: `生效 ${applied.draftIds.length} 条, 门禁拒 ${applied.rejected.length} 条` });
    }
  }
  if (correction) {
    for (const id of st.lastRunInjected.slice(0, 3)) recordLessonFailure(id, st.slug, "注入后用户仍纠正");
    if (st.lastUserPrompt && Date.now() - st.lastDraftAt > 600_000) void draftFromCorrection(st.slug, st.lastUserPrompt, st.recentActions).catch(() => { /* 下次再试 */ });
  }
}

/** 硬闸(tool_call 阶段): 返回 block reason 或 null */
export function hardGate(st, toolName, input) {
  const l = INJ.hardGateCheck(st.slug, toolName, input);
  if (!l) return null;
  recordLessonHit(l.id);
  logReminder({ session: st.key, project: st.slug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: toolName });
  logAction(st.slug, "gate_block", `硬闸拦了 1 次「${l.title}」`);
  return INJ.hardGateReason(l);
}

// ---------- turn 起/末 ----------
export function onTurnStart(st) {
  st.inj.runSegments = 0;
}

export async function onTurnEnd(st) {
  bindSt(st);
  const hitsCopy = [...DET.turnHits];
  const { now } = INJ.drainTurn(st.inj, st.slug, DET.turnHits, DET.hitTriggers);
  const seg = INJ.buildSegment(now, st.inj, "即时");
  if (seg) emit(st, seg, now, "即时");
  const due = INJ.agentEndSegment(st.inj, st.slug); // DSH turn/end == run 末
  if (due.length) {
    const seg2 = INJ.buildSegment(due, st.inj, "回合末");
    if (seg2) emit(st, seg2, due, "回合末");
  }
  st.lastRunInjected = st.runInjected;
  st.runInjected = [];
  const actions = st.turnActions.splice(0);
  st.recentActions.push(...actions);
  if (st.recentActions.length > 40) st.recentActions = st.recentActions.slice(-40);
  if (!actions.length && !st.correctionThisRun) return;
  await dispatchTurnEnd(st, actions, hitsCopy).catch(() => { /* 内部计数 */ });
}

// ---------- 压缩 ----------
export function onCompactionStart(st) { st.compacting = true; }
export function onCompactionEnd(st) {
  st.inj.injectedCount = {};
  st.advisorNoted.clear();
  st.compacting = false;
  if (st.pendingNotes.length && st.agent) {
    const queued = st.pendingNotes; st.pendingNotes = [];
    injectNotes(st, queued);
  }
}
