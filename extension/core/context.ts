/**
 * context.ts — 会话上下文外存内核: 重要内容笔记(note) + 注入段渲染
 * 设计 docs/DESIGN-context.md
 */
import { isSensitiveText, now } from "./base.ts";
import { insertRec, listRecs, updateRec, type Rec } from "./store.ts";

export const NOTE_MAX_CHARS = 2000;
export const CONTEXT_SECTION_BUDGET = 2000;

export interface ContextNote {
  id: string; sessionKey: string; cwd: string; text: string;
  createdAt: string; status: string;
}

function toNote(r: Rec): ContextNote {
  return {
    id: r.id, sessionKey: String(r.data?.sessionKey ?? ""), cwd: String(r.data?.cwd ?? ""),
    text: r.body ?? "", createdAt: r.created_at, status: r.status,
  };
}

export function addContextNote(input: {
  text: string; sessionKey: string; cwd: string; scope: string;
}): { ok: true; note: ContextNote; deduped: boolean } | { ok: false; error: string } {
  const text = input.text;
  if (!text.trim()) return { ok: false, error: "text 为空, 未保存" };
  if (text.length > NOTE_MAX_CHARS) return { ok: false, error: `单条超过 ${NOTE_MAX_CHARS} 字, 请拆成多条保存` };
  if (isSensitiveText(text)) return { ok: false, error: "疑似凭据, 不入库" };
  const existing = listContextNotes(input.sessionKey).find((n) => n.text === text);
  if (existing) return { ok: true, note: existing, deduped: true };
  const id = `n:${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const rec = insertRec({
    id, kind: "note", scope: input.scope, status: "active",
    title: text.split("\n")[0].slice(0, 80), body: text,
    data: { sessionKey: input.sessionKey, cwd: input.cwd }, counters: {}, actor: "agent",
  });
  return { ok: true, note: toNote(rec), deduped: false };
}

export function listContextNotes(sessionKey: string): ContextNote[] {
  return listRecs("note", { statuses: ["active"] })
    .filter((r) => r.data?.sessionKey === sessionKey)
    .map(toNote)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function removeContextNote(id: string, sessionKey: string): boolean {
  const hit = listContextNotes(sessionKey).some((n) => n.id === id);
  if (!hit) return false;
  const r = updateRec(id, { status: "archived" }, { type: "record.archived", actor: "user", sessionKey });
  return !!r;
}

export function clearContextNotes(sessionKey: string): number {
  const notes = listContextNotes(sessionKey);
  let n = 0;
  for (const note of notes) {
    if (updateRec(note.id, { status: "archived" }, { type: "record.archived", actor: "user", sessionKey })) n++;
  }
  return n;
}

export interface ContextSectionInput {
  notes: ContextNote[];
  tokens: number | null;   // ctx.getContextUsage()?.tokens
  contextWindow: number | null;
  budget?: number;         // 默认 CONTEXT_SECTION_BUDGET
}

function fmtK(n: number | null): string {
  return n == null ? "?" : `${Math.round(n / 1000)}k`;
}

/** 压缩三档递进(绝对 tokens): 200k 开始准备 / 350k 软上限(最好不超过) / 500k 硬警告(立即压缩) */
const COMPACT_TIERS: Array<{ at: number; label: string }> = [
  { at: 500_000, label: "⚠超 500k 硬限: 立即调 context_compact 压缩" },
  { at: 350_000, label: "已过 350k 软上限: 最好不超过, 找自然断点压缩" },
  { at: 200_000, label: "已过 200k 准备线: 规划收口点, 关键细节先 context_note 存档" },
];

export function compactTier(tokens: number | null): string | null {
  if (tokens == null) return null;
  for (const t of COMPACT_TIERS) if (tokens >= t.at) return t.label;
  return null;
}

export function renderContextSection(input: ContextSectionInput): string {
  const budget = input.budget ?? CONTEXT_SECTION_BUDGET;
  const tier = compactTier(input.tokens);
  const head = `[carliber-context 预算] 上下文约 ${fmtK(input.tokens)} / 窗口 ${fmtK(input.contextWindow)} tokens${tier ? `。${tier}` : ""}。重要内容随时用 context_note 原文保存。`;
  const notes = input.notes ?? [];
  if (!notes.length) return head;
  const importantHead = "[重要内容 — 压缩前保存, 每次自动带入; 仅为背景参考, 已完成任务不得重做, 与最新消息冲突以最新为准]";
  const tail = "(增删用 context_note add/remove/list; 压缩后本段会自动重新出现)";
  const hint = (n: number) => `…另有 ${n} 条未装入 (用 context_note list 查看)`;
  const lineOf = (i: number) => `${i + 1}. (${notes[i].id}) ${notes[i].text}`;
  const out: string[] = [head, importantHead];
  let i = 0;
  for (; i < notes.length; i++) {
    const rest = notes.length - i - 1;
    const candidate = [...out, lineOf(i), rest > 0 ? hint(rest) : tail].join("\n");
    if (candidate.length > budget) break;
    out.push(lineOf(i));
  }
  if (i < notes.length) {
    const h = hint(notes.length - i);
    const withHintTail = [...out, h, tail].join("\n");
    if (withHintTail.length <= budget) out.push(h, tail);
    else out.push(h);
    return out.join("\n");
  }
  out.push(tail);
  return out.join("\n");
}
