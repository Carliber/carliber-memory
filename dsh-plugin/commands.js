/**
 * dsh-plugin/commands.js — 4 个查看类命令 DSH 注册(v6; 文本实现走 extension/core/texts.ts)
 */
import { tasksText, projectsText, memoryText, worklogText } from "../extension/core/texts.ts";
import { listContextNotes, clearContextNotes } from "../extension/core/context.ts";
import { getSt, sessions } from "./state.js";

function stOf(invocation) {
  if (invocation?.agent?.session) return getSt(invocation.agent);
  return [...sessions.values()].pop();
}

export function registerCommands(ctx) {
  const reg = (name, description, hint, fn) => ctx.commands.register({
    name, description, input: { hint },
    handler: async (inv) => {
      const st = stOf(inv);
      return { kind: "success", text: fn(String(inv?.rawInput ?? "").trim(), st) };
    },
  });
  reg("tasks", "carliber-memory: 任务台账(/tasks [all])", "[all]", (a, st) => tasksText(a, st?.key));
  reg("projects", "carliber-memory: 项目注册表(/projects [list | add … | rm 名])", "list | add … | rm 名", (a) => projectsText(a));
  reg("memory", "carliber-memory: /memory(一屏) | find <关键词> | log [N]", "(一屏) | find <关键词> | log [N]", (a, st) =>
    memoryText(a, { getKey: () => st?.key ?? "", getCwd: () => st?.cwd ?? process.cwd(), getScope: () => st?.scope ?? "none" }));
  reg("worklog", "carliber-memory: 工作日志原料(/worklog [--since N] [--project 名] [--all])", "[--since N] [--project 名] [--all]", (a) => worklogText(a));
  reg("context", "carliber-memory: 会话上下文(/context [list|clear])", "[list|clear]", (a, st) => {
    if (a === "clear") return `已清空本会话重要内容 (${clearContextNotes(st?.key ?? "")} 条)`;
    const notes = listContextNotes(st?.key ?? "");
    if (!notes.length) return "本会话暂无已保存的重要内容";
    return `本会话已保存重要内容 ${notes.length} 条:\n${notes.map((n, i) => `${i + 1}. (${n.id}) ${n.text.split("\n")[0].slice(0, 80)}`).join("\n")}`;
  });
}
