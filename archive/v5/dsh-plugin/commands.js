/**
 * commands.js — /memory /tasks /projects /worklog(pi commands.ts 同源; v5: 21 → 4, 实现走共享层纯函数)
 * DSH 命令契约: handler 返回 {kind:'success',text} | {kind:'error',text}, 文本只进 UI 不进模型上下文
 */
import { tasksText, projectsText, memoryText, worklogText } from "../extension/commands.ts";
import { bind, bindSt, sessions } from "./state.js";

function stOf(invocation) {
  if (invocation.agent?.session) return bind(invocation.agent);
  const last = [...sessions.values()].pop();
  return bindSt(last);
}
const ctxOf = (st) => ({ getSlug: () => st?.slug ?? "", getCwd: () => st?.cwd ?? "", getSessionKey: () => st?.key ?? null });

export function registerCommands(ctx) {
  const reg = (name, description, hint, fn) => ctx.commands.register({
    name, description, input: { hint },
    handler: async (inv) => { const st = stOf(inv); return { kind: "success", text: fn((inv.rawInput ?? "").trim(), st) }; },
  });
  reg("tasks", "carliber-memory: 任务台账(/tasks [all])", "[all]", (a) => tasksText(a));
  reg("projects", "carliber-memory: 项目注册表(/projects [list | add … | rm 名])", "list | add … | rm 名", (a) => projectsText(a));
  reg("memory", "carliber-memory: /memory(一屏) | find <关键词> | log [N]", "(一屏) | find <关键词> | log [N]", (a, st) => memoryText(a, ctxOf(st)));
  reg("worklog", "carliber-memory: 工作日志原料(/worklog [--since N] [--project 名] [--all])", "[--since N] [--project 名] [--all]", (a) => worklogText(a));
}
