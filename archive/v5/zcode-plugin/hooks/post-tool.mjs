#!/usr/bin/env node
/**
 * post-tool.mjs — ZCode PostToolUse hook(pi tool_execution_end / DSH tools/result 对应)
 * 只取 bash 退出码补记行为序列(成功不记; 失败 "bash! exit=N" 供 advisor 判定, prompt 口径已声明)
 */
import { runHook, loadState, saveState, normTool, extractExitCode } from "./lib.mjs";

await runHook(async (input) => {
  if (normTool(input.tool_name) !== "bash") return null;
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  const code = extractExitCode(input.tool_response);
  if (typeof code === "number" && code !== 0) st.turnActions.push(`bash! exit=${code}`);
  saveState(st);
  return null;
});
