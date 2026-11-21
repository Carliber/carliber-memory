/**
 * detector.ts — 规则段教训匹配(纯逻辑+会话状态机, 从 index.ts 拆出可测)
 * 状态每会话一份, 由 index.ts 事件驱动喂入(noteToolStart/setLastPrompt/resetDetector)
 */
import { existsSync } from "node:fs";
import { type Lesson, type Detector, listActiveLessons } from "./db.ts";
import * as TL from "./task.ts";

// ---------- 会话状态(每会话独立实例) ----------
const readPaths = new Set<string>();  // read 过的路径(lowercase)
let editStreak = 0;                   // 距上次 read 的连续 edit/write 次数
let actionStreak = 0;                 // 累计 bash/edit/write 次数(task 调用后停计)
let sawTaskCall = false;
let lastPrompt = "";                  // 本 run 用户开场 prompt(analysis-then-edit 用)
export const turnHits = new Set<string>();

export function resetDetector(): void {
  readPaths.clear();
  turnHits.clear();
  editStreak = 0;
  actionStreak = 0;
  sawTaskCall = false;
  lastPrompt = "";
}

export function setLastPrompt(p: string): void { lastPrompt = p; }

/** tool_execution_start 喂入: 维护 streak 状态 + 规则段匹配标记(供 turn_end 软注入消费) */
export function noteToolStart(toolName: string, args: unknown): void {
  const a = (args ?? {}) as Record<string, unknown>;
  if (toolName === "read") {
    const p = String(a?.path ?? "");
    if (p) readPaths.add(p.toLowerCase());
    editStreak = 0;
  } else if (toolName === "edit" || toolName === "write") {
    editStreak++;
  }
  if (toolName === "task") sawTaskCall = true;
  else if (/^(bash|edit|write)$/.test(toolName)) actionStreak++;
  for (const l of listActiveLessons(TL.projectSlug)) {
    if (matchLesson(l, toolName, args, false)) turnHits.add(l.id);
  }
}

/** 递归收集 args 里所有字符串值(对原始值匹配, 不 stringify —— 换行转义会吞词边界) */
export function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
  return out;
}

const ANALYSIS_PROMPT_RE = /(为什么|怎么|如何|什么|是不是|有没有|要不要|哪个|分析|审查|看看|检查|对比|评估|梳理|了解|设计)/;

const hasActiveTasks = () => TL.hasActiveTasks();

/** pre=true: tool_call 阶段(本次尚未计入 streak); pre=false: tool_execution_start 阶段 */
export function matchLesson(l: Lesson, toolName: string, args: unknown, pre: boolean): boolean {
  const d = l.detector as Detector;
  if (!d) return false; // 语义层教训(NULL detector)规则段不检, M3 审查者负责
  if (d.type === "argsRegex") {
    if (!d.tools.includes(toolName)) return false;
    let re: RegExp;
    try { re = new RegExp(d.pattern, "i"); } catch { return false; }
    return collectStrings(args).some((s) => re.test(s));
  }
  if (d.name === "edit-before-read") {
    if (toolName !== "edit" && toolName !== "write") return false;
    const p = String((args as Record<string, unknown>)?.path ?? "");
    if (p === "" || readPaths.has(p.toLowerCase())) return false;
    if (toolName === "write") {
      try { return existsSync(p); } catch { return false; } // write 新建文件无需先读
    }
    return true;
  }
  if (d.name === "analysis-then-edit") {
    if (toolName !== "edit" && toolName !== "write") return false;
    return lastPrompt !== "" && ANALYSIS_PROMPT_RE.test(lastPrompt);
  }
  if (d.name === "no-task-ledger") {
    if (!/^(bash|edit|write)$/.test(toolName)) return false;
    return !sawTaskCall && actionStreak >= 3 && !hasActiveTasks();
  }
  // consecutive-edit: 第 3+ 次连续编辑命中(pre 阶段阈值 -1)
  if (toolName !== "edit" && toolName !== "write") return false;
  return pre ? editStreak >= 2 : editStreak >= 3;
}
