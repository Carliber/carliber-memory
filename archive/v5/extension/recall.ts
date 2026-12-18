/**
 * recall.ts — 五类检索(设计 v5 §3 §10.1): 会话 / 任务 / 日记 / facts / 教训
 *
 * 这是「找得到」的唯一入口。2026-12-17 实测: 用户 7 次骂「为什么还要翻会话记录/扫目录」—
 * 因为 recall 只查 facts, 会话摘要只有一句、产物没登记。本模块把三层台账(项目→会话→任务)与流水/记忆/教训一起查。
 * 会话命中给 jsonl 绝对路径与起止时间 — 直翻那一个文件, 不扫会话目录。
 */
import { existsSync } from "node:fs";
import { searchFacts, getFactsDb, markFactsRecalled } from "./db.ts";
import { searchLessons } from "./store.ts";
import { getTasksDb, getProject } from "./task.ts";
import { sessionJsonlPath } from "./paths.ts";

export interface RecallOptions { scope: string; cwd?: string; limitPerKind?: number }

const cut = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const localTime = (ts: string) => {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ts)).slice(5);
  } catch { return ts.slice(5, 16); }
};

/** 分词: 空格拆词, 任一词命中即候选(多词 OR); 转义 LIKE 通配符 */
const termsOf = (q: string): string[] => q.trim().split(/\s+/).filter(Boolean);
const likeOf = (w: string): string => `%${w.replace(/[%_]/g, (c) => `\\${c}`)}%`;
/** 多词×多列 OR 条件; 返回 [where, params] */
function multiLike(cols: string[], terms: string[]): [string, unknown[]] {
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const w of terms) for (const c of cols) { conds.push(`${c} LIKE ? ESCAPE '\\'`); params.push(likeOf(w)); }
  return [`(${conds.join(" OR ")})`, params];
}
/** 命中词数排序(多的优先, 稳定): 拉宽候选后取前 lim */
function rankCut<T>(rows: T[], terms: string[], lim: number, textOf: (x: T) => string): T[] {
  if (terms.length <= 1) return rows.slice(0, lim);
  return rows
    .map((x) => { const t = textOf(x); return { x, n: terms.reduce((a, w) => a + (t.includes(w) ? 1 : 0), 0) }; })
    .sort((a, b) => b.n - a.n)
    .slice(0, lim)
    .map((r) => r.x);
}

/** 五类检索, 返回给人/模型看的文本; 每类 ≤lim; 多词空格分开, 任一词命中即候选, 命中词多者优先 */
export function searchAll(query: string, opts: RecallOptions): string {
  const q = query.trim();
  if (!q) return "用法: recall(query=关键词; 可多个词用空格分开)";
  const terms = termsOf(q);
  const lim = Math.min(opts.limitPerKind ?? 5, 10);
  const wide = lim * 3; // 候选拉宽, JS 排序后取 lim
  const db = getTasksDb();
  const out: string[] = [];

  // 1. 会话台账: 摘要 / 交接 / 产物
  const [sessWhere, sessParams] = multiLike(["summary", "handoff", "artifacts"], terms);
  const sess = db.prepare(
    `SELECT session_key k, started_at, ended_at, summary, handoff, cwd FROM sessions
     WHERE session_key NOT LIKE 'zcode:%' AND ${sessWhere}
     ORDER BY started_at DESC LIMIT ?`,
  ).all(...sessParams, wide) as unknown as Array<{ k: string; started_at: string; ended_at: string | null; summary: string | null; handoff: string | null; cwd: string | null }>;
  const sessRank = rankCut(sess, terms, lim, (s) => `${s.summary ?? ""} ${s.handoff ?? ""}`);
  if (sessRank.length) {
    out.push("【会话】");
    for (const s of sessRank) {
      let goal = "";
      let arts = "";
      try {
        const h = s.handoff ? JSON.parse(s.handoff) as { goal?: string; artifacts?: string[] } : null;
        goal = cut(h?.goal, 90);
        arts = (h?.artifacts ?? []).slice(0, 3).join(", ");
      } catch { /* 坏 JSON 用摘要 */ }
      const path = sessionJsonlPath(s.cwd ?? "", s.k);
      const where = existsSync(path) ? path : "(会话文件未定位)";
      out.push(`- [${localTime(s.started_at)}${s.ended_at ? `→${localTime(s.ended_at).slice(6)}` : "→…"}] ${goal || cut(s.summary, 90)}${arts ? `\n  产物: ${arts}` : ""}\n  会话文件: ${where}`);
    }
  }

  // 2. 任务台账: 标题 / 目标
  const [taskWhere, taskParams] = multiLike(["t.title", "t.goal"], terms);
  const tasks = db.prepare(
    `SELECT t.id, t.title, t.goal, t.status, t.project_id, t.done_at FROM tasks t
     WHERE ${taskWhere} ORDER BY t.id DESC LIMIT ?`,
  ).all(...taskParams, wide) as unknown as Array<{ id: number; title: string; goal: string | null; status: string; project_id: number | null; done_at: string | null }>;
  const taskRank = rankCut(tasks, terms, lim, (t) => `${t.title} ${t.goal ?? ""}`);
  if (taskRank.length) {
    out.push("【任务】");
    for (const t of taskRank) {
      const p = t.project_id != null ? getProject(t.project_id)?.slug ?? `#${t.project_id}` : "无项目";
      out.push(`- T${t.id} [${p}] ${t.status}${t.done_at ? ` ${t.done_at.slice(0, 10)}` : ""} ${cut(t.title, 70)}${t.goal ? `\n  目标: ${cut(t.goal, 90)}` : ""}`);
    }
  }

  // 3. 日记
  const [diaryWhere, diaryParams] = multiLike(["title", "outcome"], terms);
  const diary = getFactsDb().prepare(
    `SELECT id, local_date, title, outcome FROM diary WHERE ${diaryWhere} ORDER BY id DESC LIMIT ?`,
  ).all(...diaryParams, wide) as unknown as Array<{ id: number; local_date: string; title: string | null; outcome: string | null }>;
  const diaryRank = rankCut(diary, terms, lim, (d) => `${d.title ?? ""} ${d.outcome ?? ""}`);
  if (diaryRank.length) {
    out.push("【日记】");
    for (const d of diaryRank) out.push(`- [${d.local_date} #${d.id}] ${cut(d.title, 80)}${d.outcome ? ` — ${cut(d.outcome, 60)}` : ""}`);
  }

  // 4. facts(当前项目 + 全局, 含已归档; 多词 OR 在 searchFacts 内)
  const facts = searchFacts(q).filter((f) => f.scope === "global" || f.scope === opts.scope).slice(0, lim);
  if (facts.length) {
    markFactsRecalled(facts.filter((f) => f.status === "active").map((f) => f.id)); // 召回即恢复装载
    out.push("【记忆 facts】");
    for (const f of facts) out.push(`- [${f.id}] ${f.scope === "global" ? "(全局) " : ""}${f.content}${f.status !== "active" ? ` {${f.status}}` : ""}`);
  }

  // 5. 教训
  const lessons = searchLessons(q).filter((l) => l.scope === "global" || l.scope === opts.scope).slice(0, lim);
  if (lessons.length) {
    out.push("【教训】");
    for (const l of lessons) out.push(`- [${l.severity}${l.status !== "active" ? ` ${l.status}` : ""}] ${l.title} — ${cut(l.advice, 90)}`);
  }

  return out.length ? out.join("\n") : `无匹配(${q}): 会话/任务/日记/记忆/教训五类均未命中; 换个关键词再试(项目名、文件名、功能名)`;
}
