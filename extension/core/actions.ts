/**
 * actions.ts — 系统动作流水与推送 (v6 §8.1 序 6 / §11.7)
 * 原则: 有动作才说; 具体动作不说统计数字; 中文标题不带内部 id; 下次开口随装载段附带。
 */
import { getDb, now } from "./base.ts";

export type ActionKind =
  | "lesson_new" | "lesson_archive" | "lesson_merge" | "lesson_promote" | "lesson_demote"
  | "resident_on" | "resident_off" | "gate_block" | "fact_conflict" | "handoff_fail" | "lesson_reject" | "sweep"
  | "inject_fail" | "sanitize_drop" | "load_fail";

export interface ActionRow { id: number; ts: string; scope: string; kind: ActionKind; text: string; shown: boolean }

export function logAction(scope: string, kind: ActionKind, text: string): number {
  const r = getDb().prepare("INSERT INTO action_log(ts, scope, kind, text, shown) VALUES (?,?,?,?,0)")
    .run(now(), scope || "global", kind, text.slice(0, 160));
  return Number(r.lastInsertRowid);
}

const ORDER: ActionKind[] = [
  "gate_block", "lesson_promote", "lesson_demote", "resident_on", "resident_off", "lesson_new",
  "lesson_merge", "lesson_archive", "lesson_reject", "fact_conflict", "sweep", "handoff_fail",
  "inject_fail", "sanitize_drop", "load_fail",
];
const MAX_TITLES = 4;

function titles(rows: ActionRow[]): string {
  const head = [...rows].reverse().slice(0, MAX_TITLES).map((r) => `「${r.text}」`).join("");
  return head + (rows.length > MAX_TITLES ? ` 等 ${rows.length} 条` : "");
}

/** 未展示动作 → 推送行(≤maxLines); 返回行与对应 id(调用方展示后 markActionsShown) */
export function pendingActionLines(scope: string, maxLines = 5): { lines: string[]; ids: number[] } {
  const rows = getDb().prepare(
    "SELECT id, ts, scope, kind, text, shown FROM action_log WHERE shown = 0 AND scope IN (?, 'global') ORDER BY id DESC LIMIT 40",
  ).all(scope) as unknown as ActionRow[];
  if (!rows.length) return { lines: [], ids: [] };
  const byKind = new Map<ActionKind, ActionRow[]>();
  for (const r of rows) {
    if (!byKind.has(r.kind)) byKind.set(r.kind, []);
    byKind.get(r.kind)!.push(r);
  }
  const lines: string[] = [];
  const ids: number[] = [];
  for (const kind of ORDER) {
    const list = byKind.get(kind);
    if (!list?.length) continue;
    ids.push(...list.map((r) => r.id));
    if (lines.length >= maxLines) continue; // 超出行数: 不展示但一并标已读, 不积压
    switch (kind) {
      case "lesson_new": lines.push(`已记下 ${list.length} 条教训: ${titles(list)}`); break;
      case "lesson_archive": lines.push(`整理: 归档 ${list.length} 条长期未命中的教训: ${titles(list)}`); break;
      case "lesson_merge": lines.push(...list.slice(0, 2).map((r) => `整理: ${r.text}`)); break;
      default: lines.push(...list.map((r) => r.text));
    }
  }
  return { lines: lines.slice(0, maxLines), ids };
}

export function markActionsShown(ids: number[]): void {
  if (!ids.length) return;
  getDb().prepare(`UPDATE action_log SET shown = 1 WHERE id IN (${ids.map(() => "?").join(",")})`).run(...ids);
}

/** 全部动作流水(新在前) — /memory log */
export function listActions(limit = 30): ActionRow[] {
  const rows = getDb().prepare("SELECT id, ts, scope, kind, text, shown FROM action_log ORDER BY id DESC LIMIT ?").all(limit) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id), ts: String(r.ts), scope: String(r.scope), kind: r.kind as ActionKind,
    text: String(r.text), shown: !!r.shown,
  }));
}
