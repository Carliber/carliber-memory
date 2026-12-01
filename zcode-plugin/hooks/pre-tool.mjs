#!/usr/bin/env node
/**
 * pre-tool.mjs — ZCode PreToolUse hook(pi tool_call+tool_execution_start / DSH tools/pre-execute 对应)
 * L6 硬闸: critical 教训 pre 命中 → permissionDecision:"deny"(放行路径才喂行为采集+规则段匹配)
 * turnHits 留给 stop.mjs 消费; 失败不喂入(deny 时 detector 状态不变, 同 DSH 语义)
 */
import { runHook, loadState, saveState, bindLedger, hydrate, persist, normTool, normArgs, pushAction, DB, DET } from "./lib.mjs";

await runHook(async (input) => {
  const sessionId = String(input.session_id ?? "anon");
  const cwd = String(input.cwd ?? process.cwd());
  const st = loadState(sessionId, cwd);
  bindLedger(cwd);
  hydrate(st);
  const tool = normTool(input.tool_name);
  const args = normArgs(input.tool_input);
  // L6 硬闸: severity=critical 且有 detector, 命中即 deny
  for (const l of DB.listActiveLessons(st.slug)) {
    if (l.severity !== "critical" || !l.detector) continue;
    if (DET.matchLesson(l, tool, args, true)) {
      DB.bumpLessonCounter(l.id, "hit");
      DB.logReminder({ session: st.key, project: st.slug, level: "L6", source: "rule", kind: "block", lessonId: l.id, trigger: tool });
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `[教训硬闸 ${l.id}] ${l.title}\n${l.advice ?? ""}`,
        },
      };
    }
  }
  pushAction(st, tool, args);
  DET.noteToolStart(tool, args);
  persist(st);
  saveState(st);
  return null; // 放行: 无输出
});
