/**
 * observe.ts — 采集层: SessionState(可序列化, 宿主无关) + 行为元数据 + 确定性信号 + 规则段匹配 + 配额/延迟段 (v6 §5 §6.1 §8.3)
 *
 * 纯逻辑: 不持有模块级可变状态; 所有读写经传入的 SessionState。
 */
import { existsSync } from "node:fs";
import { INJECT_PREFIX_RE } from "./base.ts";
import { listActiveLessons, quotaFor, recordHit, type Lesson } from "./lessons.ts";
import { sessionHasTask } from "./tasks.ts";
import { listProjects, resolveProject } from "./scope.ts";

export const CORRECTION_RE = /你妈|傻逼|放屁|尼玛|他妈的|不是让你|谁让你|我不是说过|说了多少次|跟你说过|为什么还是|不对|你为什么不|又.{0,6}(?:错|忘|漏|犯|搞砸)|谁提的|应合|不要猜|别猜|乱猜|有病吗|说什么呢|让你.{0,6}了吗/;
export const IRREVERSIBLE_RE = /rm -rf|svn delete|git rm|git push|drop table|truncate|delete from|update \w+ set|pkill|kill -9|redis-cli (del|flush)|format|mkfs|dd if=/i;

export const MAX_L3 = 2;          // 即时段非 low 条数上限(保险)
export const MAX_L2 = 3;          // 即时段 low 条数上限(保险)
export const MAX_END = 5;         // 回合末合并段条数上限(保险)

export interface DetectorState {
  readPaths: string[]; writtenPaths: string[];
  editStreaks: Array<[string, number]>;
  actionStreak: number; sawTaskCall: boolean; lastPrompt: string;
}

export interface SessionState {
  sessionKey: string; cwd: string; scope: string;
  /** 会话身份: 当前项目(一个变量; 只由 project focus 写入/会话恢复读库, 不从 cwd/任务推); scope 仅数据装载域, 身份显示永不走 scope 兜底 */
  projectId: number | null;
  /** 跨项目写警告已提醒过的项目 slug(每项目一次, 防刷屏; 只警告不改身份) */
  foreignWarned: string[];
  /** 待投递的跨项目写警告消息(turn_end 投出即清) */
  pendingForeignMsg: string | null;
  injectedCount: Record<string, number>;
  deferred: Array<[string, string]>;
  runSegments: number;
  turnActions: string[]; recentActions: string[];
  turnHits: string[]; hitTriggers: Record<string, string>;
  lastUserMessage: string; correctionThisRun: boolean;
  lastRunInjected: string[]; runInjected: string[];
  injectedFacts: string[];
  detector: DetectorState;
  pendingNotes: string[];
  compacting: boolean;
  startedAt: number;
  lastRiskNoteAt: number;
}

export function newSessionState(sessionKey: string, cwd: string, scope: string): SessionState {
  return {
    sessionKey, cwd, scope, projectId: null, foreignWarned: [], pendingForeignMsg: null,
    injectedCount: {}, deferred: [], runSegments: 0,
    turnActions: [], recentActions: [], turnHits: [], hitTriggers: {},
    lastUserMessage: "", correctionThisRun: false,
    lastRunInjected: [], runInjected: [], injectedFacts: [],
    detector: { readPaths: [], writtenPaths: [], editStreaks: [], actionStreak: 0, sawTaskCall: false, lastPrompt: "" },
    pendingNotes: [], compacting: false, startedAt: Date.now(), lastRiskNoteAt: 0,
  };
}

export function serializeState(s: SessionState): string { return JSON.stringify(s); }

export function restoreState(json: string | null, fallback: { sessionKey: string; cwd: string; scope: string }): SessionState {
  const base = newSessionState(fallback.sessionKey, fallback.cwd, fallback.scope);
  if (!json) return base;
  try {
    const o = JSON.parse(json) as Partial<SessionState>;
    return {
      ...base, ...o,
      detector: { ...base.detector, ...(o.detector ?? {}) },
      injectedCount: o.injectedCount ?? {},
      deferred: Array.isArray(o.deferred) ? o.deferred : [],
      foreignWarned: Array.isArray(o.foreignWarned) ? o.foreignWarned : [],
      turnActions: o.turnActions ?? [], recentActions: o.recentActions ?? [],
      turnHits: o.turnHits ?? [], hitTriggers: o.hitTriggers ?? {},
      lastRunInjected: o.lastRunInjected ?? [], runInjected: o.runInjected ?? [],
      injectedFacts: o.injectedFacts ?? [], pendingNotes: o.pendingNotes ?? [],
    };
  } catch { return base; }
}

export function isCorrection(text: string): boolean {
  return !!text && CORRECTION_RE.test(text);
}

export function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
  return out;
}

// ---------- analysis-then-edit 判据 ----------
// INJECT_PREFIX_RE 单点定义在 base.ts INJECT_PREFIXES(compile/observe/handoff 共用)
const ANALYSIS_RE = /(为什么|为何|怎么|怎样|如何|什么|哪个|哪些|是不是|有没有|要不要|需不需要|是否|能否|可不可以|好吗|(?:吗|呢)\s*[??]?\s*$|分析|审查|检查|对比|评估|梳理|了解|设计|看看)/;
const STRONG_ACTION_RE = /(修改|改成|改掉|改好|改为|改动|改一下|修掉|修好|修复|修一下|解决|删掉|删除|重构|实现|优化|加上|新增|写入|生成|提交|替换|更新|执行|动手|迁移|清理|调整|处理|补上|补齐)/;
const IMPERATIVE_CLAUSE_RE = /[,，。;；!！]\s*(请|帮我|给我|直接|顺便|然后|再|把|将)?\s*(修|改|删|处理|调整|解决|修复|实现|优化|更新|生成|执行|清理|迁移|重构|提交|替换|加|写|做|继续)/;

export function isAnalysisPrompt(p: string): boolean {
  if (!p || INJECT_PREFIX_RE.test(p)) return false;
  if (!ANALYSIS_RE.test(p)) return false;
  if (IMPERATIVE_CLAUSE_RE.test(p)) return false;
  const question = /^(为什么|为何|怎么|怎样|如何|什么|哪个|哪些|是不是|有没有|要不要|需不需要|是否|能否|可不可以)/.test(p) || /[??]\s*$/.test(p);
  const action = STRONG_ACTION_RE.test(p);
  if (!question) return !action;
  return !(action && /(帮我|给我|请|替我|麻烦|直接)/.test(p));
}

// ---------- 规则段匹配 ----------

export function taskLedgerNagDue(det: DetectorState, key: string): boolean {
  return !det.sawTaskCall && det.actionStreak >= 3 && !sessionHasTask(key);
}

/** 待处理的行为文本(工具名 + 路径尾/命令首行; 脱敏: 永不含文件内容/返回) */
export function actionText(tool: string, args: unknown): string | null {
  const a = (args ?? {}) as Record<string, unknown>;
  if (tool === "read") return `read ${String(a.path ?? "").slice(-80)}`;
  if (tool === "edit" || tool === "write") return `${tool} ${String(a.path ?? "").slice(-80)}`;
  if (tool === "bash") return `bash: ${String(a.command ?? "").split("\n")[0].slice(0, 160)}`;
  if (tool === "task") return `task ${String(a.action ?? "")} ${String(a.title ?? a.id ?? "").slice(0, 50)}`;
  if (tool === "retain") return `retain ${String(a.content ?? "").slice(0, 60)}`;
  return null;
}

/** 命中 -> 触发摘要(日志/事件用, 脱敏), 未命中 -> null */
export function matchLesson(state: SessionState, l: Lesson, tool: string, args: unknown, pre = false): string | null {
  const t = l.trigger;
  if (t.type === "semantic") return null;
  const a = (args ?? {}) as Record<string, unknown>;
  if (t.type === "argsRegex") {
    if (!t.tools || !t.tools.includes(tool)) return null;
    let re: RegExp;
    try { re = new RegExp(t.pattern, "i"); } catch { return null; }
    for (const s of collectStrings(args)) {
      const m = re.exec(s);
      if (m) return `${tool} «${m[0].slice(0, 40)}»`;
    }
    return null;
  }
  const path = String(a?.path ?? "");
  const p = path.toLowerCase();
  const tail = `${tool} ${path.slice(-50)}`;
  const det = state.detector;
  if (t.name === "edit-before-read") {
    if (tool !== "edit" && tool !== "write") return null;
    if (!p || det.readPaths.includes(p) || det.writtenPaths.includes(p)) return null;
    if (tool === "write") { try { if (!existsSync(path)) return null; } catch { return null; } }
    return `${tail} 未读`;
  }
  if (t.name === "analysis-then-edit") {
    if (tool !== "edit" && tool !== "write") return null;
    return isAnalysisPrompt(det.lastPrompt) ? `${tail} 提问/分析任务` : null;
  }
  if (t.name === "no-task-ledger") {
    if (!/^(bash|edit|write)$/.test(tool)) return null;
    return taskLedgerNagDue(det, state.sessionKey) ? `${tool} 未登记任务` : null;
  }
  if (t.name === "consecutive-edit") {
    if (tool !== "edit" && tool !== "write") return null;
    if (!p) return null;
    const n = det.editStreaks.find(([k]) => k === p)?.[1] ?? 0;
    if (pre) return n >= 2 ? `${tail} 连续第${n + 1}次` : null;
    return n >= 3 ? `${tail} 连续第${n}次` : null;
  }
  return null;
}

// ---------- 输入事件处理 ----------

export function observeUserMessage(state: SessionState, text: string): { correction: boolean } {
  const t = String(text ?? "").slice(0, 2000);
  state.lastUserMessage = t;
  state.correctionThisRun = isCorrection(t);
  state.detector.lastPrompt = t;
  return { correction: state.correctionThisRun };
}

export interface ToolStartResult { hits: Array<{ id: string; why: string }>; artifact: string | null }

/** 跨项目写检测(用户拍板): edit/write 路径属于已注册项目但≠会话身份 → 警告一次(每项目一次; 未注册目录/会话项目内不警告)。
 * 只提示模型 focus 切换, 永不改写身份(P6); 身份错位=装载段/dock/归档全偏, 值得当场提醒。 */
export function foreignWriteMessage(state: SessionState, path: string): string | null {
  const norm = (s: string) => s.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const low = norm(path);
  if (!low) return null;
  const projects = listProjects();
  const owner = projects.find((pr) => {
    const bases = [...pr.paths, ...(pr.cwd ? [pr.cwd] : [])].map(norm).filter(Boolean);
    return bases.some((b) => low === b || low.startsWith(`${b}/`));
  });
  if (!owner || owner.id === state.projectId || state.foreignWarned.includes(owner.slug)) return null;
  state.foreignWarned.push(owner.slug);
  const cur = state.projectId != null ? (projects.find((p) => p.id === state.projectId)?.slug ?? "?") : "无";
  return `跨项目写入: ${path} 属于项目 ${owner.slug}, 会话项目为 ${cur} — 若此工作属于 ${owner.slug}, 先 project focus ${owner.slug} 切换会话身份(身份错位=装载段/dock/归档全偏); 与会话项目无关的一次性操作可忽略(每项目只提醒一次)`;
}

export function observeToolStart(state: SessionState, tool: string, args: unknown): ToolStartResult {
  const a = (args ?? {}) as Record<string, unknown>;
  const p = String(a?.path ?? "").toLowerCase();
  const det = state.detector;
  const meta = actionText(tool, a);
  if (meta) state.turnActions.push(meta);
  if (tool === "read") {
    if (p) {
      if (!det.readPaths.includes(p)) det.readPaths.push(p);
      det.editStreaks = det.editStreaks.filter(([k]) => k !== p);
    }
  } else if (tool === "edit" || tool === "write") {
    if (p) {
      const m = new Map(det.editStreaks);
      m.set(p, (m.get(p) ?? 0) + 1);
      det.editStreaks = [...m];
    }
    const fw = foreignWriteMessage(state, String(a?.path ?? ""));
    if (fw) state.pendingForeignMsg = fw;
  }
  if (tool === "task" || tool === "todo_write") det.sawTaskCall = true;
  else if (/^(bash|edit|write)$/.test(tool)) det.actionStreak++;
  const hits: Array<{ id: string; why: string }> = [];
  for (const l of listActiveLessons(state.scope)) {
    if (l.delivery !== "hit") continue;
    const why = matchLesson(state, l, tool, args, false);
    if (!why) continue;
    if (!state.turnHits.includes(l.id)) state.turnHits.push(l.id);
    if (!state.hitTriggers[l.id]) state.hitTriggers[l.id] = why;
    recordHit(l.id, why);
    hits.push({ id: l.id, why });
  }
  if ((tool === "edit" || tool === "write") && p && !det.writtenPaths.includes(p)) det.writtenPaths.push(p);
  const artifact = (tool === "edit" || tool === "write") && typeof a?.path === "string" && a.path ? String(a.path) : null;
  return { hits, artifact };
}

export function observeToolEnd(state: SessionState, tool: string, exitCode?: number, cancelled?: boolean): void {
  if (tool === "bash" && typeof exitCode === "number" && exitCode !== 0 && !cancelled) {
    state.turnActions.push(`bash! exit=${exitCode}`);
  }
}

export function riskSignalOf(actions: string[]): "irreversible" | "failures" | null {
  if (actions.some((a) => a.startsWith("bash: ") && IRREVERSIBLE_RE.test(a.slice(0, 160)))) return "irreversible";
  const fails = actions.filter((a) => a.startsWith("bash! exit=")).length;
  if (fails >= 2) return "failures";
  const seen = new Map<string, number>();
  for (const a of actions) {
    if (!a.startsWith("bash: ")) continue;
    // 整条命令首行(≤160)判重: 同前缀不同参数不算重复(旧版只看前 40 字符会误报)
    const cmd = a.slice(6);
    seen.set(cmd, (seen.get(cmd) ?? 0) + 1);
    if (seen.get(cmd)! >= 3) return "failures";
  }
  return null;
}

export function riskMessage(sig: "irreversible" | "failures"): string {
  return sig === "irreversible"
    ? "[风险信号 — 非用户输入] 检测到不可逆命令, 先列出目标核对授权再执行"
    : "[风险信号 — 非用户输入] 本轮出现连续失败/重复命令, 先定位根因再改";
}

// ---------- 配额 / 延迟段 / 硬闸 ----------

export interface DueItem { lesson: Lesson; why: string }

export function quotaAllows(state: SessionState, l: Lesson): boolean {
  return (state.injectedCount[l.id] ?? 0) < quotaFor(l.severity);
}

export function pickImmediate(fresh: DueItem[]): DueItem[] {
  const hi = fresh.filter((d) => d.lesson.severity !== "low");
  const lo = fresh.filter((d) => d.lesson.severity === "low");
  return [...hi.slice(0, MAX_L3), ...lo.slice(0, MAX_L2)];
}

const deferredHas = (state: SessionState, id: string) => state.deferred.some(([d]) => d === id);

/** turn_end: 本轮命中 -> 即时(首段) / 延迟到回合末; 清 turnHits */
export function drainTurn(state: SessionState): { immediate: DueItem[] } {
  const lessons = listActiveLessons(state.scope);
  const hitIds = [...state.turnHits];
  const triggers = state.hitTriggers;
  state.turnHits = [];
  state.hitTriggers = {};
  const fresh: DueItem[] = [];
  for (const id of hitIds) {
    const l = lessons.find((x) => x.id === id);
    if (!l || deferredHas(state, id)) continue;
    if (!quotaAllows(state, l)) continue;
    fresh.push({ lesson: l, why: triggers[id] ?? "" });
  }
  if (!fresh.length) return { immediate: [] };
  if (state.runSegments > 0) {
    for (const d of fresh) state.deferred.push([d.lesson.id, d.why]);
    return { immediate: [] };
  }
  const immediate = pickImmediate(fresh);
  for (const d of fresh) if (!immediate.includes(d)) state.deferred.push([d.lesson.id, d.why]);
  return { immediate };
}

/** 语义层命中 -> 同配额/延迟规则, 返回可立即发段的项 */
export function enqueueDue(state: SessionState, lessons: Lesson[]): DueItem[] {
  const items: DueItem[] = [];
  for (const l of lessons) {
    if (deferredHas(state, l.id) || !quotaAllows(state, l)) continue;
    items.push({ lesson: l, why: "semantic" });
  }
  if (!items.length) return [];
  if (state.runSegments > 0) {
    for (const d of items) state.deferred.push([d.lesson.id, d.why]);
    return [];
  }
  const immediate = pickImmediate(items);
  for (const d of items) if (!immediate.includes(d)) state.deferred.push([d.lesson.id, d.why]);
  return immediate;
}

/** run_end / agent_end: 合并本 run 延迟项(≤5), 清 runSegments */
export function collectEnd(state: SessionState): DueItem[] {
  state.runSegments = 0;
  if (!state.deferred.length) return [];
  const lessons = listActiveLessons(state.scope);
  const out: DueItem[] = [];
  for (const [id, why] of state.deferred) {
    const l = lessons.find((x) => x.id === id);
    if (l && quotaAllows(state, l)) out.push({ lesson: l, why });
  }
  state.deferred = [];
  return out.slice(0, MAX_END);
}

/** tool_call 前置: critical + hit 类命中 -> 返回教训供宿主 block */
export function hardGateCheck(state: SessionState, tool: string, args: unknown): Lesson | null {
  for (const l of listActiveLessons(state.scope)) {
    if (l.severity !== "critical" || l.delivery !== "hit") continue;
    if (matchLesson(state, l, tool, args, true)) return l;
  }
  return null;
}
