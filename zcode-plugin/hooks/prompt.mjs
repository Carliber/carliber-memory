#!/usr/bin/env node
/** prompt.mjs — ZCode UserPromptSubmit hook: 喂用户消息(纠正/分析判据) + flush 上轮软注入队列 */
import { runHook, loadState, saveState, bindLedger, onUserPrompt, flushQueue } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  onUserPrompt(st, input.prompt);
  const text = flushQueue(st);
  saveState(st);
  if (!text) return null;
  return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } };
});
