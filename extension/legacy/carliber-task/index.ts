/**
 * carliber-task 扩展 — 项目/会话/任务三层台账 (原 task-ledger, 2026-11-20 重构更名)
 * 设计见同目录 DESIGN.md
 *
 * - session_start: 开账(项目/会话)+ 崩溃兜底 + widget 初始化
 * - session_shutdown: spawn settle.mjs 后台结账(LLM 一句话 summary + ended_at)
 * - before_agent_start: 活跃任务注入 system prompt sections(缓存友好, 不累积消息)
 *   (段名沿用 <task-ledger> 标签: lesson-inject 教训文本引用该段名, 改名会失配)
 * - session_tree: 分支对账提示(轻量吸收 pi todo 的分支感知; 库真源不回滚)
 * - task 工具 / /tasks /sessions /projects 命令
 * - setWidget: 输入框上方常驻「项目 · N tasks · 最新任务」
 */
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  getDb, ensureProject, openSession, settleStaleSessions,
  listTasks, getTask, addTask, touchTask, joinTask, now, sessionCurrentTasks,
} from "./db.ts";

const SETTLE_SCRIPT = join(dirname(new URL(import.meta.url).pathname), "settle.mjs");

interface Ctx {
  cwd: string;
  mode: string;
  hasUI: boolean;
  ui: {
    setWidget: (name: string, lines: string[] | undefined) => void;
    notify: (msg: string, level?: string) => void;
  };
  sessionManager: { getSessionFile: () => string | null };
}

/** 当前会话状态(扩展内存,每会话独立实例) */
let sessionKey: string | null = null;
let projectId: number | null = null;
let projectSlug = "";
let curTaskIds = new Set<number>(); // 本会话正在做的任务集合(可同时多个,会话维度)
let tasksDirty = true; // task 变更后置脏,下次注入/渲染前重查

interface Step { text: string; done: boolean }

function parseSteps(raw: string | null): Step[] {
  try { return JSON.parse(raw || "[]") as Step[]; } catch { return []; }
}

/** widget/注入用: 本会话全部当前任务 + 各自完整步骤清单(划掉标 [x] 保留);
 *  同目录两会话各自接手各自的任务,互不干扰 */
function currentTaskLines(): string[] {
  const out: string[] = [];
  for (const id of [...curTaskIds].sort((a, b) => a - b)) {
    const t = getTask(id);
    if (!t || t.status !== "active") { curTaskIds.delete(id); continue; }
    const steps = parseSteps(t.steps);
    out.push(`▣ T${t.id} ${t.title}`, ...steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`));
  }
  return out;
}

function refreshWidget(ctx: Ctx): void {
  if (!ctx.hasUI) return;
  const lines = currentTaskLines();
  const rows = projectId != null ? listTasks(projectId) : [];
  // 下一个任务: 仅本会话挂的任务中,除最近操作(正在做)外的下一个;不显示项目未接手任务
  const mine = [...curTaskIds].map(getTask).filter((t): t is NonNullable<typeof t> => !!t && t.status === "active");
  const doing = mine.reduce((a, b) => (a && a.updated_at && (!b.updated_at || a.updated_at >= b.updated_at) ? a : b), mine[0]);
  const next = mine.filter((t) => t.id !== doing?.id).sort((a, b) => a.id - b.id)[0];
  const stat = `◇ 会话 ${mine.length} 任务 · 项目 ${rows.length} 任务 · 下一个: ${next ? `T${next.id} ${next.title}` : "无"}`;
  ctx.ui.setWidget("carliber-task", [...(lines.length ? lines : [`▣ ${projectSlug} · 无任务`]), stat]);
}

/** 注入 system prompt section: 项目任务列表(模型对齐目标用);
 *  widget 只显当前任务是界面简洁诉求,注入仍给项目全景防漏 */
function injectSection(event: { systemPromptOptions: { sections: Record<string, string> } }): void {
  if (projectId == null) return;
  const rows = listTasks(projectId);
  if (!rows.length) {
    event.systemPromptOptions.sections["task-ledger"] =
      `<task-ledger>\n当前项目无活跃任务。非琐碎任务(≥3步或改2+文件)动手前用 task add 建任务: 一次性拆步骤(每步原子, ≤9 步,超出拆多任务), 逐步 task step 划掉, 全划完自动归档。`;
    return;
  }
  const fmt = rows
    .map((t) => {
      const cur = curTaskIds.has(t.id) ? " ←本会话当前" : "";
      const steps = parseSteps(t.steps);
      return `▣ T${t.id} ${t.title}${cur}${steps.length ? "\n" + steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n") : ""}`;
    })
    .join("\n");
  event.systemPromptOptions.sections["task-ledger"] =
    `<task-ledger 本项目活跃任务 — 对齐目标勿偏移; 变更用 task 工具(接手用 continue)>\n${fmt}`;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    const file = c.sessionManager.getSessionFile();
    if (!file) return; // ephemeral(pi -p --no-session)不记账
    sessionKey = basename(file).replace(/\.jsonl$/, "");
    projectSlug = basename(c.cwd);
    projectId = ensureProject(c.cwd, projectSlug);
    openSession(sessionKey, projectId);
    // 恢复本会话接手且仍活跃的任务(resume 场景,可多个)
    curTaskIds = new Set(sessionCurrentTasks(sessionKey));
    const settled = settleStaleSessions(sessionKey);
    if (settled.length && c.hasUI) {
      c.ui.notify(`carliber-task: 补记 ${settled.length} 个异常结束会话`, "info");
    }
    tasksDirty = true;
    refreshWidget(c);
  });

  pi.on("before_agent_start", async (event) => {
    if (!tasksDirty) return;
    injectSection(event as never);
    tasksDirty = false;
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    if (!sessionKey) return;
    const file = c.sessionManager.getSessionFile();
    if (!file) return;
    // 后台结账: 独立 node 进程拨 glm-5.3-flash 生成一句话 summary + ended_at
    const child = spawn(process.execPath, [SETTLE_SCRIPT, sessionKey, file], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  });

  pi.on("agent_settled", async (_event, ctx) => {
    refreshWidget(ctx as unknown as Ctx);
  });

  // 分支对账(轻量吸收 pi todo 的分支感知): /tree 切分支时, 台账库是跨会话真源、
  // 不会随分支回滚 — branch 前划掉的步骤在目标分支上可能已“虚划”。只提示不回滚,
  // 避免与多会话并发写打架; 由模型/用户用 task list 对账。
  pi.on("session_tree", async (_event, ctx) => {
    const c = ctx as unknown as Ctx;
    const affected = [...curTaskIds].map(getTask).filter((t): t is NonNullable<typeof t> =>
      !!t && t.status === "active" && parseSteps(t.steps).some((s) => s.done));
    if (affected.length && c.hasUI) {
      c.ui.notify(
        `carliber-task: 会话已分支, 台账不回滚 — ${affected.length} 个在办任务有已划步骤(${affected.map((t) => `T${t.id}`).join(", ")}), 分支上若不成立请用 task update/step 对账`,
        "warn",
      );
    }
  });

  // ---- task 工具 ----
  pi.registerTool({
    name: "task",
    label: "Task Ledger",
    description:
      "管理项目级任务台账(跨会话持久)。任务=checklist:建任务时步骤一次性生成,逐步划掉,全部划掉自动关闭。action: add(title,goal,steps) 新建(步骤一次性拆到原子) | continue(id) 当前会话接手 | step(id,n) 划掉第 n 步 | update(id,title,goal) | done(id) 完成归档(步骤须全划完) | list",
    parameters: Type.Object({
      action: StringEnum(["add", "continue", "step", "update", "done", "list"] as const, { description: "动作" }),
      title: Type.Optional(Type.String({ description: "add/update: 任务标题" })),
      goal: Type.Optional(Type.String({ description: "add/update: 目标/完成标准" })),
      steps: Type.Optional(Type.Array(Type.String(), { description: "add: 步骤清单,一次性拆到原子(不可再拆的小步)" })),
      id: Type.Optional(Type.Number({ description: "任务 ID(T 后的数字)" })),
      stepDone: Type.Optional(Type.Number({ description: "step: 划掉第 N 步" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = ctx as unknown as Ctx;
      if (projectId == null || sessionKey == null) {
        return { content: [{ type: "text", text: "Error: 台账未初始化(ephemeral 会话)" }], details: {} };
      }
      let text: string;
      switch (params.action) {
        case "add": {
          if (!params.title) { text = "Error: title required"; break; }
          const steps = params.steps ?? [];
          if (steps.length > 9) {
            text = `Error: 步骤 ${steps.length} 个超过上限 9(widget 显示限行)。拆分为多个任务,每个任务步骤拆到原子且 ≤9 步`;
            break;
          }
          const id = addTask(projectId, params.title, params.goal ?? null, sessionKey, steps);
          curTaskIds.add(id); // 建即接手(会话维度)
          text = `已创建并接手 T${id}: ${params.title}${steps.length ? ` (${steps.length} 步)` : ""}`;
          break;
        }
        case "continue": {
          const t = params.id != null ? getTask(params.id) : undefined;
          if (!t || t.status !== "active") { text = `Error: T${params.id} 不存在或已完成`; break; }
          joinTask(t.id, sessionKey);
          touchTask(t.id);
          curTaskIds.add(t.id); // 本会话接手(可与已有任务并存)
          text = `当前会话已接手 T${t.id}: ${t.title}`;
          break;
        }
        case "step": {
          const t = params.id != null ? getTask(params.id) : undefined;
          if (!t || t.status !== "active") { text = `Error: T${params.id} 不存在或已完成`; break; }
          const steps = parseSteps(t.steps);
          if (params.stepDone == null || !steps[params.stepDone - 1]) { text = `Error: stepDone required (1-${steps.length})`; break; }
          if (steps[params.stepDone - 1].done) { text = `第 ${params.stepDone} 步已划掉`; break; }
          steps[params.stepDone - 1].done = true;
          getDb().prepare("UPDATE tasks SET steps = ? WHERE id = ?").run(JSON.stringify(steps), t.id);
          touchTask(t.id);
          const pending = steps.filter((s) => !s.done);
          if (!pending.length) {
            getDb().prepare("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?").run(now(), t.id);
            curTaskIds.delete(t.id);
            text = `T${t.id} 步骤全部划完,任务自动关闭归档`;
          } else {
            text = `T${t.id} 清单:\n${steps.map((s) => `${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n")}`;
          }
          break;
        }
        case "update": {
          const t = params.id != null ? getTask(params.id) : undefined;
          if (!t) { text = `Error: T${params.id} 不存在`; break; }
          getDb()
            .prepare("UPDATE tasks SET title = ?, goal = ? WHERE id = ?")
            .run(params.title ?? t.title, params.goal ?? t.goal, t.id);
          touchTask(t.id);
          text = `T${t.id} 已更新`;
          break;
        }
        case "done": {
          const t = params.id != null ? getTask(params.id) : undefined;
          if (!t) { text = `Error: T${params.id} 不存在`; break; }
          const pending = parseSteps(t.steps).filter((s) => !s.done);
          if (pending.length) {
            text = `Error: T${t.id} 还有 ${pending.length} 步未划掉:\n${pending.map((s) => `  [ ] ${s.text}`).join("\n")}`;
            break;
          }
          getDb().prepare("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ?").run(now(), t.id);
          curTaskIds.delete(t.id); // 归档即移出本会话当前集
          text = `T${t.id}「${t.title}」已完成归档`;
          break;
        }
        default: {
          const rows = listTasks(projectId, false);
          text = rows.length
            ? rows.map((t) => {
                const steps = parseSteps(t.steps);
                return `▣ T${t.id} ${t.title}${steps.length ? "\n" + steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n") : ""}`;
              }).join("\n")
            : "无活跃任务";
        }
      }
      tasksDirty = true;
      refreshWidget(c);
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  // ---- 用户命令 ----
  const fmtTasks = (all: boolean): string => {
    if (projectId == null) return "台账未初始化";
    const rows = listTasks(projectId, all);
    if (!rows.length) return all ? "无任务" : "无活跃任务";
    return rows
      .map((t) => {
        const steps = parseSteps(t.steps);
        const head = `${t.status === "done" ? "✔" : "▣"} T${t.id} ${t.title}${t.goal ? `\n    目标: ${t.goal}` : ""}`;
        return head + (steps.length ? "\n" + steps.map((s) => `  ${s.done ? "[x]" : "[ ]"} ${s.text}`).join("\n") : "");
      })
      .join("\n");
  };

  pi.registerCommand("tasks", {
    description: "carliber-task: 任务台账(/tasks [all])",
    handler: async (args, ctx) => {
      const c = ctx as unknown as Ctx;
      c.ui.notify(fmtTasks((args ?? "").trim() === "all"), "info");
    },
  });

  pi.registerCommand("sessions", {
    description: "carliber-task: 会话台账",
    handler: async (_args, ctx) => {
      const c = ctx as unknown as Ctx;
      if (projectId == null) return void c.ui.notify("台账未初始化", "info");
      const rows = getDb()
        .prepare("SELECT session_key, summary, started_at, ended_at FROM sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT 20")
        .all(projectId) as { session_key: string; summary: string | null; started_at: string; ended_at: string | null }[];
      c.ui.notify(
        rows.length
          ? rows.map((r) => `[${r.started_at.slice(5, 16)}→${r.ended_at?.slice(11, 16) ?? "…"}] ${r.summary ?? "(未结账)"}`).join("\n")
          : "无会话记录",
        "info",
      );
    },
  });

  pi.registerCommand("projects", {
    description: "carliber-task: 项目台账",
    handler: async (_args, ctx) => {
      const c = ctx as unknown as Ctx;
      const rows = getDb()
        .prepare("SELECT slug, name, cwd, last_active_at FROM projects ORDER BY last_active_at DESC")
        .all() as { slug: string; name: string | null; cwd: string; last_active_at: string | null }[];
      c.ui.notify(rows.map((r) => `${r.slug} — ${r.cwd} (${r.last_active_at?.slice(0, 16) ?? "?"})`).join("\n") || "无项目", "info");
    },
  });
}
