/**
 * detector.ts — 规则段教训匹配(纯逻辑+会话状态机, 从 index.ts 拆出可测)
 * 状态每会话一份, 由 index.ts 事件驱动喂入(noteToolStart/setLastPrompt/resetDetector)
 *
 * 2026-11-30 收窄三个内置检测面(本会话实证假阳性, 见 docs/verification.md M8):
 *   consecutive-edit  按文件计数(原跨文件累计, 三个文件各改一次也算"连续 3 次")
 *   edit-before-read  本会话 edit/write 过的文件视同已读(原把自己刚写的临时脚本当"未读")
 *   analysis-then-edit 仅问句或分析类任务且无行动指令(原"检查一下并修复"也命中); 注入文本不算用户 prompt
 */
import { existsSync } from "node:fs";
import { type Lesson, type Detector, listActiveLessons, recordLessonHit } from "./store.ts";
import * as TL from "./task.ts";

// ---------- 会话状态(每会话独立实例) ----------
const readPaths = new Set<string>();            // read 过的路径(lowercase)
const writtenPaths = new Set<string>();         // 本会话 edit/write 过的路径(lowercase): 内容已知, 再写不算"未读"
const editStreaks = new Map<string, number>();  // 距上次 read 该文件的连续 edit/write 次数
let actionStreak = 0;                           // 累计 bash/edit/write 次数(task 调用后停计)
let sawTaskCall = false;
let lastPrompt = "";                            // 本 run 用户开场 prompt(analysis-then-edit 用)
export const turnHits = new Set<string>();
export const hitTriggers = new Map<string, string>(); // 教训 id → 触发摘要(注入日志用; 脱敏: 只记工具名+命中片段/路径尾)

export function resetDetector(): void {
  readPaths.clear();
  writtenPaths.clear();
  editStreaks.clear();
  turnHits.clear();
  hitTriggers.clear();
  actionStreak = 0;
  sawTaskCall = false;
  lastPrompt = "";
}

export function setLastPrompt(p: string): void { lastPrompt = p; }

/** tool_execution_start 喂入: 维护状态 + 规则段匹配标记(供 turn_end 软注入消费) */
export function noteToolStart(toolName: string, args: unknown): void {
  const a = (args ?? {}) as Record<string, unknown>;
  const p = String(a?.path ?? "").toLowerCase();
  if (toolName === "read") {
    if (p) { readPaths.add(p); editStreaks.delete(p); }
  } else if (toolName === "edit" || toolName === "write") {
    if (p) editStreaks.set(p, (editStreaks.get(p) ?? 0) + 1);
  }
  if (toolName === "task" || toolName === "todo_write") sawTaskCall = true; // todo_write(DSH 会话内 todo)视同已登记, 不催台账
  else if (/^(bash|edit|write)$/.test(toolName)) actionStreak++;
  for (const l of listActiveLessons(TL.projectSlug)) {
    const why = matchDetail(l, toolName, args, false);
    if (why) { turnHits.add(l.id); hitTriggers.set(l.id, why); recordLessonHit(l.id, why); } // 真实命中即记 hit; 不可逆族按命中文本判
  }
  if ((toolName === "edit" || toolName === "write") && p) writtenPaths.add(p); // 判定之后再记: 本次编辑后内容已知
}

/** 递归收集 args 里所有字符串值(对原始值匹配, 不 stringify —— 换行转义会吞词边界) */
export function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
  return out;
}

// ---------- analysis-then-edit 判据 ----------
/** 扩展自身注入标头(sendUserMessage 以 user 身份回来会触发 before_agent_start, 不能当用户 prompt) */
const INJECT_PREFIX_RE = /^\[(审查打断|苗头警示|教训提示|记忆召回)/;
/** 问句信号词 + 分析类任务词 */
const ANALYSIS_RE = /(为什么|为何|怎么|怎样|如何|什么|哪个|哪些|是不是|有没有|要不要|需不需要|是否|能否|可不可以|好吗|(?:吗|呢)\s*[??]?\s*$|分析|审查|检查|对比|评估|梳理|了解|设计|看看)/;
/** 行动指令词: 出现即用户明示要动手 */
const STRONG_ACTION_RE = /(修改|改成|改掉|改好|改为|改动|改一下|修掉|修好|修复|修一下|解决|删掉|删除|重构|实现|优化|加上|新增|写入|生成|提交|替换|更新|执行|动手|迁移|清理|调整|处理|补上|补齐)/;
/** 分句祈使("…, 修一下"/"。然后实现"): 疑问 + 祈使混合句按指令任务处理 */
const IMPERATIVE_CLAUSE_RE = /[,，。;；!！]\s*(请|帮我|给我|直接|顺便|然后|再|把|将)?\s*(修|改|删|处理|调整|解决|修复|实现|优化|更新|生成|执行|清理|迁移|重构|提交|替换|加|写|做|继续)/;

/** 本 run 用户开场 prompt 是否为"提问/分析类"(此时改文件须先确认用户是否只要结论) */
export function isAnalysisPrompt(p: string): boolean {
  if (!p || INJECT_PREFIX_RE.test(p)) return false;
  if (!ANALYSIS_RE.test(p)) return false;
  if (IMPERATIVE_CLAUSE_RE.test(p)) return false;
  const question = /^(为什么|为何|怎么|怎样|如何|什么|哪个|哪些|是不是|有没有|要不要|需不需要|是否|能否|可不可以)/.test(p) || /[??]\s*$/.test(p);
  const action = STRONG_ACTION_RE.test(p);
  if (!question) return !action;                                   // 非问句: 分析类词且无行动指令才命中
  return !(action && /(帮我|给我|请|替我|麻烦|直接)/.test(p));       // 问句默认命中, "为什么失败, 帮我改好"这类明确请求动作的不命中
}

/** no-task-ledger 是否到期: 本会话未调过 task、累计 3+ 次 bash/edit/write、且未接手任何任务(项目有无任务不再让会话静默) */
export function taskLedgerNagDue(): boolean {
  return !sawTaskCall && actionStreak >= 3 && !TL.sessionHasTask();
}

/** 命中 → 触发摘要(日志用, 脱敏), 未命中 → null */
export function matchDetail(l: Lesson, toolName: string, args: unknown, pre: boolean): string | null {
  const d = l.detector as Detector;
  if (!d) return null; // 语义层教训(NULL detector)规则段不检, M3 审查者负责
  if (d.type === "argsRegex") {
    if (!d.tools.includes(toolName)) return null;
    let re: RegExp;
    try { re = new RegExp(d.pattern, "i"); } catch { return null; }
    for (const s of collectStrings(args)) {
      const m = re.exec(s);
      if (m) return `${toolName} «${m[0].slice(0, 40)}»`;
    }
    return null;
  }
  const path = String((args as Record<string, unknown>)?.path ?? "");
  const p = path.toLowerCase();
  const tail = `${toolName} ${path.slice(-50)}`;
  if (d.name === "edit-before-read") {
    if (toolName !== "edit" && toolName !== "write") return null;
    if (p === "" || readPaths.has(p) || writtenPaths.has(p)) return null;
    if (toolName === "write") {
      try { if (!existsSync(path)) return null; } catch { return null; } // write 新建文件无需先读
    }
    return `${tail} 未读`;
  }
  if (d.name === "analysis-then-edit") {
    if (toolName !== "edit" && toolName !== "write") return null;
    return isAnalysisPrompt(lastPrompt) ? `${tail} 提问/分析任务` : null;
  }
  if (d.name === "no-task-ledger") {
    if (!/^(bash|edit|write)$/.test(toolName)) return null;
    return taskLedgerNagDue() ? `${toolName} 未登记任务` : null;
  }
  // consecutive-edit: 同一文件第 3+ 次连续编辑命中(pre 阶段本次尚未计入, 阈值 -1)
  if (toolName !== "edit" && toolName !== "write") return null;
  if (p === "") return null;
  const n = editStreaks.get(p) ?? 0;
  if (pre) return n >= 2 ? `${tail} 连续第${n + 1}次` : null;
  return n >= 3 ? `${tail} 连续第${n}次` : null;
}

/** pre=true: tool_call 阶段(本次尚未计入 streak); pre=false: tool_execution_start 阶段 */
export function matchLesson(l: Lesson, toolName: string, args: unknown, pre: boolean): boolean {
  return matchDetail(l, toolName, args, pre) !== null;
}

// ---------- 跨进程快照(M10 ZCode 宿主: hook 逐事件起进程, 状态由宿主层持久化) ----------
/** 全量状态快照(含 turnHits/hitTriggers; 宿主层存 JSON, 下次 restoreDetector 灌回) */
export function snapshotDetector(): {
  readPaths: string[]; writtenPaths: string[]; editStreaks: Array<[string, number]>;
  actionStreak: number; sawTaskCall: boolean; lastPrompt: string;
  turnHits: string[]; hitTriggers: Array<[string, string]>;
} {
  return {
    readPaths: [...readPaths], writtenPaths: [...writtenPaths], editStreaks: [...editStreaks],
    actionStreak, sawTaskCall, lastPrompt,
    turnHits: [...turnHits], hitTriggers: [...hitTriggers],
  };
}

/** 恢复快照(先清后灌; null=全新状态) */
export function restoreDetector(s: ReturnType<typeof snapshotDetector> | null): void {
  resetDetector();
  if (!s) return;
  for (const p of s.readPaths ?? []) readPaths.add(p);
  for (const p of s.writtenPaths ?? []) writtenPaths.add(p);
  for (const [k, v] of s.editStreaks ?? []) editStreaks.set(k, v);
  actionStreak = s.actionStreak ?? 0;
  sawTaskCall = s.sawTaskCall ?? false;
  lastPrompt = s.lastPrompt ?? "";
  for (const id of s.turnHits ?? []) turnHits.add(id);
  for (const [k, v] of s.hitTriggers ?? []) hitTriggers.set(k, v);
}
