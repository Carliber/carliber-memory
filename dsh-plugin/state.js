/**
 * dsh-plugin/state.js — DSH 宿主状态层(v6): 每会话一份 { key,cwd,scope,ss(SessionState),pendingNotes }
 * 所有判定在 extension/core; 本文件只做状态存放与消息通道适配。
 */
import { resolveScope } from "../extension/core/scope.ts";
import { newSessionState, restoreState, serializeState } from "../extension/core/observe.ts";
import { ensureSession, backfillStale, recordMaterial, settleSession } from "../extension/core/handoff.ts";
import { lessonSweep, lessonSweepDue } from "../extension/core/lessons.ts";

let makeUserMessage = (text, form, summary) => ({
  role: "user",
  id: `cm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  content: [{ type: "text", text }],
  source: { kind: "carliber-memory", ...(form === "notice" ? { form, summary: String(summary ?? "").slice(0, 120) } : { form, sections: [{ name: "carliber-memory", text }] }) },
});

export async function initMessageFactory() {
  try {
    const m = await import("@deepseek-ai/dsh-llm");
    if (typeof m.createUserMessage === "function") {
      makeUserMessage = (text, form, summary) =>
        m.createUserMessage({
          content: [{ type: "text", text }],
          source: { kind: "carliber-memory", ...(form === "notice" ? { form, summary: String(summary ?? "").slice(0, 120) } : { form, sections: [{ name: "carliber-memory", text }] }) },
        });
    }
  } catch { /* 手搓兜底已就位 */ }
}

export const sessions = new Map(); // sessionId -> st

export function getSt(agent) {
  if (!agent?.session) return undefined;
  const id = String(agent.session.id);
  let st = sessions.get(id);
  if (!st) { st = newSt(id, agent); sessions.set(id, st); }
  st.agent = agent;
  return st;
}

function newSt(id, agent) {
  const cwd = String(agent.session.header?.cwd ?? "");
  const sc = resolveScope(cwd);
  return {
    key: id, cwd, scope: sc.scope, projectId: sc.projectId, currentModel: undefined,
    ss: newSessionState(id, cwd, sc.scope),
    pendingNotes: [], lastHandoffAt: 0, lastRiskAt: 0, agent,
  };
}

export function bind(agent) { return getSt(agent); }

export function initSession(agent) {
  const st = getSt(agent);
  if (!st) return;
  try { ensureSession(st.key, st.cwd); } catch { /* 开账失败不阻断 */ }
  void backfillStale(st.key).catch(() => { /* 下次再试 */ });
  try { if (lessonSweepDue(st.scope)) lessonSweep(st.scope); } catch { /* 梳理失败不阻断 */ }
}

export function disposeSession(agent) {
  const id = String(agent?.session?.id ?? "");
  const st = sessions.get(id);
  if (!st) return;
  void settleSession(st.key, st.cwd, { final: true }).catch(() => { /* 下次开账补 */ });
  sessions.delete(id);
}

export function injectNext(st, text, summary) { try { st.agent?.inject?.(makeUserMessage(text, "notice", summary)); } catch { /* 忽略 */ } }
export function injectSteer(st, text, summary) { try { st.agent?.steer?.(makeUserMessage(text, "notice", summary)); } catch { /* 忽略 */ } }

export function getSS(st) { return restoreState(JSON.stringify(st.ss), { sessionKey: st.key, cwd: st.cwd, scope: st.scope }); }
export function setSS(st, ss) { st.ss = JSON.parse(serializeState(ss)); }

export { recordMaterial, settleSession };
