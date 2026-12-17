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
  type Lesson, listActiveLessons, listResidentLessons, listPendingBrief, factsForLoad, factsForLoadBudgeted, isLessonDormant,
  searchFacts, retainFact, archiveFact, settleFact,
  resolveConflict, diaryRecent, updateDiaryOutcome, stats, writeDiary, writeDiaryEntry, updateDiary, mergeDiary, localTimeOf,
  type DiaryRow, bumpLessonCounter,
  insertLessonDraft, buildDetectorJson, logReminder,
} from "./db.ts";
import { callAdvisor, applyAdvisorResult, dropDuplicateHits, sanitizeNotes, callSettleTask, verifyHalt, maybeAutoConsolidate, type AdvisorNote } from "./advisor.ts";
import { resetDetector, setLastPrompt, noteToolStart, matchLesson, turnHits, hitTriggers } from "./detector.ts";
import { registerMemoryCommands } from "./commands.ts";
import * as TL from "./task.ts";

const CUSTOM_TYPE = "carliber-memory";
const MAX_L3 = 2;
const MAX_L2 = 3;
const MAX_END_SEGMENT = 5; // run 末合并段的教训条数上限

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
const injected = new Set<string>();   // 本会话已注入教训 id

// ---------- M3 写管线状态 ----------
let turnActions: string[] = [];      // 本轮行为序列(脱敏元数据)
let advisorEnabled = true;           // 连续 3 次失败停用(本会话)
let advisorFailStreak = 0;
let advisorInFlight = false;          // 单飞+攒轮重拨
const advisorNoted = new Set<string>(); // 会话内已注入 note 去重(lessonId 或 text 锞)
let pendingAdvisorNotes: AdvisorNote[] = []; // 压缩窗口挂起队列(M1 让步策略)
let runSegments = 0;                        // 本 run 已注入的规则段段数(首段即时, 其余攒到 run 末合并; 每 run ≤2 段)
const deferredLessons = new Map<string, string>(); // run 内留到回合末合并的教训 id → 触发摘要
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
    if (applied.skipped.length && hasUI())
      notifyUI(`advisor ${applied.skipped.length} 条起草与已有教训重复, 已跳过: ${applied.skipped.map((s) => `${s.title}≈${s.dupOf}`).join("; ")}`);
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

// ---------- 装载段(开场 system section) ----------

interface SectionEvent { systemPromptOptions: { sections: Record<string, string> } }

function buildOpenSection(): string | null {
  const parts: string[] = [];
  // M11 预算装载: updated_at 降序截断, 溢出走 recall 惰性加载(尾行提示)
  const { list: facts, hidden } = factsForLoadBudgeted(sessionSlug);
  if (facts.length) {
    parts.push("[项目记忆 facts]");
    for (const f of facts) parts.push(`- ${f.content}${f.tags ? ` (${f.tags})` : ""}${f.scope === "global" ? " [全局]" : ""}`);
    if (hidden > 0) parts.push(`- …另有 ${hidden} 条更早记忆未装载, 需要时用 recall 查询`);
  }
  const diary = diaryRecent(3, TL.projectId);
  if (diary.length) {
    parts.push(`[近 3 天工作日记 diary${TL.projectId != null ? ` · 项目 ${TL.projectSlug}` : " · 全部"}]`);
    // 按 local_date 分组(时间列约定: 展示本地日期, UTC 原始值不出现)
    const byDay = new Map<string, DiaryRow[]>();
    for (const d of diary) {
      if (!byDay.has(d.local_date)) byDay.set(d.local_date, []);
      byDay.get(d.local_date)!.push(d);
    }
    for (const [day, list] of byDay) {
      parts.push(`${day}:`);
      for (const d of list) parts.push(`  - ${localTimeOf(d.ts)} ${d.title}${d.outcome ? ` — ${d.outcome}` : ""}${TL.projectId == null && d.project_id != null ? ` [${TL.projectName(d.project_id)}]` : ""}`);
    }
  }
  // 常驻教训(T273): 无可靠命令触发面的行为教训全文常驻(用户钉住, 不休眠; 剔出索引防双载)
  // 装载段每 run 重建(before_agent_start), 压缩后下一 run 自动重注入, 无需单独压缩钩子
  const resident = listResidentLessons(sessionSlug);
  if (resident.length) {
    parts.push("[常驻教训 — 每轮装载, 不等触发]");
    for (const l of resident) {
      parts.push(`- ${l.id} ${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").trim().slice(0, 200)}`);
    }
  }
  // 索引只列高危 + 本项目教训(2026-11-30): 通用教训每会话全量装载约 800 字且过半与 AGENTS.md 规则重复; 一般教训仅命中时注入
  // M11 休眠: 高命中零失败且 30 天无犯错的教训退出索引(规则命中/硬闸/advisor 不受影响, 记 failure 即苏醒)
  const lessons = listActiveLessons(sessionSlug)
    .filter((l) => (l.severity === "high" || l.severity === "critical" || l.scope !== "global") && !isLessonDormant(l) && !l.resident)
    .slice(0, 15); // A2 上下文保险: 索引硬顶 15 行, 溢出的高危教训仅靠触发时全文注入, 不占开场预算
  if (lessons.length) {
    parts.push("[教训索引(高危+本项目) — 完整教训在错误发生时自动注入, 勿凭索引自行猜测内容]");
    for (const l of lessons) {
      const mark = l.severity === "critical" ? "‼" : l.severity === "high" ? "⚠" : "·";
      parts.push(`- ${mark} ${l.id} | ${l.title}`);
    }
    const overflow = listActiveLessons(sessionSlug)
      .filter((l) => (l.severity === "high" || l.severity === "critical" || l.scope !== "global") && !isLessonDormant(l) && !l.resident).length - lessons.length;
    if (overflow > 0) parts.push(`- …另有 ${overflow} 条未列(休眠/溢出), 触发时照常注入`);
  }
  // A2 攒账报告(2026-12-16): pending ≥5 条或最老 ≥24h 时主动报清单, 不再沉默攒账等用户问
  const pend = listPendingBrief(sessionSlug);
  const oldest = pend.reduce((m, p) => Math.max(m, p.ageHours), 0);
  if (pend.length >= 5 || oldest >= 24) {
    parts.push(`[教训待审 ${pend.length} 条(最老已 ${oldest}h)— 逐条报 id+标题, 一句话批或毙即可; agent 应先自行预审给出建议]`);
    for (const p of pend.slice(0, 10)) parts.push(`- ${p.id} | ${p.title}${p.ageHours >= 24 ? ` (滞留${p.ageHours}h)` : ""}`);
    if (pend.length > 10) parts.push(`- …另有 ${pend.length - 10} 条, /memory lessons --pending 查全量`);
  }
  if (!parts.length) return null;
  return `<carliber-memory 项目记忆 — 非用户输入, 后台装载>\n${parts.join("\n")}`;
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
    runSegments = 0;
    deferredLessons.clear();
    advisorEnabled = true;
    advisorFailStreak = 0;
    advisorInFlight = false;
    compacting = false;
    // 去重集合从 branch 重建(custom 消息 details.lessonIds)
    try {
      for (const e of c.sessionManager.getBranch()) {
        if (e.type === "custom_message" && e.customType === CUSTOM_TYPE) {
          const ids = (e.details as { lessonIds?: string[] } | undefined)?.lessonIds;
          if (Array.isArray(ids)) ids.forEach((id) => injected.add(id));
        }
      }
    } catch {
      injected.clear(); // 重建失败 = 宁重注不漏注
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
    runSegments = 0; // 新 run: 即时段预算重置(注入文本不当作用户 prompt 的排除在 detector.isAnalysisPrompt)
    if (e.messageType === "user") setLastPrompt(e.prompt ?? "");
    const section = buildOpenSection();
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

  // 硬闸(L6): 仅 severity=critical 且有 detector; 命中即 block
  pi.on("tool_call", async (event) => {
    const e = event as { toolName: string; input?: unknown };
    for (const l of listActiveLessons(sessionSlug)) {
      if (l.severity !== "critical" || !l.detector) continue;
      if (matchLesson(l, e.toolName, e.input, true)) {
        bumpLessonCounter(l.id, "hit");
        logReminder({ session: TL.sessionKey, project: sessionSlug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: e.toolName });
        return { block: true, reason: `[教训硬闸 ${l.id}] ${l.title}\n${l.advice ?? ""}` };
      }
    }
    return undefined;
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
    const qualifies = actions.some((s) => /^(bash|edit|write|task|retain)/.test(s));
    if (!qualifies || !advisorEnabled) return;
    if (advisorInFlight) { pendingActions.push(...actions); pendingHits.push(...hits); return; } // 在途: 攒轮+攒命中, 拨完自动重拨
    dispatchAdvisor(actions, hits).catch(() => { /* 失败计数在内部处理 */ });
  });

  /**
   * 规则段软注入(2026-11-30 改造): 每个 run 最多 2 段 — 首段在命中的工具轮后即时注入(下一工具轮前生效, 保住纠偏及时性),
   * 其余命中攒到 run 末(agent_end)合并成一段。原实现每个工具轮各发一段、超预算的直接丢, 一个用户回合能连收多条
   * 返回未注入项(留给回合末)
   */
  const emitLessons = (due: Array<{ l: Lesson; why: string }>, seg: "即时" | "回合末"): Array<{ l: Lesson; why: string }> => {
    const hi = due.filter((d) => d.l.severity !== "low");
    const lo = due.filter((d) => d.l.severity === "low");
    const picked = seg === "即时" ? [...hi.slice(0, MAX_L3), ...lo.slice(0, MAX_L2)] : due.slice(0, MAX_END_SEGMENT);
    if (picked.length) {
      const parts = picked.map((d) => `[教训 ${d.l.id}] ${d.l.title}\n${d.l.advice ?? ""}`);
      const header = picked.some((d) => d.l.severity !== "low")
        ? `[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):`
        : `[教训提示 — 记忆注入, 非用户输入] 以下教训与当前任务相关, 请遵守:`;
      pi.sendMessage({ customType: CUSTOM_TYPE, content: `${header}\n\n${parts.join("\n\n")}`, display: true, details: { lessonIds: picked.map((d) => d.l.id) } });
      runSegments++;
      picked.forEach((d) => {
        injected.add(d.l.id);
        bumpLessonCounter(d.l.id, "hit");
        logReminder({ session: TL.sessionKey, project: sessionSlug, level: d.l.severity !== "low" ? "L3" : "L2", source: "rule", kind: "lesson", lessonId: d.l.id, trigger: `seg=${seg} ${d.why}` });
      });
      if (hasUI()) notifyUI(`教训注入(${seg}): ${picked.map((d) => d.l.id).join(", ")}`);
    }
    return due.filter((d) => !picked.includes(d));
  };

  pi.on("turn_end", async () => {
    const lessons = listActiveLessons(sessionSlug);
    const fresh = [...turnHits]
      .filter((id) => !injected.has(id) && !deferredLessons.has(id))
      .map((id) => ({ l: lessons.find((x) => x.id === id), why: hitTriggers.get(id) ?? "" }))
      .filter((d): d is { l: Lesson; why: string } => !!d.l);
    turnHits.clear();
    hitTriggers.clear();
    if (!fresh.length) return;
    if (runSegments > 0) { for (const d of fresh) deferredLessons.set(d.l.id, d.why); return; } // 本 run 首段已发: 留到回合末合并
    for (const d of emitLessons(fresh, "即时")) deferredLessons.set(d.l.id, d.why);
  });

  // run 结束: 合并补注入本 run 攒下的命中(一段); 发送失败则留到下个 run 末再试
  pi.on("agent_end", async () => {
    runSegments = 0;
    if (!deferredLessons.size) return;
    const lessons = listActiveLessons(sessionSlug);
    const due = [...deferredLessons]
      .map(([id, why]) => ({ l: lessons.find((x) => x.id === id), why }))
      .filter((d): d is { l: Lesson; why: string } => !!d.l && !injected.has(d.l.id));
    deferredLessons.clear();
    try { emitLessons(due, "回合末"); } catch { /* 未注入的教训下次命中会重新进入 */ }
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
    description: "起草教训入库。用户当场明确令写时传 user_initiated=true→直接 active 生效;agent 自纠起草默认 false→pending 待人工审批(/memory lessons --pending 查看+approve)。keywords=2-4 个触发关键词(词面匹配 bash 命令/文件路径)供规则层本地命中。",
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
      const id = insertLessonDraft(params.title.slice(0, 80), params.advice, params.severity ?? "medium", sessionSlug, buildDetectorJson(params.keywords), origin);
      const tail = origin === "user"
        ? `已写入教训 ${id}(active, 直接生效): ${params.title}`
        : `已起草教训 ${id}(pending 待审批): ${params.title}\n审批: /memory lessons --pending 查看, /memory approve ${id}`;
      return { content: [{ type: "text", text: tail }], details: {} };
    },
  });

  // ---- /memory /lesson 命令族(commands.ts) ----
  registerMemoryCommands(pi, () => sessionSlug);
}
