/**
 * actions.ts — 系统动作流水与推送(设计 v5 §9)
 *
 * 原则: 系统有动作才说; 说具体动作不说统计数字; 中文标题不带内部 id; 在用户下次开口时附带(装载段), 不要求用户发起。
 * action_log 每行 = 一次系统动作(kind + 给人看的一句/一个标题); 装载段取未展示的最近若干行拼成「自上次以来」段, 展示即标 shown。
 * lesson_new / lesson_archive 存标题, 读取时聚合成一行; 其余 kind 存完整一句话。
 */
import { getLessonsDb, now } from "./store.ts";

export type ActionKind =
  | "lesson_new" | "lesson_archive" | "lesson_merge" | "lesson_promote" | "lesson_demote"
  | "resident_on" | "resident_off" | "gate_block" | "fact_conflict" | "handoff_fail" | "lesson_reject" | "sweep";

export interface ActionRow { id: number; ts: string; scope: string; kind: ActionKind; text: string; shown: boolean }

export function logAction(scope: string, kind: ActionKind, text: string): number {
  const r = getLessonsDb().prepare("INSERT INTO action_log(ts, scope, kind, text, shown) VALUES (?,?,?,?,0)").run(now(), scope, kind, text.slice(0, 160));
  return Number(r.lastInsertRowid);
}

const ORDER: ActionKind[] = ["gate_block", "lesson_promote", "lesson_demote", "resident_on", "resident_off", "lesson_new", "lesson_merge", "lesson_archive", "lesson_reject", "fact_conflict", "sweep", "handoff_fail"];
const MAX_TITLES = 4;
const titles = (rows: ActionRow[]) => [...rows].reverse().slice(0, MAX_TITLES).map((r) => `「${r.text}」`).join("") + (rows.length > MAX_TITLES ? ` 等 ${rows.length} 条` : "");

/** 未展示动作 → 推送行(≤maxLines); 返回行与对应 id(调用方展示后 markActionsShown) */
export function pendingActionLines(scope: string, maxLines = 5): { lines: string[]; ids: number[] } {
  const rows = getLessonsDb().prepare(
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
    if (lines.length >= maxLines) { ids.push(...list.map((r) => r.id)); continue; } // 超出行数: 不展示但一并标已读, 不积压
    switch (kind) {
      case "lesson_new": lines.push(`已记下 ${list.length} 条教训: ${titles(list)}`); break;
      case "lesson_archive": lines.push(`归档 ${list.length} 条长期未命中的教训: ${titles(list)}`); break;
      case "lesson_merge": lines.push(...list.slice(0, 2).map((r) => `整理: ${r.text}`)); break;
      default: lines.push(...list.map((r) => r.text));
    }
    ids.push(...list.map((r) => r.id));
  }
  return { lines: lines.slice(0, maxLines), ids };
}

export function markActionsShown(ids: number[]): void {
  if (!ids.length) return;
  getLessonsDb().prepare(`UPDATE action_log SET shown = 1 WHERE id IN (${ids.map(() => "?").join(",")})`).run(...ids);
}

/** 全部动作流水(新在前) — /memory log */
export function listActions(limit = 30): ActionRow[] {
  return (getLessonsDb().prepare("SELECT id, ts, scope, kind, text, shown FROM action_log ORDER BY id DESC LIMIT ?").all(limit) as unknown as Array<Record<string, unknown>>)
    .map((r) => ({ id: Number(r.id), ts: String(r.ts), scope: String(r.scope), kind: r.kind as ActionKind, text: String(r.text), shown: !!r.shown }));
}
