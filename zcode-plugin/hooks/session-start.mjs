#!/usr/bin/env node
/** session-start.mjs — ZCode SessionStart hook: 开账 + 装载段 additionalContext(compact 时清注入去重/配额) */
import { runHook, loadState, saveState, bindLedger, openSection, resetCompact } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? `anon-${Date.now()}`);
  const cwd = String(input.cwd ?? process.cwd());
  const source = String(input.source ?? "startup");
  const st = loadState(sessionId, cwd);
  bindLedger(cwd, { openSession: true });
  if (source === "compact") resetCompact(st);
  const text = openSection(st);
  saveState(st);
  if (!text) return null;
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } };
});
