#!/usr/bin/env node
/** pre-tool.mjs — ZCode PreToolUse hook: 硬闸 deny / 放行后行为采集与规则段匹配 */
import { runHook, loadState, saveState, bindLedger, normTool, normArgs, onPreTool } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  const tool = normTool(input.tool_name);
  const args = normArgs(input.tool_input);
  const deny = onPreTool(st, tool, args);
  saveState(st);
  if (!deny) return null;
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: deny } };
});
