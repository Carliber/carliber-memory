/**
 * carliber-memory — Agent 认知存储(教训/事实/日记/任务台账), 设计见项目 DESIGN.md
 *
 * 结构: db.ts(三库封装) / advisor.ts(审查·沉淀·梳理拨号) / detector.ts(规则段匹配+状态机)
 *       / task.ts(任务台账) / commands.ts(/memory /lesson 命令族) / index.ts(事件编排+工具注册)
 *
 * 读管线: 装载段(开场 system section: facts+diary+教训索引) + 规则段(detector 匹配→
 *   critical 硬闸 L6 / 其余软注入 L2/L3) + 语义段(advisor 每轮拨号→L2/L3/L4/L5)
 * 写管线: retain/diary/memorize-lesson 工具 + 任务归档沉淀拨号 + /memory consolidate 周期梳理
 */
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  factsForLoad, factsForLoadBudgeted,
  searchFacts, retainFact, archiveFact, settleFact,
  resolveConflict, diaryRecent, updateDiaryOutcome, stats, writeDiary, writeDiaryEntry, updateDiary, mergeDiary, localTimeOf,
  getLesson,
  insertLessonDraft, buildDetectorJson, logReminder,
} from "./db.ts";
import {
  type SessionState, type DueItem, newSessionState, buildOpenSection as buildOpenSectionShared, drainTurn, buildSegment, agentEndSegment, hardGateCheck, qualifiesForAdvisor, MAX_L2, MAX_L3,
} from "./inject.ts";
import { callAdvisor, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, callSettleTask, verifyHalt, maybeAutoConsolidate, type AdvisorNote } from "./advisor.ts";
import { resetDetector, setLastPrompt, noteToolStart, turnHits, hitTriggers } from "./detector.ts";
import { registerMemoryCommands } from "./commands.ts";
import * as TL from "./task.ts";

const CUSTOM_TYPE = "carliber-memory";
// 教训注入节流/配额/常驻 FIFO 全部在 inject.ts/store.ts(三宿主共享), 本文件零判别逻辑

interface Ctx {
  cwd: string;
  hasUI: boolean;
  ui: {
    notify: (msg: string, level?: string) => void;
    setWidget: (name: string, lines: string[] | undefined) => void;
  };
  sessionManager: {
    getSessionFile: () => string | null;
    getBranch: () => { type: string; customType?: string; details?: unknown }[];
  };
}

// ---------- 会话状态 ----------
let sessionSlug = "";
const injState: SessionState = newSessionState();   // 注入配额/延迟段/run 段数(共享层状态)

// ---------- M3 写管线状态 ----------
let turnActions: string[] = [];      // 本轮行为序列(脱敏元数据)
let advisorEnabled = true;           // 连续 3 次失败停用(本会话)
let advisorFailStreak = 0;
let advisorInFlight = false;          // 单飞+攒轮重拨
const advisorNoted = new Set<string>(); // 会话内已注入 note 去重(lessonId 或 text 锞)
let pendingAdvisorNotes: AdvisorNote[] = []; // 压缩窗口挂起队列(M1 让步策略)
const injected = new Set<string>();          // 本会话已注入教训 id(advisor note 去重用; 配额在 injState)
let pendingActions: string[] = [];          // 拨号在途时攒轮(回来后重拨, 消审查真空)
let pendingHits: string[] = [];             // 同上: 各轮 detector 命中一并攒(重拨时不丢)

let piRef: ExtensionAPI | null = null;
let uiNotify: ((msg: string, level?: string) => void) | null = null;
const hasUI = () => !!uiNotify;
const notifyUI = (msg: string) => { if (uiNotify) uiNotify(msg, "info"); };
let compacting = false;
const isCompacting = () => compacting;

/** advisor 拨号全流程: 拨号→halt 复核→落库(counters/drafts)→notes 仲裁注入(nextTurn) */
async function dispatchAdvisor(actions: string[], hits: string[]): Promise<void> {
  advisorInFlight = true;
  try {
    const taskCtx = TL.sessionTaskContext();
    const result = await callAdvisor({ projectSlug: sessionSlug, turnActions: actions, detectorHits: hits, sessionTaskLines: taskCtx.lines, queuedCount: taskCtx.queued });
    advisorFailStreak = 0;
    const applied = applyAdvisorResult(result, sessionSlug);
    const checked: AdvisorNote[] = [];
    for (const n of sanitizeNotes(result.notes)) {
      if (n.kind === "halt" && !(await verifyHalt(n.text, actions))) continue; // 复核否定→丢弃
      checked.push(n);
    }
    // 规则段已提醒过的教训(本轮 detector 命中 / 本会话已注入)不再由 advisor 重复 lesson-hit(两路去重集合原互不相通)
    const notes = dropDuplicateHits(checked, new Set([...hits, ...injected]))
      .filter((n) => {
        const key = n.lessonId ?? n.text.slice(0, 20);
        if (advisorNoted.has(key)) return false;
        advisorNoted.add(key);
        return true;
      });
    if (notes.length) injectAdvisorNotes(notes);
    if (applied.draftIds.length && hasUI())
      notifyUI(`advisor 起草 ${applied.draftIds.length} 条教训(待审批): ${applied.draftIds.join(", ")} — /memory lessons --pending 查看`);
    if (applied.rejected.length && hasUI())
      notifyUI(`advisor ${applied.rejected.length} 条起草被门禁拒(未落库): ${applied.rejected.map((s) => `${s.title}←${s.reason}`).join("; ")}`);
  } catch {
    advisorFailStreak++;
    if (advisorFailStreak >= 3) {
      advisorEnabled = false;
      notifyUI("advisor 连续 3 次失败, 本会话停用教训拨号");
    }
  } finally {
    advisorInFlight = false;
    // 攒轮重拨: 在途期间又积累了新行为序列 → 合并再拨一次(仍单飞)
    if (pendingActions.length && advisorEnabled && !isCompacting()) {
      const merged = pendingActions;
      pendingActions = [];
      const mergedHits = pendingHits;
      pendingHits = [];
      dispatchAdvisor(merged, mergedHits).catch(() => { /* 失败计数在内部处理 */ });
    }
    // 挂起队列重放(压缩完成后到达此处的场景)
    if (pendingAdvisorNotes.length && !isCompacting()) {
      const queued = pendingAdvisorNotes;
      pendingAdvisorNotes = [];
      injectAdvisorNotes(queued);
    }
  }
}

/** notes 注入分流(§2.5): lesson-hit→L2 nextTurn / drift→L3 nextTurn / correct→L4 steer / halt→L5 steer+triggerTurn
 *  L4/L5 用 sendUserMessage steer(M1 探针验证的机制); 预算 L2≤3/L3≤2/L4+L5≤2 */
function injectAdvisorNotes(notes: AdvisorNote[]): void {
  const halt = notes.filter((n) => n.kind === "halt").slice(0, 2);
  const correct = notes.filter((n) => n.kind === "correct").slice(0, 2);
  const drift = notes.filter((n) => n.kind === "drift").slice(0, MAX_L3);
  const hits2 = notes.filter((n) => n.kind === "lesson-hit").slice(0, MAX_L2);
  // L4/L5: steer 插话(空闲时 halt 触发新回合; 流式中排队到本轮工具完)
  const urgent = [...halt, ...correct];
  if (urgent.length) {
    const parts = urgent.map((n) => (n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[审查] ${n.text}`));
    const head = halt.length
      ? `[审查打断 — advisor 注入, 非用户输入] ⚠⚠ 止步: 检测到不可逆/复利性错误正在发生, 立即停止当前动作, 先向用户报告再继续:`
      : `[审查打断 — advisor 注入, 非用户输入] ⚠ 审查发现错误正在发生, 建议立即改向:`;
    try {
      piRef?.sendUserMessage(`${head}\n\n${parts.join("\n\n")}`, { deliverAs: "steer", triggerTurn: halt.length > 0 });
      for (const n of urgent) logReminder({ session: TL.sessionKey, project: sessionSlug, level: n.kind === "halt" ? "L5" : "L4", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
    } catch {
      // 压缩窗口注入被拒(M1 实证): 挂起, 压缩完成事件后重放
      pendingAdvisorNotes.push(...urgent);
    }
  }
  // L2/L3: nextTurn
  const picked = [...drift, ...hits2];
  if (!picked.length) return;
  const parts = picked.map((n) => n.lessonId ? `[教训 ${n.lessonId}] ${n.text}` : `[漂移] ${n.text}`);
  const header = drift.length
    ? `[苗头警示 — advisor 注入, 非用户输入] ⚠ 审查发现以下行为模式偏移:`
    : `[教训提示 — advisor 注入, 非用户输入] 审查发现以下教训与当前行为相关:`;
  try {
    piRef?.sendMessage({ customType: CUSTOM_TYPE, content: `${header}\n\n${parts.join("\n\n")}`, display: true, details: { advisorNotes: picked.map((n) => n.lessonId ?? n.text) } });
    for (const n of picked) logReminder({ session: TL.sessionKey, project: sessionSlug, level: n.kind === "drift" ? "L3" : "L2", source: "advisor", kind: n.kind, lessonId: n.lessonId ?? null, text: n.text });
  } catch {
    // 压缩窗口注入被拒(M1 实证): 挂起, 压缩完成事件后重放
    pendingAdvisorNotes.push(...picked);
  }
}

// ---------- 装载段(开场 system section): 调共享层 inject.buildOpenSection(facts+diary+教训四通道) ----------

interface SectionEvent { systemPromptOptions: { sections: Record<string, string> } }

function buildOpenSection(): string | null {
  return buildOpenSectionShared(sessionSlug, injState, {
    facts: () => factsForLoadBudgeted(sessionSlug),
    diary: () => diaryRecent(3, TL.projectId),
    fmtTime: localTimeOf,
    projectName: TL.projectId == null ? (id: number) => TL.projectName(id) : null,
  });
}

// ---------- 扩展主体 ----------

export default function (pi: ExtensionAPI) {
  piRef = pi;

  pi.on("session_start", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    uiNotify = c.hasUI ? (msg: string, level?: string) => c.ui.notify(msg, level ?? "info") : null;
    sessionSlug = basename(c.cwd); // 仅作 facts/lessons 的 scope(本轮不切); 任务/日记不再依赖它
    injected.clear();
    resetDetector();
    advisorNoted.clear();
    pendingAdvisorNotes = [];
    pendingActions = [];
    pendingHits = [];
    Object.assign(injState, newSessionState());
    advisorEnabled = true;
    advisorFailStreak = 0;
    advisorInFlight = false;
    compacting = false;
    // 去重集合从 branch 重建(custom 消息 details.lessonIds)
    try {
      for (const e of c.sessionManager.getBranch()) {
        if (e.type === "custom_message" && e.customType === CUSTOM_TYPE) {
          const ids = (e.details as { lessonIds?: string[] } | undefined)?.lessonIds;
          if (Array.isArray(ids)) ids.forEach((id) => { injected.add(id); injState.injectedCount[id] = (injState.injectedCount[id] ?? 0) + 1; });
        }
      }
    } catch {
      injected.clear(); // 重建失败 = 宁重注不漏注
      injState.injectedCount = {};
    }
    // task 台账开账(M5 并入)
    const ledgerInfo = TL.initTaskLedger(c.cwd, () => c.sessionManager.getSessionFile());
    if (ledgerInfo && ledgerInfo.settled > 0) {
      notifyUI(`carliber-memory: 补记 ${ledgerInfo.settled} 个异常结束会话`);
    }
    if (ledgerInfo && ledgerInfo.normalized > 0) {
      notifyUI(`carliber-memory: 台账归位 ${ledgerInfo.normalized} 条进行中任务转排队(每项目进行中仅 1 条)`);
    }
    if (ledgerInfo && ledgerInfo.demoted.length > 0) {
      notifyUI(`carliber-memory: 陈旧进行中自动降级排队: ${ledgerInfo.demoted.map((t) => `T${t.id}(停滞 ${t.days} 天)`).join(" · ")} — 已解锁排队接手, 请拍板 continue/cancel`);
    }
    if (ledgerInfo && c.hasUI) TL.refreshWidget(c.ui.setWidget);
  });

  // 压缩后注入可能被摘要吞掉: 清空去重允许重注; 压缩窗口结束: 重放挂起的 advisor notes
  pi.on("session_before_compact", async () => { compacting = true; });
  pi.on("session_compact", async () => {
    injected.clear();
    injState.injectedCount = {}; // 压缩后允许重注(配额重算)
    compacting = false;
    if (pendingAdvisorNotes.length) {
      const queued = pendingAdvisorNotes;
      pendingAdvisorNotes = [];
      injectAdvisorNotes(queued);
    }
  });
  pi.on("session_compact_failed", async () => { compacting = false; });

  // 本 run 用户开场 prompt(analysis-then-edit 联合检测) + 开场装载段 + task 台账段
  pi.on("before_agent_start", async (event) => {
    const e = event as { messageType?: string; prompt?: string };
    injState.runSegments = 0; // 新 run: 即时段预算重置(注入文本不当作用户 prompt 的排除在 detector.isAnalysisPrompt)
    if (e.messageType === "user") setLastPrompt(e.prompt ?? "");
    const section = buildOpenSection(sessionSlug, injState);
    if (section) (event as unknown as SectionEvent).systemPromptOptions.sections["carliber-memory"] = section;
    const tl = TL.taskLedgerSection();
    if (tl) (event as unknown as SectionEvent).systemPromptOptions.sections["task-ledger"] = tl;
  });

  // 行为采集(turnActions, advisor 输入) + detector 状态机+规则段匹配(detector.ts)
  pi.on("tool_execution_start", async (event) => {
    const e = event as { toolName: string; args?: unknown };
    const args = e.args ?? {};
    const a = args as Record<string, unknown>;
    if (e.toolName === "read") {
      turnActions.push(`read ${String(a?.path ?? "").slice(-80)}`);
    } else if (e.toolName === "edit" || e.toolName === "write") {
      turnActions.push(`${e.toolName} ${String(a?.path ?? "").slice(-80)}`);
    } else if (e.toolName === "bash") {
      const cmd = String(a?.command ?? "").split("\n")[0].slice(0, 120);
      turnActions.push(`bash: ${cmd}`);
    } else if (e.toolName === "task") {
      turnActions.push(`task ${String(a?.action ?? "")} ${String(a?.title ?? a?.id ?? "").slice(0, 50)}`);
    } else if (e.toolName === "retain") {
      turnActions.push(`retain ${String(a?.content ?? "").slice(0, 60)}`);
    }
    noteToolStart(e.toolName, args);
  });

  // 硬闸(L6): critical 且有 detector 命中 → block(共享层判定)
  pi.on("tool_call", async (event) => {
    const e = event as { toolName: string; input?: unknown };
    const l = hardGateCheck(sessionSlug, e.toolName, e.input);
    if (!l) return undefined;
    logReminder({ session: TL.sessionKey, project: sessionSlug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: e.toolName });
    return { block: true, reason: `[教训硬闸 ${l.id}] ${l.title}\n${l.advice ?? ""}` };
  });

  // bash 非零退出补记(仅状态码, 不携输出): 给 advisor 的关键事故信号
  pi.on("tool_execution_end", async (event) => {
    const e = event as { toolName: string; result?: { exitCode?: number; cancelled?: boolean } };
    if (e.toolName === "bash" && typeof e.result?.exitCode === "number" && e.result.exitCode !== 0 && !e.result?.cancelled) {
      turnActions.push(`bash! exit=${e.result.exitCode}`);
    }
  });

  // 写管线(教训侧): turn_end 先于软注入注册 — 取走本轮行为序列+detector 命中副本, 异步拨号
  // (纯问答轮跳过: 无 write/edit/bash/task/retain; 结果回来 nextTurn 注入, 详见 dispatchAdvisor)
  pi.on("turn_end", async () => {
    const actions = turnActions.splice(0);
    const hits = [...turnHits]; // 副本, 软注入 handler 自行消费
    if (!qualifiesForAdvisor(actions) || !advisorEnabled) return;
    if (advisorInFlight) { pendingActions.push(...actions); pendingHits.push(...hits); return; } // 在途: 攒轮+攒命中, 拨完自动重拨
    dispatchAdvisor(actions, hits).catch(() => { /* 失败计数在内部处理 */ });
  });

  /** 发段: 共享层 buildSegment 拼文本+记账, 本地只做 sendMessage/日志/通知 */
  const emit = (seg: { text: string; lessonIds: string[] }, items: DueItem[], tag: "即时" | "回合末") => {
    pi.sendMessage({ customType: CUSTOM_TYPE, content: seg.text, display: true, details: { lessonIds: seg.lessonIds } });
    for (const d of items) {
      injected.add(d.l.id);
      logReminder({ session: TL.sessionKey, project: sessionSlug, level: d.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: d.l.id, trigger: `seg=${tag} ${d.why}` });
    }
    if (hasUI()) notifyUI(`教训注入(${tag}): ${seg.lessonIds.join(", ")}`);
  };

  // 规则段软注入: 每 run ≤2 段(首段即时, 其余攒到 run 末合并); 配额/选条/延迟全在共享层
  pi.on("turn_end", async () => {
    const { now, deferred } = drainTurn(injState, sessionSlug, turnHits, hitTriggers);
    const seg = buildSegment(now, injState, "即时");
    if (seg) emit(seg, now, "即时");
    void deferred;
  });

  // run 结束: 合并补注入本 run 攒下的命中(一段)
  pi.on("agent_end", async () => {
    const due = agentEndSegment(injState, sessionSlug);
    if (!due.length) return;
    const seg = buildSegment(due, injState, "回合末");
    if (seg) emit(seg, due.slice(0, 5), "回合末");
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    TL.shutdownSettle(() => (ctx as unknown as Ctx).sessionManager.getSessionFile());
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    if (c.hasUI) TL.refreshWidget(c.ui.setWidget);
  });
  pi.on("session_tree", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    if (c.hasUI) TL.onTree((msg, level) => c.ui.notify(msg, level ?? "warn"));
  });

  // ---- task 工具(M5 接管; M7 重构: 单一进行中 + 排队分诊 + 显式接手) ----
  pi.registerTool({
    name: "task",
    label: "Task Ledger",
    description:
      "项目任务台账(跨会话持久; 项目→任务两层, 任务记哪些会话做过)。每项目进行中最多 1 个, 其余排队。任务=checklist:建任务时步骤一次性生成,接手后逐步划掉,全部划完自动归档。action: add(title,goal,steps,when,project?) 新建并自动归类(project 显式指定项目名/别名; 不指定按 cwd 路径/git根/标题语义归类, 都不中=无项目), when 必填: now=立刻做(成为进行中并由本会话接手, 原进行中任务带进度回排队) | later=排队; 分诊口径: 用户要求插队/紧急/先做这个→now, 其余→later, 拿不准→later 并说明 | continue(id) 本会话接手(进行中任务直接接手; 排队任务仅在项目无进行中时接手并启动) — 未接手不能划步 | step(id,n) 划掉第 n 步 | update(id,title,goal) | move(id,to) 改归属(to=项目名/别名 或 none) | done(id) 完成归档(须进行中且步骤全划完) | cancel(id 或 id 数组) 作废未归档任务(留档, 可批量清陈账) | list(project?,all?) 默认全库按项目分组",
    parameters: Type.Object({
      action: StringEnum(["add", "continue", "step", "update", "move", "done", "cancel", "list"] as const, { description: "动作" }),
      title: Type.Optional(Type.String({ description: "add/update: 任务标题" })),
      goal: Type.Optional(Type.String({ description: "add/update: 目标/完成标准" })),
      steps: Type.Optional(Type.Array(Type.String(), { description: "add: 步骤清单,一次性拆到原子(不可再拆的小步)" })),
      when: Type.Optional(StringEnum(["now", "later"] as const, { description: "add 必填: now=立刻做(成为进行中, 原进行中带进度回排队) | later=排队" })),
      project: Type.Optional(Type.String({ description: "add: 显式指定项目名/别名; list: 只列该项目" })),
      to: Type.Optional(Type.String({ description: "move: 目标项目名/别名 或 none(无项目); list: all=含归档" })),
      id: Type.Optional(Type.Union([Type.Number(), Type.Array(Type.Number())], { description: "任务 ID(T 后的数字); cancel 可传数组批量作废, 其余动作仅单个" })),
      stepDone: Type.Optional(Type.Number({ description: "step: 划掉第 N 步" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = ctx as unknown as Ctx;
      const refresh = () => { if (c.hasUI) TL.refreshWidget(c.ui.setWidget); };
      return { content: [{ type: "text", text: TL.executeTaskAction(params, refresh, settleTaskFacts) }], details: {} };
    },
  });

  // ---- /tasks /sessions /projects 命令(平移) ----
  pi.registerCommand("tasks", {
    description: "carliber-memory: 任务台账(/tasks [all])",
    handler: async (args, ctx) => {
      const c = ctx as unknown as Ctx;
      if (c.hasUI) c.ui.notify(TL.fmtTasks((args ?? "").trim() === "all"), "info");
    },
  });
  pi.registerCommand("sessions", {
    description: "carliber-memory: 会话台账",
    handler: async (_args, ctx) => {
      const c = ctx as unknown as Ctx;
      if (c.hasUI) c.ui.notify(TL.fmtSessions(), "info");
    },
  });
  pi.registerCommand("projects", {
    description: "carliber-memory: 项目台账",
    handler: async (_args, ctx) => {
      const c = ctx as unknown as Ctx;
      if (c.hasUI) c.ui.notify(TL.fmtProjects(), "info");
    },
  });

  // ---- 工具: retain / recall / forget / resolve / diary / memorize-lesson ----

  /** 任务归档→沉淀拨号(§3 知识侧): facts 候选(去重/更新/矛盾) + diary outcome 补写; 异步不阻塞 */
  const settleTaskFacts = (t: { id: number; project_id: number; title: string; goal: string | null; steps: string | null }) => {
    // 归档后检查排队任务(T210): 有排队则提示用户接手/清账, 不依赖沉淀拨号
    try {
      const queued = TL.listTasks(t.project_id).filter((q) => q.status === "queued");
      if (queued.length) {
        notifyUI(`T${t.id} 已归档; 项目排队 ${queued.length} 条: ${queued.slice(0, 3).map((q) => `T${q.id} ${q.title}`).join(" | ")}${queued.length > 3 ? " …" : ""} — task continue <id> 接手 / task cancel <id> 作废`);
      }
    } catch { /* 排队查询失败不阻断归档 */ }
    if (!sessionSlug) return;
    void (async () => {
      try {
        let steps: string[] = [];
        try { steps = (JSON.parse(t.steps ?? "[]") as { text: string }[]).map((s) => s.text); } catch { /* 空步骤 */ }
        const r = await callSettleTask({
          taskTitle: t.title, taskGoal: t.goal, taskSteps: steps, scope: sessionSlug,
          activeFacts: factsForLoad(sessionSlug).map((f) => ({ id: f.id, content: f.content })),
        });
        const summary: string[] = [];
        for (const c of r.facts.slice(0, 5)) {
          const res = settleFact(c.content, c.tags ?? null, sessionSlug, c.action, c.supersedes);
          if (res.status !== "rejected") summary.push(`${res.status}:${res.id ?? ""}`);
        }
      if (r.outcome) updateDiaryOutcome(`T${t.id}`, r.outcome);
      if (summary.length || r.outcome) notifyUI(`T${t.id} 沉淀: ${summary.join(" ") || "仅流水"}${r.outcome ? ` — ${r.outcome}` : ""}`);
      await maybeAutoConsolidate(sessionSlug); // M11: 归档沉淀后顺手检查梳理闸门(到期才拨号)
      } catch { /* 沉淀失败不阻断归档; 宁缺勿乱 */ }
    })();
  };

  pi.registerTool({
    name: "retain",
    label: "Retain Fact",
    description: "把事实/偏好/决策写入记忆库(免审, 直接生效)。content 一句话; tags 可选(preference|env|entity|decision); scope 默认当前项目, 填 'global' 为全局; valid_until 可选(ISO 时间, 到期自动退出装载)。重复/包含关系的内容自动去重(recall++)不新建。",
    parameters: Type.Object({
      content: Type.String({ description: "事实一句话" }),
      tags: Type.Optional(Type.String({ description: "标签, 逗号分隔" })),
      scope: Type.Optional(Type.String({ description: "默认当前项目 slug; 'global' 为全局" })),
      valid_until: Type.Optional(Type.String({ description: "时效到期时间, ISO 8601" })),
    }),
    async execute(_id, params) {
      const scope = params.scope?.trim() || sessionSlug;
      if (!scope) return { content: [{ type: "text", text: "Error: 会话未初始化, 无 scope" }], details: {} };
      const r = retainFact(params.content, params.tags ?? null, scope, params.valid_until ?? null);
      return {
        content: [{ type: "text", text: r.status === "created" ? `已记住 [${r.id}] (${scope})` : `已有相近事实 [${r.id}], 已强化(recall++), 未新建` }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "recall",
    label: "Recall Facts",
    description: "按关键词查记忆库: facts(子串, 当前项目+全局, 含已归档) + 会话摘要(命中给 jsonl 绝对路径, 直翻该文件不必扫会话目录)。",
    parameters: Type.Object({ query: Type.String({ description: "关键词" }) }),
    async execute(_id, params) {
      const list = searchFacts(params.query).filter((f) => f.scope === "global" || f.scope === sessionSlug);
      let text = list.length
        ? list.map((f) => `[${f.id}] ${f.scope === "global" ? "(全局) " : ""}${f.content}${f.status !== "active" ? ` {${f.status}}` : ""}`).join("\n")
        : `无匹配事实(${params.query})`;
      const sess = TL.searchSessions(params.query);
      if (sess.length) {
        text += `\n\n会话台账命中 ${sess.length} 条(直翻对应 jsonl):\n` + sess.map((s) =>
          `[${s.startedAt.slice(0, 10)} ${s.slug}] ${s.summary.slice(0, 70)}\n  → ${s.jsonl ?? `文件未定位(key=${s.sessionKey}), 目录扫描兑底`}`).join("\n");
      }
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "forget",
    label: "Forget Fact",
    description: "归档一条事实(退出装载, 不物理删除, 可查)。",
    parameters: Type.Object({ id: Type.String({ description: "事实 id, 如 f:20261121..." }) }),
    async execute(_id, params) {
      const ok = archiveFact(params.id);
      return { content: [{ type: "text", text: ok ? `已归档 ${params.id}` : `Error: 无 active 事实 ${params.id}` }], details: {} };
    },
  });

  pi.registerTool({
    name: "resolve",
    label: "Resolve Conflict",
    description: "裁决冲突事实: 两条 facts 矛盾并存(conflict 状态)时, 用本工具选定保留哪条; 被选条→active, 其余同源冲突条→archived。先 /memory resolve 看冲突清单。",
    parameters: Type.Object({ id: Type.String({ description: "保留的 conflict 事实 id" }) }),
    async execute(_id, params) {
      const r = resolveConflict(params.id);
      return { content: [{ type: "text", text: "error" in r ? `Error: ${r.error}` : `已裁决: ${params.id} 生效, 共处理 ${r.resolved} 条` }], details: {} };
    },
  });

  pi.registerTool({
    name: "diary",
    label: "Diary",
    description: "工作日记(T213): 只要是干活了都记(含简单任务不值得登台账的)。一个工作单元一条, 同 task_id 或同会话 30min 内同项目标题相似自动合并, 不要每轮对话记一条。action: add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id, ids) 并条 | list(days?,project?)",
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
    description: "起草教训入库(lessons-v5)。user_initiated=true(用户当场令写)→免门禁直接 active;默认 false(agent 自纠)→过门禁(正则可编译/非裸泛词/advice≤3 行/查重, 拒则不落库并返回原因)→分流: high 或无 keywords(语义层)→pending 人审, 其余直接 active。keywords=2-4 个触发关键词(词面匹配 bash 命令/文件路径, 避免裸词 write/cp/ssh)。",
    parameters: Type.Object({
      title: Type.String({ description: "教训标题(一句话, 如 'sed -i 脚本改文件')" }),
      advice: Type.String({ description: "可执行指令, ≤3 行" }),
      severity: Type.Optional(Type.String({ description: "low|medium|high(agent 起草上限 high)" })),
      keywords: Type.Optional(Type.Array(Type.String(), { description: "触发关键词数组, 如 ['svn delete','生产库']" })),
      user_initiated: Type.Optional(Type.Boolean({ description: "用户当场明示令写教训(如说'写一个教训')时 true,直接 active;agent 自纠默认 false,走 pending 审批" })),
    }),
    async execute(_id, params) {
      if (!sessionSlug) return { content: [{ type: "text", text: "Error: 会话未初始化" }], details: {} };
      const origin = params.user_initiated ? "user" : "advisor";
      const r = insertLessonDraft(params.title.slice(0, 80), params.advice, params.severity ?? "medium", sessionSlug, buildDetectorJson(params.keywords), origin);
      if (!r.ok) {
        return { content: [{ type: "text", text: `起草被门禁拒绝(未落库): ${r.reason}\n请修正后重试(精确化 keywords / 缩短 advice ≤3 行 / 检查是否与已有教训重复)` }], details: {} };
      }
      const tail = r.status === "active"
        ? `已写入教训 ${r.id}(active, 直接生效): ${params.title}`
        : `已起草教训 ${r.id}(pending 待审批): ${params.title}\n审批: /memory lessons --pending 查看, /memory approve ${r.id}`;
      return { content: [{ type: "text", text: tail }], details: {} };
    },
  });

  // ---- /memory /lesson 命令族(commands.ts) ----
  registerMemoryCommands(pi, () => sessionSlug);
}
