/**
 * dsh-plugin/index.js — DSH 宿主层入口(v7; 设计 docs/DESIGN-v7.md §4.10)
 * 事件映射: agent/created | tools/pre-execute | tools/result | session/event(user/message, assistant/message, turn/start, turn/end, compaction/*) | agent/disposed
 * 本文件只接线: 判定/门禁/配额/编译/交接全在 extension/core。
 */
import { resolveScope } from "../extension/core/scope.ts";
import { logAction } from "../extension/core/actions.ts";
import {
  observeUserMessage, observeToolStart, observeToolEnd, drainTurn, collectEnd, enqueueDue,
  hardGateCheck, riskSignalOf, riskMessage,
} from "../extension/core/observe.ts";
import { buildSegment, hardGateReason } from "../extension/core/compile.ts";
import { buildOpenSection, applyShown } from "../extension/core/snapshot.ts";
import { judgeSemantic } from "../extension/core/judge.ts";
import { buildPrefetch } from "../extension/core/prefetch.ts";
import { ingestLiveMessage } from "../extension/core/messages.ts";
import { insertLesson, recordFailure, recordHit, applySemanticOutcome, lessonSweep, lessonSweepDue } from "../extension/core/lessons.ts";
import { ledgerText } from "../extension/core/tasks.ts";
import { listContextNotes, renderContextSection } from "../extension/core/context.ts";
import {
  sessions, getSt, initMessageFactory, initSession, disposeSession, injectNext,
  getSS, setSS, recordMaterial, settleSession,
} from "./state.js";
import { registerTools } from "./tools.js";
import { registerCommands } from "./commands.js";

export const name = "carliber-memory";
export const inject = ["tools", "systemPrompt", "commands", "tokenMeter", "compaction"];

const HANDOFF_IDLE_MS = 10 * 60 * 1000;

export async function apply(ctx) {
  await initMessageFactory();

  ctx.on("agent/created", ({ agent }) => {
    try { initSession(agent); } catch { /* 开账失败不阻断 */ }
    const st = getSt(agent);
    if (!st) return;
    const dispose = agent.ctx.effect(() => {
      agent.ctx.systemPrompt.section({
        name: "carliber-memory", order: 8500, interpolate: false,
        text: () => {
          try {
            const res = buildOpenSection({ scope: st.scope, sessionKey: st.key, cwd: st.cwd });
            const ss = getSS(st);
            applyShown(ss, res);
            setSS(st, ss);
            return res.text;
          } catch (err) { try { logAction(st.scope, "load_fail", `装载段编译失败: ${String(err).slice(0, 80)}`); } catch { /* 库层故障 */ } return ""; }
        },
      });
      agent.ctx.systemPrompt.section({
        name: "task-ledger", order: 8501, interpolate: false,
        text: () => { try { return ledgerText(st.key, st.cwd) ?? ""; } catch { return ""; } },
      });
      agent.ctx.systemPrompt.section({
        name: "carliber-context", order: 8502, interpolate: false,
        text: () => {
          try {
            const p = ctx.tokenMeter?.contextPressure?.(st.agent?.session) ?? {};
            return renderContextSection({
              notes: listContextNotes(st.key),
              tokens: p.pressureTokens ?? null,
              contextWindow: p.contextWindow ?? null,
            });
          } catch { return ""; }
        },
      });
      agent.ctx.systemPrompt.section({
        name: "carliber-prefetch", order: 8503, interpolate: false,
        text: () => { try { return st.prefetch ?? ""; } catch { return ""; } },
      });
      return () => {};
    });
    ctx.effect(() => dispose);
  });

  ctx.on("agent/disposed", ({ agent }) => {
    try { disposeSession(agent); } catch { /* 结账失败不阻断 */ }
  });

  ctx.on("tools/pre-execute", async (exec, next) => {
    const decision = await next();
    try {
      const agent = exec?.agent;
      if (!agent?.session) return decision;
      const st = getSt(agent);
      if (!st) return decision;
      const tool = String(exec.name ?? "");
      const args = exec.arguments ?? {};
      const ss = getSS(st);
      const gated = hardGateCheck(ss, tool, args);
      if (gated) {
        recordHit(gated.id, `hard-gate ${tool}`);
        logAction(st.scope, "gate_block", `硬闸拦了 1 次「${gated.title}」`);
        setSS(st, ss);
        return { kind: "deny", reason: hardGateReason(gated) };
      }
      const r = observeToolStart(ss, tool, args);
      if (r.artifact) { try { recordMaterial(st.key, st.cwd, { artifact: r.artifact }); } catch { /* 忽略 */ } }
      setSS(st, ss);
    } catch { /* 插件异常不阻断工具 */ }
    return decision;
  });

  ctx.on("tools/result", (exec, result) => {
    try {
      const agent = exec?.agent;
      if (!agent?.session || exec.name !== "bash") return;
      const st = getSt(agent);
      if (!st) return;
      const ss = getSS(st);
      const code = extractExitCode(result);
      observeToolEnd(ss, "bash", typeof code === "number" ? code : undefined);
      setSS(st, ss);
    } catch { /* 统计失败不阻断 */ }
  });

  ctx.on("session/event", (session, event) => {
    try {
      const id = session?.id != null ? String(session.id) : "";
      const st = sessions.get(id);
      if (!st) return;
      const data = event?.data ?? {};
      switch (event?.type) {
        case "user/message": {
          const m = data.message ?? data;
          if (m?.source?.kind === "user") {
            const text = (m.content ?? []).filter?.((b) => b?.type === "text").map((b) => b.text).join("\n") ?? "";
            const ss = getSS(st);
            observeUserMessage(ss, String(text));
            setSS(st, ss);
            try { recordMaterial(st.key, st.cwd, { userMsg: String(text) }); } catch { /* 忽略 */ }
            try { st.prefetch = buildPrefetch(String(text), { scope: st.scope }) ?? ""; } catch (err) { st.prefetch = ""; try { logAction(st.scope, "load_fail", `预取失败: ${String(err).slice(0, 80)}`); } catch { /* 库层故障 */ } }
            try { ingestLiveMessage(st.key, { role: "user", text: String(text) }); } catch { /* 忽略 */ }
          }
          break;
        }
        case "assistant/message": {
          const m = data.message ?? data;
          const text = Array.isArray(m?.content) ? m.content.filter?.((b) => b?.type === "text").map((b) => b.text).join(" ") : "";
          const model = typeof m?.model === "string" && m.model ? m.model : undefined;
          if (model) st.currentModel = model;
          if (text) {
            try { recordMaterial(st.key, st.cwd, { assistantMsg: String(text) }); } catch { /* 忽略 */ }
            try { ingestLiveMessage(st.key, { role: "assistant", text: String(text), model, provider: typeof m?.provider === "string" ? m.provider : undefined }); } catch { /* 忽略 */ }
          }
          break;
        }
        case "turn/start": {
          const ss = getSS(st); ss.runSegments = 0; setSS(st, ss);
          break;
        }
        case "turn/end":
          void onTurnEnd(st, ctx).catch(() => { /* 内部容错 */ });
          break;
        case "compaction/start": {
          const ss = getSS(st); ss.compacting = true; setSS(st, ss);
          break;
        }
        case "compaction/end": {
          const ss = getSS(st); ss.injectedCount = {}; ss.compacting = false; ss.runSegments = 0; setSS(st, ss);
          break;
        }
      }
    } catch { /* 会话事件处理失败不阻断主流程 */ }
  });

  registerTools(ctx);
  registerCommands(ctx);
}

function extractExitCode(result) {
  try {
    if (typeof result?.value?.exitCode === "number") return result.value.exitCode;
    if (typeof result?.exitCode === "number") return result.exitCode;
    const m = JSON.stringify(result ?? {}).match(/"exitCode"\s*:\s*(-?\d+)/);
    if (m) return Number(m[1]);
  } catch { /* 容错 */ }
  return undefined;
}

function emit(st, ss, seg, items, tag) {
  injectNext(st, seg.text, `教训注入(${tag})`);
  for (const d of items) ss.runInjected.push(d.lesson.id);
}

async function onTurnEnd(st, ctx) {
  const ss = getSS(st);
  const actions = ss.turnActions.splice(0);
  if (actions.length) {
    ss.recentActions.push(...actions);
    if (ss.recentActions.length > 40) ss.recentActions = ss.recentActions.slice(-40);
  }
  const { immediate } = drainTurn(ss);
  if (immediate.length) {
    const seg = buildSegment(immediate, ss, "即时");
    if (seg) emit(st, ss, seg, immediate, "即时");
  }
  const sig = riskSignalOf(actions);
  if (sig && Date.now() - (st.lastRiskAt ?? 0) > 60_000) {
    st.lastRiskAt = Date.now();
    injectNext(st, riskMessage(sig), "风险信号");
  }
  if (ss.correctionThisRun) {
    for (const id of ss.lastRunInjected.slice(0, 3)) recordFailure(id, "注入后用户仍纠正");
    if (actions.length > 0 || ss.lastRunInjected.length > 0) {
      injectNext(st, "[纠正信号] 用户纠正了你, 若这是可长期执行的准则, 请调 memorize-lesson 起草(title 一句+可执行 advice, 附 keywords 命令词); 不能照抄用户原话。", "纠正信号");
    }
  }
  if (actions.length) {
    try {
      const res = await judgeSemantic(actions, st.scope);
      if (res.hits.length || res.weak.length) {
        const due = applySemanticOutcome(res);
        if (due.length) {
          const im = enqueueDue(ss, due);
          if (im.length) {
            const seg = buildSegment(im, ss, "即时");
            if (seg) emit(st, ss, seg, im, "即时");
          }
        }
      }
    } catch { /* 本地判别失败不阻断 */ }
  }
  const due = collectEnd(ss);
  if (due.length) {
    const seg = buildSegment(due, ss, "回合末");
    if (seg) emit(st, ss, seg, due, "回合末");
  }
  ss.lastRunInjected = [...ss.runInjected];
  ss.runInjected = [];
  setSS(st, ss);
  if (Date.now() - (st.lastHandoffAt ?? 0) > HANDOFF_IDLE_MS) {
    st.lastHandoffAt = Date.now();
    void settleSession(st.key, st.cwd, { final: false }).catch(() => { /* 下次 */ });
  }
  await maybeCompact(st, ctx);
}

/** 轮间压缩: 模型已调 context_compact → turn 结束后以 maintenance 方式调 compaction.compactNow */
async function maybeCompact(st, ctx) {
  if (!st.pendingCompact) return;
  const svc = ctx.compaction;
  if (!svc?.compactNow || !st.agent) { st.pendingCompact = false; return; }
  try {
    const task = (signal) => svc.compactNow(st.agent, signal);
    const r = typeof st.agent.runMaintenance === "function"
      ? await st.agent.runMaintenance(task)
      : await task(undefined);
    st.pendingCompact = false; // 成功才清; busy 异常时保留, 下个 turn/end 重试
    logAction(st.scope, "context_compact", r === null ? "无可压缩历史" : `已压缩 ~${r.shadowedTokenCount} tokens`);
  } catch (e) {
    if (String(e?.message ?? e).includes("busy") || String(e?.message ?? e).includes("active")) return; // agent 还在忙: 下轮再试, 不提示
    st.pendingCompact = false;
    injectNext(st, `carliber-context: 轮间压缩失败 (${e?.message ?? e})`, "压缩失败");
  }
}

// 兼容导出
export { resolveScope };
