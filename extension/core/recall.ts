/**
 * recall.ts — 七类检索唯一入口 (v6 §10 + v7): 会话 / 任务 / 日记 / facts / 教训 / 项目 / 对话原文
 * 每类 ≤5; 空格分词 OR 候选; 命中词多者优先; 会话给 jsonl 绝对路径; facts 命中 recall++(恢复曝光)。
 */
import { existsSync } from "node:fs";
import { getDb, localTime } from "./base.ts";
import { listRecs } from "./store.ts";
import { markFactsRecalled, recToDiary, recToFact } from "./facts.ts";
import { recToLesson } from "./lessons.ts";
import { recToTask } from "./tasks.ts";
import { sessionJsonlPath } from "./paths.ts";
import { listProjects } from "./scope.ts";
import { formatModelMix, messageQueryTerms, searchMessagesRanked } from "./messages.ts";

const cut = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const termsOf = (q: string) => q.trim().split(/\s+/).filter(Boolean).map((t) => t.toLowerCase());

function hitCount(terms: string[], text: string): number {
  const hay = text.toLowerCase();
  let n = 0;
  for (const t of terms) if (hay.includes(t)) n++;
  return n;
}

function rankCut<T>(rows: T[], terms: string[], lim: number, textOf: (x: T) => string): T[] {
  return rows
    .map((x) => ({ x, n: hitCount(terms, textOf(x)) }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, lim)
    .map((r) => r.x);
}

export function searchAll(query: string, opts: { scope: string; limitPerKind?: number }): string {
  const q = query.trim();
  if (!q) return "用法: recall(query=关键词; 可多个词用空格分开)";
  const terms = termsOf(q);
  const lim = Math.min(opts.limitPerKind ?? 5, 10);
  const scope = opts.scope || "none";
  const out: string[] = [];

  // 1. 会话
  const sessRows = getDb().prepare(
    "SELECT session_key k, cwd, started_at, ended_at, summary, handoff, artifacts, model_mix FROM sessions ORDER BY started_at DESC LIMIT 400",
  ).all() as unknown as Array<{ k: string; cwd: string | null; started_at: string; ended_at: string | null; summary: string | null; handoff: string | null; artifacts: string | null; model_mix: string | null }>;
  const sessRank = rankCut(sessRows, terms, lim, (s) => `${s.summary ?? ""} ${s.handoff ?? ""} ${s.artifacts ?? ""}`);
  if (sessRank.length) {
    out.push("【会话】");
    for (const s of sessRank) {
      let goal = "";
      let arts: string[] = [];
      try {
        const h = s.handoff ? JSON.parse(s.handoff) as { goal?: string; artifacts?: string[] } : null;
        goal = cut(h?.goal, 90);
        arts = h?.artifacts ?? [];
      } catch { /* 用摘要 */ }
      const path = sessionJsonlPath(s.cwd ?? "", s.k);
      const where = existsSync(path) ? path : "(会话文件未定位)";
      const span = `[${localTime(s.started_at)}${s.ended_at ? `→${localTime(s.ended_at).slice(6)}` : "→…"}]`;
      let mix = "";
      try { const mm = s.model_mix ? JSON.parse(s.model_mix) as Record<string, number> : null; if (mm && Object.keys(mm).length) mix = ` ｜ 模型: ${formatModelMix(mm)}`; } catch { /* 忽略 */ }
      out.push(`- ${span} ${goal || cut(s.summary, 90)}${mix}${arts.length ? `\n  产物: ${arts.slice(-3).join(", ")}` : ""}\n  会话文件: ${where}`);
    }
  }

  // 2. 任务
  const tasks = listRecs("task").map(recToTask);
  const taskRank = rankCut(tasks, terms, lim, (t) => `${t.title} ${t.goal ?? ""}`);
  if (taskRank.length) {
    out.push("【任务】");
    for (const t of taskRank) {
      // v7: 任务行附会话文件绝对路径(session_keys -> sessions.cwd -> jsonl; 跨会话列多个)
      const paths: string[] = [];
      for (const sk of t.sessionKeys) {
        const row = getDb().prepare("SELECT cwd FROM sessions WHERE session_key = ?").get(sk) as { cwd: string | null } | undefined;
        const p = sessionJsonlPath(row?.cwd ?? "", sk);
        if (existsSync(p) && !paths.includes(p)) paths.push(p);
      }
      const where = paths.length ? `\n  会话文件: ${paths.slice(0, 3).join(", ")}` : paths.length === 0 && t.sessionKeys.length ? `\n  会话文件: (未定位)` : "";
      out.push(`- T${t.id} [${t.projectId == null ? "无项目" : `p:${t.projectId}`}] ${t.status} ${cut(t.title, 70)}${t.goal ? `\n  目标: ${cut(t.goal, 90)}` : ""}${where}`);
    }
  }

  // 3. 日记
  const diary = listRecs("diary").map(recToDiary);
  const diaryRank = rankCut(diary, terms, lim, (d) => `${d.title} ${d.outcome ?? ""}`);
  if (diaryRank.length) {
    out.push("【日记】");
    for (const d of diaryRank) out.push(`- [${d.local_date} ${d.id}] ${cut(d.title, 80)}${d.outcome ? ` — ${cut(d.outcome, 60)}` : ""}`);
  }

  // 4. facts(global + 当前 scope, 含已归档; 命中 active -> recall++)
  const facts = listRecs("fact").map(recToFact).filter((f) => f.scope === "global" || f.scope === scope);
  const factRank = rankCut(facts, terms, lim, (f) => `${f.content} ${f.tags ?? ""}`);
  if (factRank.length) {
    markFactsRecalled(factRank.filter((f) => f.status === "active").map((f) => f.id));
    out.push("【记忆 facts】");
    for (const f of factRank) out.push(`- [${f.id}] ${f.scope === "global" ? "(全局) " : ""}${f.content}${f.status !== "active" ? ` {${f.status}}` : ""}`);
  }

  // 5. 教训(含 archived)
  const lessons = listRecs("lesson").map(recToLesson).filter((l) => l.scope === "global" || l.scope === scope);
  const lessonRank = rankCut(lessons, terms, lim, (l) => `${l.title} ${l.advice}`);
  if (lessonRank.length) {
    out.push("【教训】");
    for (const l of lessonRank) out.push(`- [${l.severity}${l.status !== "active" ? ` ${l.status}` : ""}] ${l.title} — ${cut(l.advice, 90)}`);
  }

  // 6. 项目台账(v7)
  const projRank = rankCut(listProjects(), terms, lim, (p) => `${p.slug} ${p.names.join(" ")} ${p.description}`);
  if (projRank.length) {
    out.push("【项目】");
    for (const p of projRank) {
      const others = p.names.filter((n) => n !== p.slug);
      out.push(`- ${p.slug} [${p.kind}]${p.description ? ` — ${cut(p.description, 60)}` : ""}${others.length ? ` (又名: ${others.join(" / ")})` : ""}${p.paths.length ? ` · 路径: ${p.paths[0]}` : ""}${p.repo ? ` · repo: ${p.repo}` : ""}`);
    }
  }

  // 7. 对话原文(v7 messages_fts; 长中文句拆 bigram 做 OR 召回+命中数排序)
  const msgRows = searchMessagesRanked(messageQueryTerms(q), lim);
  if (msgRows.length) {
    out.push("【对话原文】");
    for (const m of msgRows) {
      const d = m.local_date || m.ts.slice(0, 10);
      const modelTag = m.model ? ` ${m.model}` : "";
      const path = m.cwd ? sessionJsonlPath(m.cwd, m.session_key) : "";
      const where = path && existsSync(path) ? path : "(会话文件未定位)";
      out.push(`- [${d} #${m.seq}${modelTag}] ${m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.role}: ${cut(m.text, 90)} (会话文件: ${where})`);
    }
  }

  return out.length ? out.join("\n") : `无匹配(${q}): 会话/任务/日记/记忆/教训/项目/对话原文七类均未命中; 换个关键词再试(项目名、文件名、功能名)`;
}
