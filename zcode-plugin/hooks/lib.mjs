/**
 * zcode-plugin/hooks/lib.mjs — ZCode 宿主层公共库(v6; 判定/门禁/编译/交接全在 extension/core)
 *
 * ZCode hook 逐事件独立进程: SessionState 序列化存 STATE_DIR/zcode/<session_id>.json(原子写);
 * 软注入 queue -> 下次 UserPromptSubmit 以 additionalContext flush; 无 SessionEnd -> Stop 刷新交接, ended_at 由下次开账 backfillStale 补。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../../extension/core/base.ts";
import { resolveScope } from "../../extension/core/scope.ts";
import {
  newSessionState, restoreState, serializeState, observeUserMessage, observeToolStart, observeToolEnd,
  drainTurn, collectEnd, enqueueDue, hardGateCheck, riskSignalOf, riskMessage,
} from "../../extension/core/observe.ts";
import { buildSegment, hardGateReason } from "../../extension/core/compile.ts";
import { buildOpenSection, applyShown } from "../../extension/core/snapshot.ts";
import { judgeSemantic } from "../../extension/core/judge.ts";
import { buildPrefetch } from "../../extension/core/prefetch.ts";
import { ingestLiveMessage } from "../../extension/core/messages.ts";
import { zcodeSessionKey } from "../../extension/core/paths.ts";
import { metaSet } from "../../extension/core/store.ts";
import { insertLesson, recordFailure, recordHit, applySemanticOutcome, lessonSweep, lessonSweepDue } from "../../extension/core/lessons.ts";
import { logAction } from "../../extension/core/actions.ts";
import { ensureSession, backfillStale, recordMaterial, settleSession } from "../../extension/core/handoff.ts";
import { ledgerText } from "../../extension/core/tasks.ts";

export { settleSession, recordMaterial };

// ---------- hook IO ----------
export function readHookInput() {
  let raw = "";
  try { raw = readFileSync(0, "utf8"); } catch { /* 无 stdin */ }
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}
export function emit(obj) { if (obj) writeSync(1, JSON.stringify(obj) + "\n"); }
export async function runHook(main) {
  let input = {};
  try { input = readHookInput(); } catch { /* 容错 */ }
  try { emit(await main(input)); } catch (e) { console.error(`[carliber-memory] ${(e && e.message) || e}`); }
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
export function extractExitCode(result) {
  try {
    if (typeof result?.exitCode === "number") return result.exitCode;
    if (typeof result?.value?.exitCode === "number") return result.value.exitCode;
    const m = JSON.stringify(result ?? {}).match(/"exitCode"\s*:\s*(-?\d+)/);
    if (m) return Number(m[1]);
  } catch { /* 容错 */ }
  return undefined;
}

// ---------- 会话状态文件 ----------
export function ledgerKey(cwd) { return zcodeSessionKey(cwd); }
const stateDir = () => join(STATE_DIR, "zcode");
function statePath(sessionId) {
  const safe = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "anon";
  return join(stateDir(), `${safe}.json`);
}
export function loadState(sessionId, cwd) {
  mkdirSync(stateDir(), { recursive: true });
  let raw = null;
  try { raw = JSON.parse(readFileSync(statePath(sessionId), "utf8")); } catch { /* 新会话 */ }
  const key = ledgerKey(cwd);
  const sc = resolveScope(cwd);
  if (!raw || raw.v !== 6 || raw.cwd !== cwd) {
    const ss = newSessionState(key, cwd, sc.scope);
    return { v: 6, sessionId, cwd, key, scope: sc.scope, ss: JSON.parse(serializeState(ss)), pendingQueue: [], lastRiskAt: 0, lastHandoffAt: 0 };
  }
  raw.key = key; raw.scope = sc.scope;
  if (!Array.isArray(raw.pendingQueue)) raw.pendingQueue = [];
  return raw;
}
export function saveState(st) {
  mkdirSync(stateDir(), { recursive: true });
  const p = statePath(st.sessionId);
  const tmp = `${p}.${process.pid}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(st)); renameSync(tmp, p); } catch { /* 状态丢失不阻断 */ }
}
function getSS(st) { return restoreState(JSON.stringify(st.ss), { sessionKey: st.key, cwd: st.cwd, scope: st.scope }); }
function setSS(st, ss) { st.ss = JSON.parse(serializeState(ss)); }

export function bindLedger(cwd, { openSession = false } = {}) {
  const key = ledgerKey(cwd);
  if (openSession) {
    try { ensureSession(key, cwd); } catch { /* 忽略 */ }
    void backfillStale(key).catch(() => { /* 下次再试 */ });
    const sc = resolveScope(cwd);
    try { if (lessonSweepDue(sc.scope)) lessonSweep(sc.scope); } catch { /* 忽略 */ }
  }
  return key;
}

// ---------- 装载段 ----------
export function openSection(st) {
  const ss = getSS(st);
  const res = buildOpenSection({ scope: st.scope, sessionKey: st.key, cwd: st.cwd });
  applyShown(ss, res);
  setSS(st, ss);
  const ledger = ledgerText(st.key, st.cwd);
  return [res.text, ledger].filter(Boolean).join("\n\n");
}

// ---------- 注入队列 ----------
export function queueInject(st, text, meta = {}) { st.pendingQueue.push({ text, urgent: !!meta.urgent }); }
export function flushQueue(st) {
  if (!st.pendingQueue.length) return "";
  const urgent = st.pendingQueue.filter((q) => q.urgent);
  const rest = st.pendingQueue.filter((q) => !q.urgent);
  st.pendingQueue = [];
  return [...urgent, ...rest].map((q) => q.text).join("\n\n").slice(0, 4000);
}

// ---------- 事件处理 ----------
export function onUserPrompt(st, prompt) {
  const ss = getSS(st);
  if (prompt) {
    const r = observeUserMessage(ss, String(prompt));
    setSS(st, ss);
    try { recordMaterial(st.key, st.cwd, { userMsg: String(prompt) }); } catch { /* 忽略 */ }
    try {
      metaSet(`zcode_lastuser:${st.key}`, String(prompt).slice(0, 2000));
      metaSet(`zcode_corr:${st.key}`, r.correction ? "1" : "0");
    } catch { /* 忽略 */ }
    try { const pf = buildPrefetch(String(prompt), { scope: st.scope }); if (pf) queueInject(st, pf); } catch { /* 忽略 */ }
    try { ingestLiveMessage(st.key, { role: "user", text: String(prompt) }); } catch { /* 忽略 */ }
  }
  ss.runSegments = 0;
  setSS(st, ss);
}

/** 返回 deny 原因或 null(放行) */
export function onPreTool(st, tool, args) {
  const ss = getSS(st);
  const gated = hardGateCheck(ss, tool, args);
  if (gated) {
    recordHit(gated.id, `hard-gate ${tool}`);
    logAction(st.scope, "gate_block", `硬闸拦了 1 次「${gated.title}」`);
    setSS(st, ss);
    return hardGateReason(gated);
  }
  const r = observeToolStart(ss, tool, args);
  if (r.artifact) { try { recordMaterial(st.key, st.cwd, { artifact: r.artifact }); } catch { /* 忽略 */ } }
  setSS(st, ss);
  return null;
}

export function onPostTool(st, tool, exitCode) {
  const ss = getSS(st);
  observeToolEnd(ss, tool, exitCode);
  setSS(st, ss);
}

export function resetCompact(st) {
  const ss = getSS(st);
  ss.injectedCount = {};
  ss.runSegments = 0;
  ss.compacting = false;
  setSS(st, ss);
}

export async function onStop(st, lastAssistantMessage) {
  const ss = getSS(st);
  if (lastAssistantMessage) {
    try { recordMaterial(st.key, st.cwd, { assistantMsg: String(lastAssistantMessage) }); } catch { /* 忽略 */ }
    try { ingestLiveMessage(st.key, { role: "assistant", text: String(lastAssistantMessage) }); } catch { /* 忽略 */ }
  }
  const actions = ss.turnActions.splice(0);
  if (actions.length) {
    ss.recentActions.push(...actions);
    if (ss.recentActions.length > 40) ss.recentActions = ss.recentActions.slice(-40);
  }
  const emitSeg = (seg, items) => {
    if (!seg) return;
    queueInject(st, seg.text);
    for (const d of items) ss.runInjected.push(d.lesson.id);
  };
  const { immediate } = drainTurn(ss);
  if (immediate.length) { const seg = buildSegment(immediate, ss, "即时"); if (seg) emitSeg(seg, immediate); }
  const sig = riskSignalOf(actions);
  if (sig && Date.now() - (st.lastRiskAt ?? 0) > 60_000) {
    st.lastRiskAt = Date.now();
    queueInject(st, riskMessage(sig));
  }
  if (ss.correctionThisRun) {
    for (const id of ss.lastRunInjected.slice(0, 3)) recordFailure(id, "注入后用户仍纠正");
    if (actions.length > 0 || ss.lastRunInjected.length > 0) {
      queueInject(st, "[纠正信号] 用户纠正了你, 若这是可长期执行的准则, 请调 memorize-lesson 起草(title 一句+可执行 advice, 附 keywords 命令词); 不能照抄用户原话。");
    }
  }
  if (actions.length) {
    try {
      const res = await judgeSemantic(actions, st.scope);
      if (res.hits.length || res.weak.length) {
        const due = applySemanticOutcome(res);
        if (due.length) {
          const im = enqueueDue(ss, due);
          if (im.length) { const seg = buildSegment(im, ss, "即时"); if (seg) emitSeg(seg, im); }
        }
      }
    } catch { /* 本地判别失败不阻断 */ }
  }
  const due = collectEnd(ss);
  if (due.length) { const seg = buildSegment(due, ss, "回合末"); if (seg) emitSeg(seg, due); }
  ss.lastRunInjected = [...ss.runInjected];
  ss.runInjected = [];
  setSS(st, ss);
  try { await settleSession(st.key, st.cwd, { final: false }); } catch { /* 下次开账补 */ }
}
