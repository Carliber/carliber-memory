#!/usr/bin/env node
/**
 * stop.mjs — ZCode Stop hook(pi turn_end×2+agent_end / DSH turn/end 对应; 每轮回复结束触发)
 * 软注入入队(下次 UserPromptSubmit flush) + advisor 真实拨号 + 会话摘要机会性更新
 * ZCode 无 SessionEnd: 摘要先落 sessions 行(open 态), ended_at 由任一宿主下次收账补
 */
import { runHook, loadState, saveState, bindLedger, hydrate, persist, onTurnEnd, TL } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  hydrate(st);
  if (input.last_assistant_message) st.lastAssistantText = String(input.last_assistant_message).slice(0, 4000);
  await onTurnEnd(st);
  try {
    const summary = (st.lastAssistantText || "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (summary) {
      TL.getTasksDb().prepare("UPDATE sessions SET summary = ? WHERE session_key = ? AND ended_at IS NULL").run(summary, st.key);
    }
  } catch { /* 摘要失败不阻断 */ }
  persist(st);
  saveState(st);
  return null;
});
