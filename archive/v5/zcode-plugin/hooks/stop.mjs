#!/usr/bin/env node
/**
 * stop.mjs — ZCode Stop hook(pi turn_end×2+agent_end / DSH turn/end 对应; 每轮回复结束触发)
 * 软注入入队(下次 UserPromptSubmit flush) + 语义层判别/行为审查(信号触发) + 会话交接(降级版)
 * ZCode 无 SessionEnd: ended_at 由任一宿主下次收账补
 */
import { runHook, loadState, saveState, bindLedger, hydrate, persist, onTurnEnd, settleSummary } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  hydrate(st);
  if (input.last_assistant_message) st.lastAssistantText = String(input.last_assistant_message).slice(0, 4000);
  await onTurnEnd(st);
  await settleSummary(st);
  persist(st);
  saveState(st);
  return null;
});
