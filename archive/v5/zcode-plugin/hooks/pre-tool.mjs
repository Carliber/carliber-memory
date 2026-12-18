#!/usr/bin/env node
/**
 * pre-tool.mjs — ZCode PreToolUse hook(pi tool_call+tool_execution_start / DSH tools/pre-execute 对应)
 * 硬闸: critical 教训命中 → permissionDecision:"deny"(放行路径才喂行为采集+规则段匹配)
 */
import { runHook, loadState, saveState, bindLedger, hydrate, persist, normTool, normArgs, pushAction, hardGate, DET } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  hydrate(st);
  const tool = normTool(input.tool_name);
  const args = normArgs(input.tool_input);
  const deny = hardGate(st, tool, args);
  if (deny) {
    saveState(st);
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: deny } };
  }
  pushAction(st, tool, args);
  DET.noteToolStart(tool, args);
  persist(st);
  saveState(st);
  return null;
});
