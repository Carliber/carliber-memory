/**
 * recall.ts — 七类检索唯一入口 (v6 §10 + v7 + v7.3 双路召回): 会话 / 任务 / 日记 / facts / 教训 / 项目 / 对话原文
 * 关键词路: 每类 ≤5; 空格分词 OR 候选; 命中词多者优先; 会话给 jsonl 绝对路径; facts 命中 recall++(恢复曝光)。
 * 语义路 (v7.3): searchAllAsync 先算查询向量(vec0 KNN), 按 kind 分桶注入 searchAll 各段补位({语义}标记),
 *   改述/换说法也能命中; 模型缺失/向量空 -> 纯关键词, 行为与旧版一致。scope 过滤与关键词路同规则。
 */
import { existsSync } from "node:fs";
import { getDb, localTime } from "./base.ts";
import { listRecs } from "./store.ts";
import { markFactsRecalled, recToDiary, recToFact } from "./facts.ts";
import { recToLesson } from "./lessons.ts";
import { recToTask } from "./tasks.ts";
import { sessionJsonlPath } from "./paths.ts";
import { listProjects } from "./scope.ts";
import { formatModelMix, messageQueryTerms, messagesByIds, searchMessagesRanked } from "./messages.ts";
import { embedTexts } from "./embedding.ts";
import { ensureBackfill, knnSearch, type VecHit } from "./vec.ts";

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

// ---------- 语义补位 (v7.3) ----------

/** kind → 距离升序命中(vec0 KNN, distance<1.1 已过滤) */
type SemMap = Map<string, VecHit[]>;

/** 关键词排序结果补语义位: 返回合并行 + 语义补位的 ref 集(渲染加 {语义} 标记) */
function semTopUp<T>(kind: string, rows: T[], ranked: T[], sem: SemMap | undefined, refOf: (x: T) => string, lim: number): { rows: T[]; semRefs: Set<string> } {
  const semRefs = new Set<string>();
  if (!sem || ranked.length >= lim) return { rows: ranked, semRefs };
  const hits = sem.get(kind);
  if (!hits?.length) return { rows: ranked, semRefs };
  const got = new Set(ranked.map(refOf));
  const out = [...ranked];
  for (const h of hits) {
    if (out.length >= lim) break;
    if (got.has(h.ref)) continue;
    const row = rows.find((x) => refOf(x) === h.ref);
    if (row) { out.push(row); got.add(h.ref); semRefs.add(h.ref); }
  }
  return { rows: out, semRefs };
}

export function searchAll(query: string, opts: { scope: string; limitPerKind?: number }, sem?: SemMap): string {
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
  const sessSem = semTopUp("session", sessRows, sessRank, sem, (s) => s.k, lim);
  if (sessSem.rows.length) {
    out.push("【会话】");
    for (const s of sessSem.rows) {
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
      out.push(`- ${span} ${goal || cut(s.summary, 90)}${mix}${sessSem.semRefs.has(s.k) ? " {语义}" : ""}${arts.length ? `\n  产物: ${arts.slice(-3).join(", ")}` : ""}\n  会话文件: ${where}`);
    }
  }

  // 2. 任务
  const tasks = listRecs("task").map(recToTask);
  const taskRank = rankCut(tasks, terms, lim, (t) => `${t.title} ${t.goal ?? ""}`);
  const taskSem = semTopUp("task", tasks, taskRank, sem, (t) => t.recId, lim);
  if (taskSem.rows.length) {
    out.push("【任务】");
    for (const t of taskSem.rows) {
      // v7: 任务行附会话文件绝对路径(session_keys -> sessions.cwd -> jsonl; 跨会话列多个)
      const paths: string[] = [];
      for (const sk of t.sessionKeys) {
        const row = getDb().prepare("SELECT cwd FROM sessions WHERE session_key = ?").get(sk) as { cwd: string | null } | undefined;
        const p = sessionJsonlPath(row?.cwd ?? "", sk);
        if (existsSync(p) && !paths.includes(p)) paths.push(p);
      }
      const where = paths.length ? `\n  会话文件: ${paths.slice(0, 3).join(", ")}` : paths.length === 0 && t.sessionKeys.length ? `\n  会话文件: (未定位)` : "";
      out.push(`- T${t.id} [${t.projectId == null ? "无项目" : `p:${t.projectId}`}] ${t.status} ${cut(t.title, 70)}${taskSem.semRefs.has(t.recId) ? " {语义}" : ""}${t.goal ? `\n  目标: ${cut(t.goal, 90)}` : ""}${where}`);
    }
  }

  // 3. 日记
  const diary = listRecs("diary").map(recToDiary);
  const diaryRank = rankCut(diary, terms, lim, (d) => `${d.title} ${d.outcome ?? ""}`);
  const diarySem = semTopUp("diary", diary, diaryRank, sem, (d) => d.id, lim);
  if (diarySem.rows.length) {
    out.push("【日记】");
    for (const d of diarySem.rows) out.push(`- [${d.local_date} ${d.id}] ${cut(d.title, 80)}${d.outcome ? ` — ${cut(d.outcome, 60)}` : ""}${diarySem.semRefs.has(d.id) ? " {语义}" : ""}`);
  }

  // 4. facts(global + 当前 scope, 含已归档; 命中 active -> recall++; 语义补位同样恢复曝光)
  const facts = listRecs("fact").map(recToFact).filter((f) => f.scope === "global" || f.scope === scope);
  const factRank = rankCut(facts, terms, lim, (f) => `${f.content} ${f.tags ?? ""}`);
  const factSem = semTopUp("fact", facts, factRank, sem, (f) => f.id, lim);
  if (factSem.rows.length) {
    markFactsRecalled(factSem.rows.filter((f) => f.status === "active").map((f) => f.id));
    out.push("【记忆 facts】");
    for (const f of factSem.rows) out.push(`- [${f.id}] ${f.scope === "global" ? "(全局) " : ""}${f.content}${factSem.semRefs.has(f.id) ? " {语义}" : ""}${f.status !== "active" ? ` {${f.status}}` : ""}`);
  }

  // 5. 教训(含 archived)
  const lessons = listRecs("lesson").map(recToLesson).filter((l) => l.scope === "global" || l.scope === scope);
  const lessonRank = rankCut(lessons, terms, lim, (l) => `${l.title} ${l.advice}`);
  const lessonSem = semTopUp("lesson", lessons, lessonRank, sem, (l) => l.id, lim);
  if (lessonSem.rows.length) {
    out.push("【教训】");
    for (const l of lessonSem.rows) out.push(`- [${l.severity}${l.status !== "active" ? ` ${l.status}` : ""}] ${l.title} — ${cut(l.advice, 90)}${lessonSem.semRefs.has(l.id) ? " {语义}" : ""}`);
  }

  // 6. 项目台账(v7)
  const projRank = rankCut(listProjects(), terms, lim, (p) => `${p.slug} ${p.names.join(" ")} ${p.description}`);
  const projSem = semTopUp("project", listProjects(), projRank, sem, (p) => `p:${p.id}`, lim);
  if (projSem.rows.length) {
    out.push("【项目】");
    for (const p of projSem.rows) {
      const others = p.names.filter((n) => n !== p.slug);
      out.push(`- ${p.slug} [${p.kind}]${p.description ? ` — ${cut(p.description, 60)}` : ""}${others.length ? ` (又名: ${others.join(" / ")})` : ""}${p.paths.length ? ` · 路径: ${p.paths[0]}` : ""}${p.repo ? ` · repo: ${p.repo}` : ""}${projSem.semRefs.has(`p:${p.id}`) ? " {语义}" : ""}`);
    }
  }

  // 7. 对话原文(v7 messages_fts; 长中文句拆 bigram 做 OR 召回+命中数排序; v7.3 语义补位按 KNN 距离序)
  const msgRows = searchMessagesRanked(messageQueryTerms(q), lim);
  if (sem?.has("message")) {
    const ftsIds = new Set(msgRows.map((m) => m.id));
    const semIds = sem.get("message")!.filter((h) => !ftsIds.has(Number(h.ref))).slice(0, Math.max(0, lim - msgRows.length)).map((h) => Number(h.ref));
    const semRows = messagesByIds(semIds);
    msgRows.push(...semRows);
  }
  if (msgRows.length) {
    out.push("【对话原文】");
    const semIds = new Set(sem?.get("message")?.map((h) => Number(h.ref)) ?? []);
    for (const m of msgRows) {
      const d = m.local_date || m.ts.slice(0, 10);
      const modelTag = m.model ? ` ${m.model}` : "";
      const path = m.cwd ? sessionJsonlPath(m.cwd, m.session_key) : "";
      const where = path && existsSync(path) ? path : "(会话文件未定位)";
      out.push(`- [${d} #${m.seq}${modelTag}] ${m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.role}: ${cut(m.text, 90)} (会话文件: ${where})${semIds.has(m.id) ? " {语义}" : ""}`);
    }
  }

  return out.length ? out.join("\n") : `无匹配(${q}): 会话/任务/日记/记忆/教训/项目/对话原文七类均未命中; 换个关键词再试(项目名、文件名、功能名)`;
}

/** 双路召回: 关键词 + 语义(vec0 KNN, 改述可命中); 模型缺失/向量空 -> 纯关键词 */
export async function searchAllAsync(query: string, opts: { scope: string; limitPerKind?: number }): Promise<string> {
  ensureBackfill(); // 首次语义调用启动存量回填(后台, 幂等)
  let sem: SemMap | undefined;
  try {
    const qv = await embedTexts([query.trim().slice(0, 400)]);
    if (qv?.[0]) {
      const scope = opts.scope || "none";
      const hits = knnSearch(qv[0], 80, {
        scopeOk: (kind, esc) => (kind === "fact" || kind === "lesson") ? (esc === "global" || esc === scope) : true,
      }).filter((h) => h.distance < 1.2); // L2; 归一化向量下 ≈ 余弦 ≥0.28(实测相关改述对 0.3-0.66, 无关对 <0.25)
      if (hits.length) {
        sem = new Map();
        for (const h of hits) {
          if (!sem.has(h.kind)) sem.set(h.kind, []);
          sem.get(h.kind)!.push(h);
        }
      }
    }
  } catch { /* 语义路尽力: 失败退关键词 */ }
  return searchAll(query, opts, sem);
}
