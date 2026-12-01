#!/usr/bin/env node
/**
 * session-start.mjs — ZCode SessionStart hook(pi session_start / DSH agent/created 对应)
 * startup/resume: 开账(开会话行+收陈账+归位) + 装载段 additionalContext
 * source=compact: 清注入去重(pi session_compact / DSH compaction/end 同语义), pendingQueue 保留重放
 * ZCode 无 SessionEnd: 结账依赖 settleStaleSessions(任一宿主下次会话开始收账, 与 DSH 异常结束同路径)
 */
import { runHook, loadState, saveState, bindLedger, buildOpenSection, TL } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? `anon-${Date.now()}`);
  const cwd = String(input.cwd ?? process.cwd());
  const source = String(input.source ?? "startup");
  const st = loadState(sessionId, cwd);
  bindLedger(cwd, { openSession: true });
  if (source === "compact") {
    st.injected = [];      // 压缩后允许重注入
    st.runSegments = 0;
  }
  const section = buildOpenSection(st);
  const ledger = TL.taskLedgerSection();
  saveState(st);
  const parts = [section, ledger].filter(Boolean);
  if (!parts.length) return null;
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: parts.join("\n\n") } };
});
