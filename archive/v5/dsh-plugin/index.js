/**
 * carliber-memory DSH 插件 — pi 扩展的 DeepSeek Harness 宿主层(v5; 设计 docs/DESIGN-v5.md)
 *
 * 真源: 本仓库 extension/(三宿主共用同一套内核与同一份数据 ~/.local/state/carliber-memory/)
 * 事件映射: pi session_start→agent/created | tool_call+tool_execution_start→tools/pre-execute |
 *   tool_execution_end(bash 退出码)→tools/result | turn_end×2+agent_end→session/event turn/end |
 *   before_agent_start(system section)→agent.ctx.systemPrompt.section | 压缩→compaction/start|end | session_shutdown→agent/disposed
 */
import * as DET from "../extension/detector.ts";
import * as TL from "../extension/task.ts";
import * as INJ from "../extension/inject.ts";
import {
  sessions, initMessageFactory, getSt, bind, initSession, disposeSession,
  buildOpenSection, pushAction, extractExitCode, onTurnEnd, onTurnStart, onCompactionStart, onCompactionEnd, hardGate, injectNotes,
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
        text: () => { try { return TL.taskLedgerSection() ?? ""; } catch { return ""; } },
      });
      return () => {};
    });
    ctx.effect(() => dispose);
  });

  ctx.on("agent/disposed", ({ agent }) => {
    try { disposeSession(agent); } catch { /* 结账失败不阻断卸载 */ }
  });

  // ---- 工具前: 硬闸 + 行为采集 + 规则段匹配 ----
  ctx.on("tools/pre-execute", async (exec, next) => {
    const decision = await next();
    try {
      const agent = exec?.agent;
      if (!agent?.session) return decision;
      const st = bind(agent);
      const tool = String(exec.name ?? "");
      const args = exec.arguments;
      const block = hardGate(st, tool, args);
      if (block) return { kind: "deny", reason: block };
      pushAction(st, tool, args);
      DET.noteToolStart(tool, args);
    } catch { /* 插件异常不阻断工具 */ }
    return decision;
  });

  // ---- 工具后: bash 非零退出补记 ----
  ctx.on("tools/result", (exec, result) => {
    try {
      const agent = exec?.agent;
      if (!agent?.session || exec.name !== "bash") return;
      const st = bind(agent);
      const code = extractExitCode(result);
      if (typeof code === "number" && code !== 0) st.turnActions.push(`bash! exit=${code}`);
    } catch { /* 统计失败不阻断 */ }
  });

  // ---- 会话持久事件 ----
  ctx.on("session/event", (session, event) => {
    try {
      const st = session?.id != null ? sessions.get(session.id) : undefined;
      if (!st) return;
      const data = event?.data ?? {};
      switch (event?.type) {
        case "user/message": {
          const m = data.message ?? data;
          if (m?.source?.kind === "user") {
            const text = (m.content ?? []).filter?.((b) => b?.type === "text").map((b) => b.text).join("\n") ?? "";
            st.lastUserPrompt = String(text).slice(0, 4000);
            st.correctionThisRun = INJ.isCorrection(st.lastUserPrompt);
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
          onTurnStart(st);
          break;
        case "turn/end":
          onTurnEnd(st).catch(() => { /* 内部计数 */ });
          break;
        case "compaction/start":
          onCompactionStart(st);
          break;
        case "compaction/end":
          onCompactionEnd(st);
          break;
      }
    } catch { /* 会话事件处理失败不阻断主流程 */ }
  });
  void injectNotes;

  registerTools(ctx);
  registerCommands(ctx);
}
