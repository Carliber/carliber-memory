/**
 * texts.ts — 5 个查看类命令的纯函数 (v6 §11.5): /tasks /projects /memory /worklog /context + pi 注册
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildTag, localTime } from "./base.ts";
import { findProjectByName, listProjects, PROJECT_KINDS, PROJECT_SLUG_RE, removeProject, upsertProject } from "./scope.ts";
import { diaryRecent, diaryTodayCount, factsBudgeted } from "./facts.ts";
import { listActions, markActionsShown, pendingActionLines } from "./actions.ts";
import { recentHandoffs, buildHandoffText } from "./handoff.ts";
import { searchAll } from "./recall.ts";
import { fmtTasks } from "./tasks.ts";
import { clearContextNotes, compactTier, listContextNotes } from "./context.ts";
import { todayModelUsage } from "./messages.ts";

export interface CmdCtx { getKey: () => string; getCwd: () => string; getScope: () => string; openPanel?: (ctx: unknown) => Promise<void> }

export function tasksText(args: string, key?: string): string {
  return fmtTasks((args ?? "").trim() === "all", key);
}

export function projectsText(argsStr: string): string {
  const arg = (argsStr ?? "").trim();
  if (!arg || arg === "list") {
    const rows = listProjects();
    if (!rows.length) return "无项目";
    return rows.map((p) => {
      const others = p.names.filter((n) => n !== p.slug);
      return `${p.slug} [${p.kind}]${p.description ? ` — ${p.description.slice(0, 50)}` : ""}${others.length ? ` (又名: ${others.join(", ")})` : ""}${p.repo ? ` · repo:${p.repo}` : ""} · ${p.paths.length} 路径`;
    }).join("\n");
  }
  const [cmd, ...rest] = arg.split(/\s+/);
  const body = rest.join(" ");
  if (cmd === "rm") {
    const name = rest[0];
    if (!name) return "用法: /projects rm <名>";
    const r = removeProject(name);
    return r.ok ? `已删项目 ${name}(0 任务)` : r.error;
  }
  if (cmd !== "add") return "用法: /projects [list | add <名> [--kind] [--desc] [--alias] [--path] | rm <名>]";
  const name = rest[0];
  const kind = body.match(/--kind\s+(\w+)/)?.[1];
  if (kind && !PROJECT_KINDS.includes(kind)) return "--kind 须为 work|personal|infra|misc";
  if (!name || !PROJECT_SLUG_RE.test(name)) return `项目名只允许字母(含中文)/数字/_.-: ${name ?? ""}`;
  const desc = body.match(/--desc\s+("[^"]*"|[^-][^\s]*(?:\s+(?!-)[^\s]+)*)/)?.[1]?.replace(/^"|"$/g, "") ?? null;
  const aliases = (body.match(/--(?:alias|names)\s+(\S+)/)?.[1] ?? null)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
  const paths = body.match(/--path\s+(\S+)/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
  const repo = body.match(/--repo\s+(\S+)/)?.[1] ?? null;
  const existed = listProjects().some((p) => p.slug === name);
  upsertProject(name, { kind: kind ?? undefined, description: desc ?? undefined, names: aliases ?? undefined, paths: paths ?? undefined, repo: repo ?? undefined });
  return `${existed ? "已更新" : "已注册"}项目 ${name}${kind ? ` [${kind}]` : ""}${desc ? ` — ${desc.slice(0, 40)}` : ""}${aliases ? ` 又名:${aliases.join(",")}` : ""}${paths ? ` 路径:${paths.length}条` : ""}`;
}

export function memoryText(argsStr: string, ctx: CmdCtx): string {
  const arg = (argsStr ?? "").trim();
  const [cmd, ...rest] = arg.split(/\s+/);
  const body = rest.join(" ");
  const scope = ctx.getScope() || "none";
  if (cmd === "find") return body ? searchAll(body, { scope }) : "用法: /memory find <关键词>";
  if (cmd === "log") {
    const n = Number(rest[0]) || 20;
    const rows = listActions(Math.min(n, 200));
    return rows.length ? rows.map((r) => `${localTime(r.ts)} [${r.scope || "全局"}] ${r.text}`).join("\n") : "(系统还没做过需要让你知道的动作)";
  }
  const lines: string[] = [`[${buildTag()}]`];
  const hand = buildHandoffText({ cwd: ctx.getCwd(), scope, excludeKey: ctx.getKey() });
  if (hand.text) lines.push(hand.text.replace(/^\[项目任务衔接[^\]]*\]/, "【项目任务】").replace(/^\[最近会话衔接[^\]]*\]/, "【最近会话】"));
  const facts = factsBudgeted(scope, 100000);
  lines.push(`【本项目记忆】${facts.list.filter((f) => f.scope !== "global").length} 条(全局 ${facts.list.filter((f) => f.scope === "global").length} 条) — 查具体: /memory find <关键词>`);
  const pend = pendingActionLines(scope, 20);
  markActionsShown(pend.ids); // 用户主动看过就不再推
  lines.push(pend.lines.length ? `【自上次以来系统做了】\n${pend.lines.map((l) => `- ${l}`).join("\n")}` : "【系统动作】无新动作");
  lines.push(`【今天日记】${diaryTodayCount()} 条`);
  const mu = todayModelUsage();
  if (mu.length) lines.push(`【今日模型】${mu.map((x) => `${x.model}×${x.n}`).join(" ")}`);
  return lines.join("\n");
}

export function worklogText(argsStr: string): string {
  const arg = argsStr ?? "";
  const days = Number(arg.match(/--since\s+(\d+)/)?.[1]) || 7;
  const pm = arg.match(/--project\s+(\S+)/);
  let onlyPid: number | null = null;
  if (pm) {
    const p = findProjectByName(pm[1]);
    if (!p) return `无项目 ${pm[1]}`;
    onlyPid = p.id;
  }
  const includeAll = /--all/.test(arg);
  const works = new Set(listProjects().filter((p) => includeAll || p.kind === "work").map((p) => p.id));
  const rows = diaryRecent(days, onlyPid).filter((d) => d.project_id != null && works.has(d.project_id));
  if (!rows.length) return `(近 ${days} 天无工作项目日记; 项目 kind 须为 work: /projects add <名> --kind work)`;
  const byProj = new Map<number, typeof rows>();
  for (const d of rows) {
    if (!byProj.has(d.project_id!)) byProj.set(d.project_id!, []);
    byProj.get(d.project_id!)!.push(d);
  }
  const totalMin = rows.reduce((s, d) => s + (d.minutes ?? 0), 0);
  const out: string[] = [`工作日志 近 ${days} 天 (${rows.length} 条, 工时 ${totalMin}min)`];
  for (const [pid, list] of byProj) {
    out.push(`\n## ${findProjectById(pid)?.slug ?? `#${pid}`}`);
    const byDay = new Map<string, typeof rows>();
    for (const d of list) {
      if (!byDay.has(d.local_date)) byDay.set(d.local_date, []);
      byDay.get(d.local_date)!.push(d);
    }
    for (const [day, dl] of byDay) {
      out.push(`${day}: ${dl.map((d) => `${d.title}${d.outcome ? `(${d.outcome})` : ""}${d.minutes ? `[${d.minutes}m]` : ""}`).join("; ")}`);
    }
  }
  return out.join("\n");
}

function findProjectById(id: number) {
  return listProjects().find((p) => p.id === id);
}

/** pi 命令注册(5 个查看类) */
export function registerMemoryCommands(pi: ExtensionAPI, c: CmdCtx): void {
  const wrap = (fn: (args: string) => string) => async (args: string | undefined, ctx: unknown) => {
    const ui = (ctx as unknown as { ui?: { notify?: (msg: string, level?: string) => void } }).ui;
    ui?.notify?.(fn(args ?? ""), "info");
  };
  pi.registerCommand("tasks", {
    description: "carliber-memory: 任务台账(/tasks 面板: j/k 选 · h/l 展开折叠 · 回车 划步 | /tasks all 全部文本)",
    handler: async (args: string | undefined, ctx: unknown) => {
      const a = (args ?? "").trim();
      if (!a && c.openPanel) { await c.openPanel(ctx); return; }
      const ui = (ctx as unknown as { ui?: { notify?: (msg: string, level?: string) => void } }).ui;
      ui?.notify?.(tasksText(a, c.getKey()), "info");
    },
  });
  pi.registerCommand("projects", { description: "carliber-memory: 项目注册表(/projects [list | add … | rm 名])", handler: wrap(projectsText) });
  pi.registerCommand("memory", { description: "carliber-memory: /memory(一屏) | find <关键词> | log [N]", handler: wrap((a) => memoryText(a, c)) });
  pi.registerCommand("worklog", { description: "carliber-memory: 工作日志原料(/worklog [--since N] [--project 名] [--all])", handler: wrap(worklogText) });
  pi.registerCommand("context", {
    description: "carliber-memory: 会话上下文(/context [list|clear])",
    handler: async (args: string | undefined, ctx: unknown) => {
      const cc = ctx as unknown as {
        ui?: { notify?: (msg: string, level?: string) => void };
        getContextUsage?: () => { tokens?: number | null; contextWindow?: number | null } | undefined;
      };
      let usage: { tokens: number | null; window: number | null } = { tokens: null, window: null };
      try {
        const u = cc?.getContextUsage?.();
        if (u) usage = { tokens: u.tokens ?? null, window: u.contextWindow ?? null };
      } catch { /* 取不到用未知 */ }
      cc?.ui?.notify?.(contextText(args ?? "", c, usage), "info");
    },
  });
}

export function contextText(argsStr: string, ctx: CmdCtx, usage?: { tokens: number | null; window: number | null }): string {
  const arg = (argsStr ?? "").trim();
  const [cmd] = arg.split(/\s+/);
  const fmt = (n: number | null) => (n == null ? "?" : `${Math.round(n / 1000)}k`);
  if (!cmd || cmd === "list") {
    const notes = listContextNotes(ctx.getKey());
    const tier = compactTier(usage?.tokens ?? null);
    const lines = [`上下文占用: ${fmt(usage?.tokens ?? null)} / 窗口 ${fmt(usage?.window ?? null)}${tier ? ` — ${tier}` : ""}`];
    if (!notes.length) { lines.push("本会话暂无已保存的重要内容"); return lines.join("\n"); }
    lines.push(`本会话已保存重要内容 ${notes.length} 条:`);
    notes.forEach((n, i) => lines.push(`${i + 1}. (${n.id}) ${n.text.split("\n")[0].slice(0, 80)}`));
    return lines.join("\n");
  }
  if (cmd === "clear") return `已清空本会话重要内容 (${clearContextNotes(ctx.getKey())} 条)`;
  return "用法: /context [list|clear]";
}
