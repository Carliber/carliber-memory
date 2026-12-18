#!/usr/bin/env node
/**
 * session-start.mjs — ZCode SessionStart hook(pi session_start / DSH agent/created 对应)
 * startup/resume: 开账 + 装载段 additionalContext(指纹/衔接/facts/diary/常驻/计数/推送)
 * source=compact: 清注入去重与配额(允许重注入), pendingQueue 保留重放
 */
import { runHook, loadState, saveState, bindLedger, buildOpenSection, TL } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? `anon-${Date.now()}`);
  const cwd = String(input.cwd ?? process.cwd());
  const source = String(input.source ?? "startup");
  const st = loadState(sessionId, cwd);
  bindLedger(cwd, { openSession: true });
  if (source === "compact") {
    st.injected = [];
    st.advisorNoted = [];
    st.inj.injectedCount = {};
    st.inj.runSegments = 0;
  }
  const section = buildOpenSection(st);
  const ledger = TL.taskLedgerSection();
  saveState(st);
  const parts = [section, ledger].filter(Boolean);
  if (!parts.length) return null;
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: parts.join("\n\n") } };
});
