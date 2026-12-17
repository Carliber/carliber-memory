/**
 * state.js — DSH 插件的会话状态层(lessons-v5: 教训注入决策全部调共享层 extension/inject.ts, 本文件零判别逻辑)
 *
 * 差异于 pi 版(保留):
 * - DSH 一个 Host 进程多会话: 每 sessionId 一份状态(sessions Map);
 *   extension 模块(detector/task)的模块级全局由 bind() 在会话切换时重绑
 * - 注入消息: user 角色 + source.kind='carliber-memory' + form('notice'|'snapshot')
 * - UI notify 无对应物: 通知降级为 reminder_log / call_log 流水
 *
 * 教训四通道(pi/DSH 同一份实现): ①常驻 ②索引+攒账 → INJ.buildOpenSection; ③关键词命中 → INJ.drainTurn/buildSegment/agentEndSegment; 硬闸 → INJ.hardGateCheck
 */
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import * as DET from "../extension/detector.ts";
import * as INJ from "../extension/inject.ts";
import {
  callAdvisor, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, callSettleTask, verifyHalt, maybeAutoConsolidate,
} from "../extension/advisor.ts";

/** createUserMessage 可用则用(dsh-llm), 不可用则手搓同构消息(运行时只校验形状) */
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

/** extension 模块全局当前绑定的会话(单进程内串行重绑) */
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
    agent, injected: new Set(), advisorNoted: new Set(),
    inj: INJ.newSessionState(), // 配额/延迟段/run 段数(共享层状态)
    turnActions: [], pendingActions: [], pendingHits: [], pendingNotes: [],
    advisorEnabled: true, advisorFailStreak: 0, advisorInFlight: false,
    compacting: false, lastAssistantText: "", lastUserPrompt: "",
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

/** session/event 无 agent 载荷时用会话内缓存的 agent 绑 */
export function bindSt(st) {
  if (!st?.agent) return undefined;
  return bind(st.agent);
}

// ---------- 会话生命周期 ----------
export function initSession(agent) {
  const st = getSt(agent);
  bind(agent);
  TL.openSession(st.key);
  const settled = TL.settleStaleSessions(st.key);
  const normalized = TL.normalizeProjects();
  return { settled: settled.length, normalized };
}

export function disposeSession(agent) {
  const id = agent.session?.id;
  const st = sessions.get(id);
  if (!st) return;
  try {
    const summary = (st.lastAssistantText || "").replace(/\s+/g, " ").trim().slice(0, 120) || "(未结账)";
    TL.getTasksDb().prepare("UPDATE sessions SET summary = ?, ended_at = ? WHERE session_key = ? AND ended_at IS NULL")
      .run(summary, new Date().toISOString(), st.key);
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

// ---------- 装载段(①② 通道: 调共享层, facts/diary 由 DSH 侧注入依赖) ----------
export function buildOpenSection(st) {
  return INJ.buildOpenSection(st.slug, st.inj, {
    facts: () => DB.factsForLoadBudgeted(st.slug),
    diary: () => DB.diarySince(st.slug, 3).map((d) => ({ ...d, local_date: d.local_date ?? DB.localDateOf(d.ts) })),
    fmtTime: (ts) => ts.slice(11, 16),
    projectName: null,
  }) ?? "";
}

// ---------- 规则段(③ 通道: 调共享层 drainTurn/buildSegment) ----------
function emit(st, seg, items, tag) {
  injectNext(st, seg.text, `教训注入(${tag}) ${seg.lessonIds.join(",")}`);
  for (const d of items) {
    st.injected.add(d.l.id);
    DB.logReminder({ session: st.key, project: st.slug, level: d.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: d.l.id, trigger: `seg=${tag} ${d.why}` });
  }
}

/** pi injectAdvisorNotes 移植: L4/L5 steer / L2/L3 inject; 压缩窗口挂起(advisor 通道节流常量取共享层) */
export function injectAdvisorNotes(st, notes) {
  const halt = notes.filter((n) => n.kind === "halt").slice(0, 2);
  const correct = notes.filter((n) => n.kind === "correct").slice(0, 2);
  const drift = notes.filter((n) => n.kind === "drift").slice(0, INJ.MAX_L3);
  const hits2 = notes.filter((n) => n.kind === "lesson-hit").slice(0, INJ.MAX_L2);
  const urgent = [...halt, ...correct];
  if (urgent.length && st.agent && !st.compacting) {
    const parts = urgent.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[审查] ${n.text}`));
    const head = halt.length
      ? `[审查打断 — advisor 注入, 非用户输入] ⚠⚠ 止步: 检测到不可逆/复利性错误正在发生, 立即停止当前动作, 先向用户报告再继续:`
      : `[审查打断 — advisor 注入, 非用户输入] ⚠ 审查发现错误正在发生, 建议立即改向:`;
    injectSteer(st, `${head}\n\n${parts.join("\n\n")}`, `审查打断 ${urgent.map((n) => n.kind).join(",")}`);
    for (const n of urgent) DB.logReminder({ session: st.key, project: st.slug, level: n.kind === "halt" ? "L5" : "L4", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
  } else if (urgent.length) {
    st.pendingNotes.push(...urgent);
  }
  const picked = [...drift, ...hits2];
  if (!picked.length) return;
  const parts = picked.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[漂移] ${n.text}`));
  const header = drift.length
    ? `[苗头警示 — advisor 注入, 非用户输入] ⚠ 审查发现以下行为模式偏移:`
    : `[教训提示 — advisor 注入, 非用户输入] 审查发现以下教训与当前行为相关:`;
  if (!st.agent || st.compacting) { st.pendingNotes.push(...picked); return; }
  injectNext(st, `${header}\n\n${parts.join("\n\n")}`, `advisor 提示 ${picked.map((n) => n.lessonId ?? n.kind).join(",")}`);
  for (const n of picked) DB.logReminder({ session: st.key, project: st.slug, level: n.kind === "drift" ? "L3" : "L2", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
}

// ---------- advisor 拨号(pi dispatchAdvisor 移植) ----------
export async function dispatchAdvisor(st, actions, hits) {
  st.advisorInFlight = true;
  try {
    const taskCtx = TL.sessionTaskContext();
    const result = await callAdvisor({ projectSlug: st.slug, turnActions: actions, detectorHits: hits, sessionTaskLines: taskCtx.lines, queuedCount: taskCtx.queued });
    st.advisorFailStreak = 0;
    const applied = applyAdvisorResult(result, st.slug);
    const checked = [];
    for (const n of sanitizeNotes(result.notes)) {
      if (n.kind === "halt" && !(await verifyHalt(n.text, actions))) continue;
      checked.push(n);
    }
    const notes = dropDuplicateHits(checked, new Set([...hits, ...st.injected]))
      .filter((n) => {
        const key = n.lessonId ?? n.text.slice(0, 20);
        if (st.advisorNoted.has(key)) return false;
        st.advisorNoted.add(key);
        return true;
      });
    if (notes.length) injectAdvisorNotes(st, notes);
    if (applied.draftIds.length || applied.rejected.length) {
      DB.logReminder({ session: st.key, project: st.slug, level: "L0", source: "advisor", kind: "draft", text: `起草 ${applied.draftIds.length} 条, 门禁拒 ${applied.rejected.length} 条${applied.rejected.length ? `(${applied.rejected.map((r) => r.reason.slice(0, 40)).join("; ")})` : ""}` });
    }
  } catch {
    st.advisorFailStreak++;
    if (st.advisorFailStreak >= 3) st.advisorEnabled = false;
  } finally {
    st.advisorInFlight = false;
    if (st.pendingActions.length && st.advisorEnabled && !st.compacting) {
      const merged = st.pendingActions; st.pendingActions = [];
      const mergedHits = st.pendingHits; st.pendingHits = [];
      dispatchAdvisor(st, merged, mergedHits).catch(() => { /* 内部计数 */ });
    }
    if (st.pendingNotes.length && !st.compacting && st.agent) {
      const queued = st.pendingNotes; st.pendingNotes = [];
      injectAdvisorNotes(st, queued);
    }
  }
}

/** 硬闸(tool_call 阶段): 返回 block reason 或 null */
export function hardGate(st, toolName, input) {
  const l = INJ.hardGateCheck(st.slug, toolName, input);
  if (!l) return null;
  DB.logReminder({ session: st.key, project: st.slug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: toolName });
  return `[教训硬闸 ${l.id}] ${l.title}\n${l.advice ?? ""}`;
}

// ---------- turn 末(pi turn_end ×2 + agent_end 合并到 DSH turn/end) ----------
export function onTurnEnd(st) {
  bindSt(st);
  const hitsCopy = [...DET.turnHits]; // advisor 输入副本(软注入随后消费 turnHits)
  // ③ 即时段
  const { now } = INJ.drainTurn(st.inj, st.slug, DET.turnHits, DET.hitTriggers);
  const seg = INJ.buildSegment(now, st.inj, "即时");
  if (seg) emit(st, seg, now, "即时");
  // ③ 回合末合并段(DSH turn/end == run 末)
  const due = INJ.agentEndSegment(st.inj, st.slug);
  if (due.length) {
    const seg2 = INJ.buildSegment(due, st.inj, "回合末");
    if (seg2) emit(st, seg2, due.slice(0, INJ.MAX_END_SEGMENT), "回合末");
  }
  // ④ 写管线: 有实质行为才拨号(纯问答轮跳过)
  const actions = st.turnActions.splice(0);
  if (INJ.qualifiesForAdvisor(actions) && st.advisorEnabled) {
    if (st.advisorInFlight) { st.pendingActions.push(...actions); st.pendingHits.push(...hitsCopy); }
    else dispatchAdvisor(st, actions, hitsCopy).catch(() => { /* 内部计数 */ });
  }
}

// ---------- 压缩(pi session_before_compact/compact) ----------
export function onCompactionStart(st) { st.compacting = true; }
export function onCompactionEnd(st) {
  st.injected.clear();
  st.inj.injectedCount = {}; // 压缩后允许重注(配额重算)
  st.compacting = false;
  if (st.pendingNotes.length && st.agent) {
    const queued = st.pendingNotes; st.pendingNotes = [];
    injectAdvisorNotes(st, queued);
  }
}

// ---------- 任务归档沉淀拨号(pi settleTaskFacts 移植) ----------
export function settleTaskFacts(st, t) {
  if (!st) return;
  void (async () => {
    try {
      let steps = [];
      try { steps = (JSON.parse(t.steps ?? "[]")).map((s) => s.text); } catch { /* 空步骤 */ }
      const r = await callSettleTask({
        taskTitle: t.title, taskGoal: t.goal, taskSteps: steps, scope: st.slug,
        activeFacts: DB.factsForLoad(st.slug).map((f) => ({ id: f.id, content: f.content })),
      });
      for (const c of r.facts.slice(0, 5)) {
        DB.settleFact(c.content, c.tags ?? null, st.slug, c.action, c.supersedes);
      }
      if (r.outcome) DB.updateDiaryOutcome(`T${t.id}`, r.outcome);
      await maybeAutoConsolidate(st.slug);
    } catch { /* 沉淀失败不阻断归档 */ }
  })();
}
