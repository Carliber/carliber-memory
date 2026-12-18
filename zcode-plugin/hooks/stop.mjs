#!/usr/bin/env node
/** stop.mjs — ZCode Stop hook: 规则段即时/回合末注入入队 + 纠正信号(无模板起草) + 本地语义判别 + 交接刷新 */
import { runHook, loadState, saveState, bindLedger, onStop } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  await onStop(st, input.last_assistant_message);
  saveState(st);
  return null;
});
