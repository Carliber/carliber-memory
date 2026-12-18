#!/usr/bin/env node
/** post-tool.mjs — ZCode PostToolUse hook: 仅取 bash 退出码补记行为序列(成功不记) */
import { runHook, loadState, saveState, normTool, extractExitCode, onPostTool } from "./lib.mjs";

await runHook(async (input) => {
  if (normTool(input.tool_name) !== "bash") return null;
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  onPostTool(st, "bash", extractExitCode(input.tool_response));
  saveState(st);
  return null;
});
