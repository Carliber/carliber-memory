/**
 * snapshot.ts — 装载段装配: 从各子系统取快照 -> compile -> 宿主投递后 applyShown(动作已读 / facts 曝光)
 * (v6 §8: 曝光按「会话首次装载」计一次, 由 state.injectedFacts 去重)
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildTag } from "./base.ts";
import { pendingActionLines, markActionsShown } from "./actions.ts";
import { diaryRecent, factsBudgeted, listConflicts, markFactsLoaded } from "./facts.ts";
import { lessonCounts, listResidentLessons } from "./lessons.ts";
import { backfillStale, buildHandoffText } from "./handoff.ts";
import { projectLoadLine } from "./scope.ts";
import { ledgerText } from "./tasks.ts";
import { compile, type Snapshot } from "./compile.ts";
import type { SessionState } from "./observe.ts";

export interface OpenSectionResult {
  text: string; actionIds: number[]; factIds: string[]; missingKeys: string[]; ledger: string | undefined;
}

function modelPresent(): boolean {
  return existsSync(join(homedir(), ".local", "share", "carliber-memory", "models", "bge-reranker-base"));
}

export function buildOpenSection(opts: { scope: string; sessionKey: string; cwd: string; pid?: number; projectId?: number | null; budget?: number }): OpenSectionResult {
  const resident = listResidentLessons(opts.scope);
  const hand = buildHandoffText({ cwd: opts.cwd, scope: opts.scope, excludeKey: opts.sessionKey });
  const facts = factsBudgeted(opts.scope);
  // v7: diary 只装当前 scope 的 + scope=none 的(其它项目不装)
  const pid = opts.scope.startsWith("p:") ? Number(opts.scope.slice(2)) : null;
  const diary = diaryRecent(3, null).filter((d) => d.project_id === pid || d.project_id === null);
  const counts = lessonCounts(opts.scope);
  const conflicts = listConflicts(opts.scope).length;
  const pending = pendingActionLines(opts.scope, 5);
  const snapshot: Snapshot = {
    fingerprint: buildTag(), resident, projectLine: projectLoadLine(opts.cwd, opts.scope, opts.projectId), handoffText: hand.text, facts,
    diary: diary.map((d) => ({ ...d })), counts, conflicts, pending,
    semanticOff: !modelPresent(),
  };
  const res = compile(snapshot, opts.budget ?? 4000);
  if (hand.missing.length) void backfillStale(opts.sessionKey).catch(() => { /* 下次开账再试 */ });
  const ledger = ledgerText(opts.sessionKey, opts.cwd, opts.pid);
  return { text: res.text, actionIds: res.actionIds, factIds: facts.list.map((f) => f.id), missingKeys: hand.missing, ledger };
}

/** 投递后: 标已读 + facts 按会话首次曝光 */
export function applyShown(state: SessionState, res: OpenSectionResult): void {
  markActionsShown(res.actionIds);
  const fresh = res.factIds.filter((id) => !state.injectedFacts.includes(id));
  if (fresh.length) {
    markFactsLoaded(fresh);
    state.injectedFacts.push(...fresh);
  }
}
