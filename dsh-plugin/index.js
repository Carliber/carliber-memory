/**
 * carliber-memory DSH 插件 — Agent 认知存储(教训/事实/日记/任务台账三库)的 DeepSeek Harness 移植
 *
 * 真源: 本仓库 extension/(与 pi 扩展共用同一套内核与同一份数据 ~/.local/state/carliber-memory/)
 * 事件映射: pi session_start→agent/created | tool_call+tool_execution_start→tools/pre-execute |
 *   tool_execution_end(bash 退出码)→tools/result | turn_end×2+agent_end→session/event turn/end |
 *   before_agent_start(system section)→agent.ctx.systemPrompt.section | 压缩→compaction/start|end |
 *   session_shutdown(结账)→agent/disposed
 */
import * as DB from "../extension/db.ts";
import * as DET from "../extension/detector.ts";
import * as TL from "../extension/task.ts";
import {
  sessions, initMessageFactory, getSt, bind, initSession, disposeSession,
  buildOpenSection, pushAction, extractExitCode, onTurnEnd, onCompactionStart, onCompactionEnd,
} from "./state.js";
import { registerTools } from "./tools.js";
import { registerCommands } from "./commands.js";

export const name = "carliber-memory";
export const inject = ["tools", "systemPrompt", "commands"];

export async function apply(ctx) {
  await initMessageFactory();

  // ---- 会话生命周期 ----
  ctx.on("agent/created", ({ agent }) => {
    try { initSession(agent); } catch { /* 开账失败不阻断会话 */ }
    // 装载段+台账段: agent-scoped section(文本按该 agent 的会话取数, disposal 自动卸下)
    const st = getSt(agent);
    const dispose = agent.ctx.effect(() => {
      agent.ctx.systemPrompt.section({
        name: "carliber-memory",
        order: 8500,
        interpolate: false,
        text: () => { try { return buildOpenSection(st); } catch { return ""; } },
      });
      agent.ctx.systemPrompt.section({
        name: "task-ledger",
        order: 8501,
        interpolate: false,
        text: () => { try { return DET_taskLedgerSection(); } catch { return ""; } },
      });
      return () => {};
    });
    ctx.effect(() => dispose); // 插件卸载时一并撤(practices: 双 owner 纪律)
  });

  ctx.on("agent/disposed", ({ agent }) => {
    try { disposeSession(agent); } catch { /* 结账失败不阻断卸载 */ }
  });

  // ---- 工具前: L6 硬闸 + 行为采集 + 规则段匹配(pi tool_call + tool_execution_start) ----
  ctx.on("tools/pre-execute", async (exec, next) => {
    const decision = await next();
    try {
      const agent = exec?.agent;
      if (!agent?.session) return decision;
      const st = bind(agent);
      const tool = String(exec.name ?? "");
      const args = exec.arguments;
      // L6 硬闸: severity=critical 且有 detector, 命中即 deny
      for (const l of DB.listActiveLessons(st.slug)) {
        if (l.severity !== "critical" || !l.detector) continue;
        if (DET.matchLesson(l, tool, args, true)) {
          DB.bumpLessonCounter(l.id, "hit");
          DB.logReminder({ session: st.key, project: st.slug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: tool });
          return { kind: "deny", reason: `[教训硬闸 ${l.id}] ${l.title}\n${l.advice ?? ""}` };
        }
      }
      pushAction(st, tool, args);
      DET.noteToolStart(tool, args);
    } catch { /* 插件异常不阻断工具 */ }
    return decision;
  });

  // ---- 工具后: bash 非零退出补记(pi tool_execution_end) ----
  ctx.on("tools/result", (exec, result) => {
    try {
      const agent = exec?.agent;
      if (!agent?.session || exec.name !== "bash") return;
      const st = bind(agent);
      const code = extractExitCode(result);
      if (typeof code === "number" && code !== 0) st.turnActions.push(`bash! exit=${code}`);
    } catch { /* 统计失败不阻断 */ }
  });

  // ---- 会话持久事件: turn 起/末、压缩、用户/助手文本(pi turn_end/agent_end/压缩族/before_agent_start) ----
  ctx.on("session/event", (session, event) => {
    try {
      const st = session?.id != null ? sessions.get(session.id) : undefined; // 不经 getSt: 避免假 agent 覆盖 st.agent
      if (!st) return;
      const data = event?.data ?? {};
      switch (event?.type) {
        case "user/message": {
          const m = data.message ?? data;
          if (m?.source?.kind === "user") {
            const text = (m.content ?? []).filter?.((b) => b?.type === "text").map((b) => b.text).join("\n") ?? "";
            st.lastUserPrompt = String(text).slice(0, 4000);
            DET.setLastPrompt(st.lastUserPrompt);
          }
          break;
        }
        case "assistant/message": {
          const m = data.message ?? data;
          const text = Array.isArray(m?.content) ? m.content.filter?.((b) => b?.type === "text").map((b) => b.text).join(" ") : "";
          if (text) st.lastAssistantText = String(text).slice(0, 4000);
          break;
        }
        case "turn/start":
          st.runSegments = 0;
          break;
        case "turn/end":
          onTurnEnd(st);
          break;
        case "compaction/start":
          onCompactionStart(st);
          break;
        case "compaction/end":
        case "compaction/prune":
          if (event.type === "compaction/end") onCompactionEnd(st);
          break;
      }
    } catch { /* 会话事件处理失败不阻断主流程 */ }
  });

  registerTools(ctx);
  registerCommands(ctx);
}

/** task 台账系统提示段(task.ts 全局须已绑定到 st 的会话; agent-scoped section 文本在组装时求值) */
function DET_taskLedgerSection() {
  return TL.taskLedgerSection() ?? "";
}
