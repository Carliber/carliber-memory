/**
 * commands.ts — 命令面(carliber-memory v5 §10.2: 21 → 6; 宿主无关实现 + pi 注册)
 *
 * 用户 2026-12-17: 「你列这么多命令干什么」「vibecoding 工具为什么要让我写教训」「不是完全不看, 而是不应该让我主动发起」
 * → 只留查看类命令(想看时能看); 管理类全部改自动行为: 审批/钉常驻/梳理/噪音标注/教训手写 全删。
 *   /tasks [all]                任务台账
 *   /projects [list|add|rm]     项目注册表
 *   /memory                     一屏: 指纹 + 最近会话衔接 + 待你回应的系统动作
 *   /memory find <关键词>       = recall 五类检索
 *   /memory log [N]             系统动作流水
 *   /worklog [--since N] [--project 名] [--all]   工作日志原料(喂 work-log 技能)
 * DSH/ZCode 宿主直接调下方的 *Text() 纯函数。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { factsForLoad, localTimeOf, diaryRecent, localDateOf } from "./db.ts";
import { listProjects, upsertProject, getTasksDb, resolveProjectId, fmtTasks } from "./task.ts";
import { listActions, pendingActionLines, markActionsShown } from "./actions.ts";
import { recentHandoffs } from "./handoff.ts";
import { searchAll } from "./recall.ts";
import { buildTag } from "./build.ts";

export interface CmdCtx { getSlug: () => string; getCwd: () => string; getSessionKey: () => string | null }
interface Ctx { hasUI: boolean; ui: { notify: (msg: string, level?: string) => void } }

function projLabelOf(pid: number): string {
  const r = getTasksDb().prepare("SELECT slug FROM projects WHERE id=?").get(pid) as { slug: string } | undefined;
  return r?.slug ?? `#${pid}`;
}

export function tasksText(args: string): string {
  return fmtTasks((args ?? "").trim() === "all");
}

/** /projects: list | add <名> [--kind work|personal|infra|misc] [--desc 文本] [--alias a,b] [--path p1,p2] | rm <名> */
export function projectsText(argsStr: string): string {
  const arg = (argsStr ?? "").trim();
  const [cmd, ...rest] = arg.split(/\s+/);
  const body = rest.join(" ");
  if (!arg || arg === "list") {
    const rows = listProjects();
    return rows.length ? rows.map((p) => `${p.slug} [${p.kind}]${p.description ? ` — ${p.description.slice(0, 50)}` : ""}${p.aliases.length ? ` (别名: ${p.aliases.join(", ")})` : ""} · ${p.paths.length} 路径`).join("\n") : "无项目";
  }
  if (cmd === "rm") {
    const name = rest[0];
    const t = getTasksDb();
    const row = name ? t.prepare("SELECT id FROM projects WHERE slug=?").get(name) as { id: number } | undefined : undefined;
    if (!row || !name) return `无项目 ${name ?? ""}`;
    const n = (t.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id=?").get(row.id) as { c: number }).c;
    if (n > 0) return `${name} 还有 ${n} 条任务, 先 task move/cancel 清空再 rm`;
    t.prepare("DELETE FROM sessions WHERE project_id=?").run(row.id);
    t.prepare("DELETE FROM projects WHERE id=?").run(row.id);
    return `已删项目 ${name}(0 任务)`;
  }
  if (cmd !== "add") return "用法: /projects [list | add <名> [--kind] [--desc] [--alias] [--path] | rm <名>]";
  const name = rest[0];
  const kind = body.match(/--kind\s+(\w+)/)?.[1];
  if (kind && !["work", "personal", "infra", "misc"].includes(kind)) return "--kind 须为 work|personal|infra|misc";
  const desc = body.match(/--desc\s+("[^"]*"|[^-][^\s]*(?:\s+(?!-)[^\s]+)*)/)?.[1]?.replace(/^"|"$/g, "") ?? null;
  const aliases = body.match(/--alias\s+(\S+)/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
  const paths = body.match(/--path\s+(\S+)/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
  if (!name || !/^[\w.-]+$/.test(name)) return `项目名只允许字母数字 _ - . : ${name ?? ""}`;
  const existed = !!getTasksDb().prepare("SELECT id FROM projects WHERE slug=?").get(name);
  upsertProject(name, { kind: kind ?? undefined, description: desc ?? undefined, aliases: aliases ?? undefined, paths: paths ?? undefined });
  return `${existed ? "已更新" : "已注册"}项目 ${name}${kind ? ` [${kind}]` : ""}${desc ? ` — ${desc.slice(0, 40)}` : ""}${aliases ? ` 别名:${aliases.join(",")}` : ""}${paths ? ` 路径:${paths.length}条` : ""}`;
}

/** /memory: 一屏 | find <关键词> | log [N] */
export function memoryText(argsStr: string, c: CmdCtx): string {
  const arg = (argsStr ?? "").trim();
  const [cmd, ...rest] = arg.split(/\s+/);
  const body = rest.join(" ");
  const slug = c.getSlug();
  if (cmd === "find") return body ? searchAll(body, { scope: slug, cwd: c.getCwd() }) : "用法: /memory find <关键词>";
  if (cmd === "log") {
    const n = Number(rest[0]) || 20;
    const rows = listActions(Math.min(n, 200));
    return rows.length ? rows.map((r) => `${localTimeOf(r.ts)} [${r.scope || "全局"}] ${r.text}`).join("\n") : "(系统还没做过需要让你知道的动作)";
  }
  const lines: string[] = [`[${buildTag()}]`];
  const hand = recentHandoffs(c.getCwd(), c.getSessionKey(), 3);
  if (hand.text) lines.push(hand.text.replace("[最近会话衔接 — 同目录, 新到旧; 细节用 recall]", "【最近会话】"));
  const facts = factsForLoad(slug);
  lines.push(`【本项目记忆】${facts.filter((f) => f.scope !== "global").length} 条(全局 ${facts.filter((f) => f.scope === "global").length} 条) — 查具体: /memory find <关键词>`);
  const pend = pendingActionLines(slug, 20);
  markActionsShown(pend.ids); // 用户主动看过就不再推
  lines.push(pend.lines.length ? `【自上次以来系统做了】\n${pend.lines.map((l) => `- ${l}`).join("\n")}` : "【系统动作】无新动作");
  const today = localDateOf(new Date().toISOString());
  lines.push(`【今天日记】${diaryRecent(1, null).filter((d) => d.local_date === today).length} 条`);
  return lines.join("\n");
}

/** /worklog: kind=work 项目的日记 = 周报/月报原料。--since N 天(默认 7) --project 名 --all(含非 work) */
export function worklogText(argsStr: string): string {
  const arg = argsStr ?? "";
  const days = Number(arg.match(/--since\s+(\d+)/)?.[1]) || 7;
  const pm = arg.match(/--project\s+(\S+)/);
  const only = pm ? resolveProjectId(pm[1]) : null;
  const works = new Set(listProjects().filter((p) => p.kind === "work" || /--all/.test(arg)).map((p) => p.id));
  const rows = diaryRecent(days, only).filter((d) => d.project_id != null && works.has(d.project_id));
  if (!rows.length) return `(近 ${days} 天无工作项目日记; 项目 kind 须为 work: /projects add <名> --kind work)`;
  const byProj = new Map<number, typeof rows>();
  for (const d of rows) {
    if (!byProj.has(d.project_id!)) byProj.set(d.project_id!, []);
    byProj.get(d.project_id!).push(d);
  }
  const out = [`工作日志 近 ${days} 天 (${rows.length} 条, 工时 ${rows.reduce((s, d) => s + (d.minutes ?? 0), 0)}min)`];
  for (const [pid, list] of byProj) {
    out.push(`\n## ${projLabelOf(pid)}`);
    const byDay = new Map<string, typeof rows>();
    for (const d of list) {
      if (!byDay.has(d.local_date)) byDay.set(d.local_date, []);
      byDay.get(d.local_date)!.push(d);
    }
    for (const [day, dl] of byDay) out.push(`${day}: ` + dl.map((d) => `${d.title}${d.outcome ? `(${d.outcome})` : ""}${d.minutes ? `[${d.minutes}m]` : ""}`).join("; "));
  }
  return out.join("\n");
}

/** pi 注册(DSH/ZCode 用上面的纯函数自行包装) */
export function registerMemoryCommands(pi: ExtensionAPI, c: CmdCtx): void {
  const wrap = (fn: (args: string) => string) => async (args: string | undefined, ctx: unknown) => {
    const ui = (ctx as unknown as Ctx).ui;
    if ((ctx as unknown as Ctx).hasUI) ui.notify(fn(args ?? ""), "info");
  };
  pi.registerCommand("tasks", { description: "carliber-memory: 任务台账(/tasks [all])", handler: wrap(tasksText) });
  pi.registerCommand("projects", { description: "carliber-memory: 项目注册表(/projects [list | add … | rm 名])", handler: wrap(projectsText) });
  pi.registerCommand("memory", { description: "carliber-memory: /memory(一屏) | find <关键词> | log [N]", handler: wrap((a) => memoryText(a, c)) });
  pi.registerCommand("worklog", { description: "carliber-memory: 工作日志原料(/worklog [--since N] [--project 名] [--all])", handler: wrap(worklogText) });
}
