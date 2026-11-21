/**
 * Lesson Inject — 按行为类型把错误教训软注入模型上下文
 *
 * 机制(与用户共同设计的架构):
 * - tool_execution_start: 更新行为状态(read 过的路径 / 连续编辑计数), 按教训检测规则标记本轮命中
 * - turn_end: 本轮命中且本会话未注入过的教训, 合并为一条 custom message (deliverAs nextTurn) 发给模型
 * - tool_call: failureCount >= 2 的教训升级为硬拦截 (block + advice 原文)
 * - 去重: 会话内存 Set; session_start 从 branch 重建; compaction 后清空允许重注
 * - 容量纪律: 单次注入最多 3 条, advice 每条 <= 3 行(库文件里保证)
 *
 * 命令: /lesson [list | fail <id> | on <id> | off <id>]
 * 库文件: ~/.pi/agent/lessons.json
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LESSONS_FILE = path.join(os.homedir(), ".pi", "agent", "lessons.json");
const CUSTOM_TYPE = "lesson-inject";
const HARD_BLOCK_THRESHOLD = 2;
const MAX_INJECT_PER_TURN = 3;

interface ArgsRegexDetector {
  type: "argsRegex";
  tools: string[];
  pattern: string;
}
interface BuiltinDetector {
  type: "builtin";
  name: "edit-before-read" | "consecutive-edit" | "analysis-then-edit";
}
interface LessonDef {
  id: string;
  enabled: boolean;
  failureCount: number;
  detector: ArgsRegexDetector | BuiltinDetector;
  title: string;
  advice: string[];
}

let lessons: LessonDef[] = [];
let lessonsMtimeMs = 0;
const injected = new Set<string>(); // 本会话已注入的 lesson id
const readPaths = new Set<string>(); // 本会话 read 过的路径 (lowercase)
let editStreak = 0; // 距上次 read 的连续 edit/write 次数
let actionStreak = 0; // 本会话累计干活动作数 (bash/edit/write); task 调用后停止计数
let sawTaskCall = false; // 本会话是否用过 task 工具 (用过即视为已履行登记义务, 会话级豁免)
let sessionCwd = ""; // session_start 记录, 查 task-ledger 活跃任务用

/** task-ledger 当前项目是否有活跃任务 (在册任务推进中的 bash 验证等不算裸奔, 不应被硬闸拦) */
function hasActiveTasks(): boolean {
  if (!sessionCwd) return false;
  try {
    const db = new DatabaseSync(path.join(os.homedir(), ".pi", "agent", "ledger", "ledger.db"), { readOnly: true });
    try {
      const slug = path.basename(sessionCwd);
      const proj = db.prepare("SELECT id FROM projects WHERE slug = ?").get(slug) as { id: number } | undefined;
      if (!proj) return false;
      const row = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status = 'active'").get(proj.id) as { n: number } | undefined;
      return (row?.n ?? 0) > 0;
    } finally {
      db.close();
    }
  } catch {
    return false; // 库不存在/损坏 = 无法证明在册, 维持原判定
  }
}
let lastPrompt = ""; // 本 run 的用户开场 prompt (analysis-then-edit 联合检测用)
const turnHits = new Set<string>(); // 本轮命中的 lesson id

function loadLessons(): void {
  try {
    const st = fs.statSync(LESSONS_FILE);
    if (st.mtimeMs === lessonsMtimeMs && lessons.length > 0) return;
    lessonsMtimeMs = st.mtimeMs;
    const raw = JSON.parse(fs.readFileSync(LESSONS_FILE, "utf8")) as { lessons?: LessonDef[] };
    lessons = Array.isArray(raw.lessons) ? raw.lessons : [];
  } catch (e) {
    // 库缺失/损坏 = 显式降级: 不注入不拦截, 但报告出来(不静默吞)
    lessons = [];
    console.error(`[lesson-inject] lessons.json 加载失败, 教训注入停用: ${String(e)}`);
  }
}

function saveLessons(): void {
  fs.writeFileSync(LESSONS_FILE, JSON.stringify({ lessons }, null, 2), "utf8");
  const st = fs.statSync(LESSONS_FILE);
  lessonsMtimeMs = st.mtimeMs;
}

/** 递归收集 args 里所有字符串值。对原始值匹配而非 JSON.stringify —— stringify 会把换行转义成 \\n,
 * 后续字母 n 吞掉 \\b 词边界(sqlplus heredoc 的 CREATE 实测踩坑) */
function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
  return out;
}

/** 分析/问句信号: 任务开场是讨论/分析而非动手指令 */
const ANALYSIS_PROMPT_RE = /(为什么|怎么|如何|什么|是不是|有没有|要不要|哪个|分析|审查|看看|检查|对比|评估|梳理|了解|设计)/;

/** pre=true: tool_call 阶段(本次调用尚未计入 streak); pre=false: tool_execution_start 阶段(已计入) */
function matchLesson(l: LessonDef, toolName: string, args: unknown, pre: boolean): boolean {
  if (l.detector.type === "argsRegex") {
    if (!l.detector.tools.includes(toolName)) return false;
    let re: RegExp;
    try {
      re = new RegExp(l.detector.pattern, "i");
    } catch {
      return false; // 正则本身写错: 该条失效, 不影响其他条
    }
    return collectStrings(args).some((s) => re.test(s));
  }
  if (l.detector.name === "edit-before-read") {
    if (toolName !== "edit" && toolName !== "write") return false;
    const p = String((args as Record<string, unknown>)?.path ?? "");
    if (p === "" || readPaths.has(p.toLowerCase())) return false;
    // write 新建文件无需先读(2026-11-11 修复误报): 仅目标已存在且未读过才命中; edit 一律命中
    if (toolName === "write") {
      try { return fs.existsSync(p); } catch { return false; }
    }
    return true;
  }
  if (l.detector.name === "analysis-then-edit") {
    if (toolName !== "edit" && toolName !== "write") return false;
    return lastPrompt !== "" && ANALYSIS_PROMPT_RE.test(lastPrompt);
  }
  if (l.detector.name === "no-task-ledger") {
    if (!/^(bash|edit|write)$/.test(toolName)) return false;
    return !sawTaskCall && actionStreak >= 3 && !hasActiveTasks();
  }
  // consecutive-edit: 本次为第 3+ 次连续编辑时命中 (pre 阶段本次尚未计入, 故阈值 -1)
  if (toolName !== "edit" && toolName !== "write") return false;
  return pre ? editStreak >= 2 : editStreak >= 3;
}

export default function (pi: ExtensionAPI) {
  // 记录本 run 的用户开场 prompt (analysis-then-edit 联合检测用)
  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") lastPrompt = event.prompt;
  });

  // 会话启动: 重建去重状态(扫描 branch 里已有的注入记录)
  pi.on("session_start", async (_event, ctx) => {
    injected.clear();
    readPaths.clear();
    editStreak = 0;
    actionStreak = 0;
    sawTaskCall = false;
    sessionCwd = String((ctx as { cwd?: string }).cwd ?? "");
    loadLessons();
    try {
      const branch = ctx.sessionManager.getBranch();
      for (const e of branch) {
        if (e.type === "custom_message" && e.customType === CUSTOM_TYPE) {
          const ids = (e.details as { lessonIds?: string[] } | undefined)?.lessonIds;
          if (Array.isArray(ids)) ids.forEach((id) => injected.add(id));
        }
      }
    } catch (e) {
      injected.clear(); // 重建失败 = 宁可重注也不漏注(重复注入成本远低于犯错成本)
      if (ctx.hasUI) ctx.ui.notify(`[lesson-inject] branch 重建失败, 将重注教训: ${String(e)}`, "warn");
    }
  });

  // compaction 后模型上下文里的注入可能被压缩掉: 清空去重集合允许重注
  pi.on("session_compact", async () => {
    injected.clear();
  });

  // 行为采集 + 检测标记
  pi.on("tool_execution_start", async (event) => {
    loadLessons();
    const args = event.args ?? {};
    if (event.toolName === "read") {
      const p = String((args as Record<string, unknown>)?.path ?? "");
      if (p) readPaths.add(p.toLowerCase());
      editStreak = 0;
    } else if (event.toolName === "edit" || event.toolName === "write") {
      editStreak++;
    }
    if (event.toolName === "task") sawTaskCall = true;
    else if (/^(bash|edit|write)$/.test(event.toolName)) actionStreak++;
    for (const l of lessons) {
      if (l.enabled && matchLesson(l, event.toolName, args, false)) turnHits.add(l.id);
    }
  });

  // 软注入: 本轮新命中的教训合并为一条消息, 下一 turn 发给模型
  pi.on("turn_end", async (_event, ctx) => {
    loadLessons();
    const fresh = [...turnHits]
      .filter((id) => !injected.has(id))
      .map((id) => lessons.find((l) => l.id === id && l.enabled))
      .filter((l): l is LessonDef => !!l)
      .slice(0, MAX_INJECT_PER_TURN);
    turnHits.clear();
    if (fresh.length === 0) return undefined;
    const parts = fresh.map((l) => `[教训 ${l.id}] ${l.title}\n${l.advice.join("\n")}`);
    const content = `⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):\n\n${parts.join("\n\n")}`;
    // deliverAs 默认 steer: run 进行中插队进下一个 turn (nextTurn 只在下一个 run 开场生效, 本 run 内无效)
    pi.sendMessage({
      customType: CUSTOM_TYPE,
      content,
      display: true,
      details: { lessonIds: fresh.map((l) => l.id) },
    });
    fresh.forEach((l) => injected.add(l.id));
    if (ctx.hasUI) ctx.ui.notify(`教训注入: ${fresh.map((l) => l.id).join(", ")}`, "info");
    return undefined;
  });

  // 硬拦截层: 被证明软注入无效(失效计数 >= 2)的教训升级为 block
  pi.on("tool_call", async (event) => {
    loadLessons();
    for (const l of lessons) {
      if (!l.enabled || l.failureCount < HARD_BLOCK_THRESHOLD) continue;
      if (matchLesson(l, event.toolName, event.input, true)) {
        return { block: true, reason: `[教训硬闸 ${l.id}] ${l.title}\n${l.advice.join("\n")}` };
      }
    }
    return undefined;
  });

  pi.registerCommand("lesson", {
    description: "错误教训库: 列表 / fail <id>(被纠正后计数+1) / on|off <id>",
    handler: async (argsStr, ctx) => {
      loadLessons();
      const [cmd, id] = argsStr.trim().split(/\s+/);
      const notify = (msg: string) => {
        if (ctx.hasUI) ctx.ui.notify(msg, "info");
      };
      if (!cmd || cmd === "list") {
        const lines = lessons.map(
          (l) =>
            `${l.enabled ? "on " : "off"}  ${l.id}  fail=${l.failureCount}` +
            (l.failureCount >= HARD_BLOCK_THRESHOLD ? "  [硬拦截已启用]" : ""),
        );
        notify(`教训库(${LESSONS_FILE}):\n${lines.join("\n") || "(空)"}`);
        return;
      }
      const l = lessons.find((x) => x.id === id);
      if (!l) {
        notify(`无此教训: ${id}`);
        return;
      }
      if (cmd === "fail") {
        l.failureCount++;
        saveLessons();
        notify(
          `${l.id} fail=${l.failureCount}` +
            (l.failureCount >= HARD_BLOCK_THRESHOLD ? " → 已升级为硬拦截" : "(软注入中, >=2 升级硬拦截)"),
        );
      } else if (cmd === "on" || cmd === "off") {
        l.enabled = cmd === "on";
        saveLessons();
        notify(`${l.id} ${cmd}`);
      } else {
        notify("用法: /lesson [list | fail <id> | on <id> | off <id>]");
      }
    },
  });
}
