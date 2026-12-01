/**
 * state.js — DSH 插件的会话状态层(pi index.ts 的移植)
 *
 * 差异于 pi 版:
 * - DSH 一个 Host 进程多会话: 每 sessionId 一份状态(sessions Map);
 *   extension 模块(detector/task)的模块级全局由 bind() 在会话切换时重绑
 *   (resetDetector + openLedger), 并发会话交替事件时状态正确、仅重绑开销
 * - injected 去重集合不跨 Host 重启重建(pi 从会话分支重建; DSH v1 重启后允许教训重注入一次)
 * - 注入消息: user 角色 + source.kind='carliber-memory' + form('notice'|'snapshot'), 非 steer 即 inject(下一步)
 * - UI notify 无对应物: 通知降级为 reminder_log / call_log 流水(/memory log|stats 可查)
 */
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import * as DET from "../extension/detector.ts";
import {
  callAdvisor, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, callSettleTask, verifyHalt, maybeAutoConsolidate,
} from "../extension/advisor.ts";

// pi index.ts 同款预算
const MAX_L3 = 2;
const MAX_L2 = 3;
const MAX_END_SEGMENT = 5;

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
    turnActions: [], pendingActions: [], pendingHits: [], pendingNotes: [],
    deferredLessons: new Map(), runSegments: 0,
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
  // pi initTaskLedger 对应: 开会话行 + 结算异常结束会话 + 归位
  TL.openSession(st.key);
  const settled = TL.settleStaleSessions(st.key);
  const normalized = TL.normalizeProjects();
  // 恢复本会话接手过的进行中任务(openLedger 已做)
  return { settled: settled.length, normalized };
}

export function disposeSession(agent) {
  const id = agent.session?.id;
  const st = sessions.get(id);
  if (!st) return;
  // 会话结账(pi spawn settle.mjs; DSH 会话日志是 zstd, v1 用最后一条 assistant 文本就地结账)
  try {
    const summary = (st.lastAssistantText || "").replace(/\s+/g, " ").trim().slice(0, 120) || "(未结账)";
    TL.getTasksDb().prepare("UPDATE sessions SET summary = ?, ended_at = ? WHERE session_key = ? AND ended_at IS NULL")
      .run(summary, new Date().toISOString(), st.key);
  } catch { /* 结账失败不阻断卸载 */ }
  if (st.agent === agent) sessions.delete(id);
}

// ---------- 装载段(系统提示, agent-scoped section 用) ----------
export function buildOpenSection(st) {
  const parts = [];
  // M11 预算装载: updated_at 降序截断, 溢出尾行提示走 recall
  const { list: facts, hidden } = DB.factsForLoadBudgeted(st.slug);
  if (facts.length) {
    parts.push("[项目记忆 facts]");
    for (const f of facts) parts.push(`- ${f.content}${f.tags ? ` (${f.tags})` : ""}${f.scope === "global" ? " [全局]" : ""}`);
    if (hidden > 0) parts.push(`- …另有 ${hidden} 条更早记忆未装载, 需要时用 recall 查询`);
  }
  const diary = DB.diarySince(st.slug, 3);
  if (diary.length) {
    parts.push("[近 3 天任务流水 diary]");
    for (const d of diary) parts.push(`- ${d.ts.slice(5, 16)} ${d.title}${d.outcome ? ` — ${d.outcome}` : ""}`);
  }
  // M11 休眠: 高命中零失败 30 天无犯错的教训退出索引(规则命中/硬闸/advisor 不受影响)
  const lessons = DB.listActiveLessons(st.slug)
    .filter((l) => (l.severity === "high" || l.severity === "critical" || l.scope !== "global") && !DB.isLessonDormant(l));
  if (lessons.length) {
    parts.push("[教训索引(高危+本项目) — 完整教训在错误发生时自动注入, 勿凭索引自行猜测内容]");
    for (const l of lessons) {
      const mark = l.severity === "critical" ? "‼" : l.severity === "high" ? "⚠" : "·";
      parts.push(`- ${mark} ${l.id} | ${l.title}`);
    }
  }
  if (!parts.length) return "";
  return `<carliber-memory 项目记忆 — 非用户输入, 后台装载>\n${parts.join("\n")}`;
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

/** pi emitLessons 移植: 规则段软注入, 每 run ≤2 段; 返回未注入项(留回合末) */
export function emitLessons(st, due, seg) {
  const hi = due.filter((d) => d.l.severity !== "low");
  const lo = due.filter((d) => d.l.severity === "low");
  const picked = seg === "即时" ? [...hi.slice(0, MAX_L3), ...lo.slice(0, MAX_L2)] : due.slice(0, MAX_END_SEGMENT);
  if (picked.length) {
    const parts = picked.map((d) => `[教训 ${d.l.id}] ${d.l.title}\n${d.l.advice ?? ""}`);
    const header = picked.some((d) => d.l.severity !== "low")
      ? `[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):`
      : `[教训提示 — 记忆注入, 非用户输入] 以下教训与当前任务相关, 请遵守:`;
    injectNext(st, `${header}\n\n${parts.join("\n\n")}`, `教训注入(${seg}) ${picked.map((d) => d.l.id).join(",")}`);
    st.runSegments++;
    picked.forEach((d) => {
      st.injected.add(d.l.id);
      DB.bumpLessonCounter(d.l.id, "hit");
      DB.logReminder({ session: st.key, project: st.slug, level: d.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: d.l.id, trigger: `seg=${seg} ${d.why}` });
    });
  }
  return due.filter((d) => !picked.includes(d));
}

/** pi injectAdvisorNotes 移植: L4/L5 steer / L2/L3 inject; 压缩窗口挂起 */
export function injectAdvisorNotes(st, notes) {
  const halt = notes.filter((n) => n.kind === "halt").slice(0, 2);
  const correct = notes.filter((n) => n.kind === "correct").slice(0, 2);
  const drift = notes.filter((n) => n.kind === "drift").slice(0, MAX_L3);
  const hits2 = notes.filter((n) => n.kind === "lesson-hit").slice(0, MAX_L2);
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
    // 起草通知降级为流水(draftIds/skipped 不再弹 UI, /memory lessons --pending 查看)
    if (applied.draftIds.length || applied.skipped.length) {
      DB.logReminder({ session: st.key, project: st.slug, level: "L0", source: "advisor", kind: "draft", text: `起草 ${applied.draftIds.length} 条, 跳过重复 ${applied.skipped.length} 条` });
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

// ---------- turn 末(pi turn_end ×2 + agent_end 合并到 DSH turn/end) ----------
export function onTurnEnd(st) {
  bindSt(st);
  // advisor 输入先取副本(软注入随后消费 turnHits)
  const hitsCopy = [...DET.turnHits];
  // 软注入: 本轮新命中
  const lessons = DB.listActiveLessons(st.slug);
  const fresh = [...DET.turnHits]
    .filter((id) => !st.injected.has(id) && !st.deferredLessons.has(id))
    .map((id) => ({ l: lessons.find((x) => x.id === id), why: DET.hitTriggers.get(id) ?? "" }))
    .filter((d) => !!d.l);
  DET.turnHits.clear();
  DET.hitTriggers.clear();
  if (fresh.length) {
    if (st.runSegments > 0) { for (const d of fresh) st.deferredLessons.set(d.l.id, d.why); }
    else for (const d of emitLessons(st, fresh, "即时")) st.deferredLessons.set(d.l.id, d.why);
  }
  // run 末合并段
  st.runSegments = 0;
  if (st.deferredLessons.size) {
    const due = [...st.deferredLessons]
      .map(([id, why]) => ({ l: lessons.find((x) => x.id === id), why }))
      .filter((d) => !!d.l && !st.injected.has(d.l.id));
    st.deferredLessons.clear();
    try { emitLessons(st, due, "回合末"); } catch { /* 下次命中重新进入 */ }
  }
  // 写管线: 有实质行为才拨号(纯问答轮跳过)
  const actions = st.turnActions.splice(0);
  const qualifies = actions.some((s) => /^(bash|edit|write|task|retain)/.test(s));
  if (qualifies && st.advisorEnabled) {
    if (st.advisorInFlight) { st.pendingActions.push(...actions); st.pendingHits.push(...hitsCopy); }
    else dispatchAdvisor(st, actions, hitsCopy).catch(() => { /* 内部计数 */ });
  }
}

// ---------- 压缩(pi session_before_compact/compact) ----------
export function onCompactionStart(st) { st.compacting = true; }
export function onCompactionEnd(st) {
  st.injected.clear();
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
      await maybeAutoConsolidate(st.slug); // M11: 归档沉淀后顺手检查梳理闸门
    } catch { /* 沉淀失败不阻断归档 */ }
  })();
}
