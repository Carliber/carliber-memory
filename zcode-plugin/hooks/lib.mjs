/**
 * lib.mjs — ZCode 宿主层公共库(pi index.ts/dsh state.js 的移植, 适配 ZCode 的 hook 形态)
 *
 * 与 pi/DSH 的本质差异: ZCode hook 逐事件起独立进程(无内存状态), 因此
 * - detector/task 的模块级全局每进程经 restoreDetector/openLedger 灌回
 * - detector 快照 + 注入去重集 + pending 队列持久化在 STATE_DIR/zcode/<session_id>.json(原子写)
 * - 注入通道: Stop(≈turn_end)攒的软注入入 pendingQueue, 下一次 UserPromptSubmit 以 additionalContext flush
 *   (ZCode hook 无 sendMessage/steer 对应物; L4/L5 审查打断降级为 urgent 队列头, v1 简化)
 * - 台账 key 项目级 zcode:<slug>(hooks 与 mcp-server.mjs 同 key, 与 M7"任务归项目不随会话绑定"一致)
 */
import { basename, join } from "node:path";
import { mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import * as DB from "../../extension/db.ts";
import * as DET from "../../extension/detector.ts";
import * as TL from "../../extension/task.ts";
import {
  callAdvisor, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, callSettleTask, verifyHalt, maybeAutoConsolidate,
} from "../../extension/advisor.ts";

export { DB, DET, TL };

// pi index.ts / dsh state.js 同款预算
const MAX_L3 = 2;
const MAX_L2 = 3;
const MAX_END_SEGMENT = 5;

// ---------- hook 进程 IO ----------
/** stdin JSON(ZCode hook 协议; 读不到 = 空 input) */
export function readHookInput() {
  let raw = "";
  try { raw = readFileSync(0, "utf8"); } catch { /* 无 stdin */ }
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}

/** stdout 输出 JSON(hook 输出协议 strict, 多一个键整个输出作废; writeSync 防 exit 截断) */
export function emit(obj) {
  if (obj) writeSync(1, JSON.stringify(obj) + "\n");
}

/** hook 统一入口: 异常只进 stderr 不阻断宿主(onError:"allow" 的 fail-open 语义), 恒 exit 0 */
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

// ---------- 工具名/入参归一(ZCode 词表 → 内核词表; 同 dsh pushAction 认 grep/glob 的先例) ----------
export function normTool(name) {
  const t = String(name ?? "").toLowerCase();
  if (t.startsWith("mcp__carliber__")) return t.slice("mcp__carliber__".length); // 本插件 MCP 工具 → 内名(task 即台账调用)
  if (t === "task") return "agent";        // ZCode Task 是 Agent 别名(子代理), 不是台账
  if (t === "todowrite") return "todo_write"; // ZCode todo → DSH 同款视同已登记, 不催台账
  if (t === "applypatch") return "edit";   // ZCode Write/Edit 别名
  return t;
}

/** ZCode 工具入参归一: file_path → path(内核 detector/pushAction 只认 path) */
export function normArgs(args) {
  if (args && typeof args === "object" && args.path == null && args.file_path != null) {
    return { ...args, path: args.file_path };
  }
  return args ?? {};
}

// ---------- 会话状态文件 ----------
export function ledgerKey(cwd) {
  return `zcode:${basename(cwd || "global")}`;
}

const stateDir = () => join(DB.STATE_DIR, "zcode");
function statePath(sessionId) {
  const safe = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "anon";
  return join(stateDir(), `${safe}.json`);
}

export function newState(sessionId, cwd) {
  return {
    v: 1, sessionId, cwd: cwd ?? "", slug: basename(cwd || "global"), key: ledgerKey(cwd),
    injected: [],        // 已注入教训 id(持久化去重, 优于 DSH v1 的不重建)
    advisorNoted: [],    // advisor 已提示过的 key(lessonId | text 前 20)
    deferredLessons: {}, // run 内攒段: 教训 id → why
    runSegments: 0,
    turnActions: [],
    pendingQueue: [],    // {text, urgent} — 下一次 UserPromptSubmit flush
    lastUserPrompt: "", lastAssistantText: "",
    advisorEnabled: true, advisorFailStreak: 0,
    detector: null,      // DET.snapshotDetector() 产物
  };
}

export function loadState(sessionId, cwd) {
  mkdirSync(stateDir(), { recursive: true });
  let st = null;
  try { st = JSON.parse(readFileSync(statePath(sessionId), "utf8")); } catch { /* 新会话/损坏即重建 */ }
  if (!st || st.v !== 1) st = newState(sessionId, cwd);
  if (cwd && st.cwd !== cwd) { st.cwd = cwd; st.slug = basename(cwd); st.key = ledgerKey(cwd); } // 会话目录漂移
  return st;
}

export function saveState(st) {
  mkdirSync(stateDir(), { recursive: true });
  const p = statePath(st.sessionId);
  const tmp = `${p}.${process.pid}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(st)); renameSync(tmp, p); } catch { /* 状态丢失不阻断 */ }
}

// ---------- 内核绑定(每 hook 进程一次) ----------
/** openLedger 灌回台账全局; openSession=true 时开会话行+收陈账+归位(仅 SessionStart) */
export function bindLedger(cwd, { openSession = false } = {}) {
  const key = ledgerKey(cwd);
  TL.openLedger(cwd, key);
  if (openSession) {
    TL.openSession(key);
    TL.settleStaleSessions(key);
    TL.normalizeProjects();
  }
  return key;
}

export function hydrate(st) { DET.restoreDetector(st.detector ?? null); }
export function persist(st) { st.detector = DET.snapshotDetector(); }

// ---------- 装载段(dsh buildOpenSection 移植, 标头文案同源) ----------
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

// ---------- 行为采集(dsh pushAction 移植) ----------
export function pushAction(st, toolName, args) {
  const a = args ?? {};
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

/** 工具响应里抠 bash exit code(结构未知, 多路尝试; dsh extractExitCode 移植) */
export function extractExitCode(result) {
  try {
    if (typeof result?.exitCode === "number") return result.exitCode;
    if (typeof result?.value?.exitCode === "number") return result.value.exitCode;
    const m = JSON.stringify(result).match(/"exitCode"\s*:\s*(-?\d+)/);
    if (m) return Number(m[1]);
  } catch { /* 容错 */ }
  return undefined;
}

// ---------- 注入原语(ZCode 版: 无 agent.inject/steer, 全部落 pendingQueue) ----------
export function queueInject(st, text, meta = {}) {
  st.pendingQueue.push({ text, urgent: !!meta.urgent, summary: String(meta.summary ?? "").slice(0, 120) });
}

/** 下一次 UserPromptSubmit flush: urgent(审查打断)在前 */
export function flushQueue(st) {
  if (!st.pendingQueue.length) return "";
  const urgent = st.pendingQueue.filter((q) => q.urgent);
  const rest = st.pendingQueue.filter((q) => !q.urgent);
  st.pendingQueue = [];
  return [...urgent, ...rest].map((q) => q.text).join("\n\n").slice(0, 6000);
}

/** pi emitLessons/dsh emitLessons 移植: 规则段软注入, 每 run ≤2 段; 返回未注入项(留回合末) */
export function emitLessons(st, due, seg) {
  const hi = due.filter((d) => d.l.severity !== "low");
  const lo = due.filter((d) => d.l.severity === "low");
  const picked = seg === "即时" ? [...hi.slice(0, MAX_L3), ...lo.slice(0, MAX_L2)] : due.slice(0, MAX_END_SEGMENT);
  if (picked.length) {
    const parts = picked.map((d) => `[教训 ${d.l.id}] ${d.l.title}\n${d.l.advice ?? ""}`);
    const header = picked.some((d) => d.l.severity !== "low")
      ? `[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):`
      : `[教训提示 — 记忆注入, 非用户输入] 以下教训与当前任务相关, 请遵守:`;
    queueInject(st, `${header}\n\n${parts.join("\n\n")}`, { summary: `教训注入(${seg}) ${picked.map((d) => d.l.id).join(",")}` });
    st.runSegments++;
    for (const d of picked) {
      st.injected.push(d.l.id);
      DB.bumpLessonCounter(d.l.id, "hit");
      DB.logReminder({ session: st.key, project: st.slug, level: d.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: d.l.id, trigger: `seg=${seg} ${d.why}` });
    }
  }
  return due.filter((d) => !picked.includes(d));
}

/** pi injectAdvisorNotes 移植: L4/L5 urgent 队列头(无 steer 通道的降级), L2/L3 常规队尾 */
function injectAdvisorNotes(st, notes) {
  const halt = notes.filter((n) => n.kind === "halt").slice(0, 2);
  const correct = notes.filter((n) => n.kind === "correct").slice(0, 2);
  const drift = notes.filter((n) => n.kind === "drift").slice(0, MAX_L3);
  const hits2 = notes.filter((n) => n.kind === "lesson-hit").slice(0, MAX_L2);
  const urgent = [...halt, ...correct];
  if (urgent.length) {
    const parts = urgent.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[审查] ${n.text}`));
    const head = halt.length
      ? `[审查打断 — advisor 注入, 非用户输入] ⚠⚠ 止步: 检测到不可逆/复利性错误正在发生, 立即停止当前动作, 先向用户报告再继续:`
      : `[审查打断 — advisor 注入, 非用户输入] ⚠ 审查发现错误正在发生, 建议立即改向:`;
    queueInject(st, `${head}\n\n${parts.join("\n\n")}`, { urgent: true, summary: `审查打断 ${urgent.map((n) => n.kind).join(",")}` });
    for (const n of urgent) DB.logReminder({ session: st.key, project: st.slug, level: n.kind === "halt" ? "L5" : "L4", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
  }
  const picked = [...drift, ...hits2];
  if (!picked.length) return;
  const parts = picked.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[漂移] ${n.text}`));
  const header = drift.length
    ? `[苗头警示 — advisor 注入, 非用户输入] ⚠ 审查发现以下行为模式偏移:`
    : `[教训提示 — advisor 注入, 非用户输入] 审查发现以下教训与当前行为相关:`;
  queueInject(st, `${header}\n\n${parts.join("\n\n")}`, { summary: `advisor 提示 ${picked.map((n) => n.lessonId ?? n.kind).join(",")}` });
  for (const n of picked) DB.logReminder({ session: st.key, project: st.slug, level: n.kind === "drift" ? "L3" : "L2", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
}

// ---------- advisor 拨号(dsh dispatchAdvisor 移植; hook 逐轮一调, 无 in-flight 合流) ----------
export async function dispatchAdvisor(st, actions, hits) {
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
        if (st.advisorNoted.includes(key)) return false;
        st.advisorNoted.push(key);
        return true;
      });
    if (notes.length) injectAdvisorNotes(st, notes);
    // 起草通知降级为流水(pi/DSH 同款)
    if (applied.draftIds.length || applied.skipped.length) {
      DB.logReminder({ session: st.key, project: st.slug, level: "L0", source: "advisor", kind: "draft", text: `起草 ${applied.draftIds.length} 条, 跳过重复 ${applied.skipped.length} 条` });
    }
  } catch {
    st.advisorFailStreak++;
    if (st.advisorFailStreak >= 3) st.advisorEnabled = false;
  }
}

// ---------- turn 末(pi turn_end ×2 + agent_end / dsh onTurnEnd 合并移植) ----------
export async function onTurnEnd(st) {
  const hitsCopy = [...DET.turnHits];
  const lessons = DB.listActiveLessons(st.slug);
  const fresh = [...DET.turnHits]
    .filter((id) => !st.injected.includes(id) && !(id in st.deferredLessons))
    .map((id) => ({ l: lessons.find((x) => x.id === id), why: DET.hitTriggers.get(id) ?? "" }))
    .filter((d) => !!d.l);
  DET.turnHits.clear();
  DET.hitTriggers.clear();
  if (fresh.length) {
    if (st.runSegments > 0) { for (const d of fresh) st.deferredLessons[d.l.id] = d.why; }
    else for (const d of emitLessons(st, fresh, "即时")) st.deferredLessons[d.l.id] = d.why;
  }
  // run 末合并段
  st.runSegments = 0;
  if (Object.keys(st.deferredLessons).length) {
    const due = Object.entries(st.deferredLessons)
      .map(([id, why]) => ({ l: lessons.find((x) => x.id === id), why }))
      .filter((d) => !!d.l && !st.injected.includes(d.l.id));
    st.deferredLessons = {};
    try { emitLessons(st, due, "回合末"); } catch { /* 下次命中重新进入 */ }
  }
  // 写管线: 有实质行为才拨号(纯问答轮跳过)
  const actions = st.turnActions.splice(0);
  const qualifies = actions.some((s) => /^(bash|edit|write|task|retain)/.test(s));
  if (qualifies && st.advisorEnabled) {
    await dispatchAdvisor(st, actions, hitsCopy).catch(() => { /* 内部已计数 */ });
  }
}

// ---------- 任务归档沉淀拨号(dsh settleTaskFacts 移植; mcp-server 归档回调用) ----------
export function settleTaskFacts(st, t) {
  void (async () => {
    try {
      let steps = [];
      try { steps = JSON.parse(t.steps ?? "[]").map((s) => s.text); } catch { /* 空步骤 */ }
      const r = await callSettleTask({
        taskTitle: t.title, taskGoal: t.goal, taskSteps: steps, scope: st.slug,
        activeFacts: DB.factsForLoad(st.slug).map((f) => ({ id: f.id, content: f.content })),
      });
      for (const c of r.facts.slice(0, 5)) DB.settleFact(c.content, c.tags ?? null, st.slug, c.action, c.supersedes);
      if (r.outcome) DB.updateDiaryOutcome(`T${t.id}`, r.outcome);
      await maybeAutoConsolidate(st.slug); // M11: 归档沉淀后顺手检查梳理闸门
    } catch { /* 沉淀失败不阻断归档 */ }
  })();
}
