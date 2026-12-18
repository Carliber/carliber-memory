#!/usr/bin/env node
/**
 * prompt.mjs — ZCode UserPromptSubmit hook(pi before_agent_start / DSH user/message 对应)
 * 喂 lastPrompt(analysis-then-edit 判据 + 纠正信号) + flush 上轮攒下的软注入队列(urgent 在前)
 */
import { runHook, loadState, saveState, bindLedger, hydrate, persist, flushQueue, DET, INJ } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  hydrate(st);
  if (input.prompt) {
    st.lastUserPrompt = String(input.prompt).slice(0, 4000);
    st.correctionThisRun = INJ.isCorrection(st.lastUserPrompt);
    DET.setLastPrompt(st.lastUserPrompt);
  }
  st.inj.runSegments = 0;
  persist(st);
  const text = flushQueue(st);
  saveState(st);
  if (!text) return null;
  return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } };
});
