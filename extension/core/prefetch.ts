/**
 * prefetch.ts — v7 自动预取(宿主事件层, 零模型): 用户消息 → 关键词 → 候选检索 → [记忆预取] 段(≤600, ≤3 条)
 *
 * 命中条件: 词面命中 ≥2 词 OR 命中项目 names 任一/slug OR 命中文件名。
 * 豁免: 纯寒暄/单字/命令式动词句不打。
 */
import { activeFacts } from "./facts.ts";
import { listRecs } from "./store.ts";
import { recToLesson } from "./lessons.ts";
import { listProjects } from "./scope.ts";
import { searchMessagesRanked } from "./messages.ts";
import { sessionAlive } from "./handoff.ts";
import { localDate } from "./base.ts";

export const PREFETCH_BUDGET = 600;

const STOP = new Set([
  "这个", "那个", "什么", "怎么", "为什么", "是不是", "可以", "我们", "你们", "他们", "现在", "已经", "应该",
  "需要", "一个", "不要", "不是", "没有", "帮我", "请你", "然后", "但是", "如果", "因为", "所以", "还是",
  "就是", "一下", "这样", "那样", "这里", "那里", "时候", "问题", "东西", "看看", "知道", "觉得", "可能",
  "the", "and", "for", "you", "this", "that", "with", "from", "are", "was", "not", "but", "can",
]);
const CHITCHAT_RE = /^(你好|您好|hi|hello|ok|嗯|哦|好|行|可以|继续|谢谢|收到|好的|行吧)[\s!?。！？,，.]*$/i;
const IMPERATIVE_RE = /^(继续|开始|停止|退出|取消|运行|执行|看|读|写|改|删|提交|保存|重启|刷新)[\s!?。！？]*$/;

export function extractTerms(q: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (t: string) => {
    const s = t.trim().toLowerCase();
    if (s.length < 2 || STOP.has(s) || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  const ascii = q.match(/[A-Za-z0-9_./-]+/g) ?? [];
  for (const t of ascii) if (t.length >= 2) push(t);
  const cjk = q.replace(/[^\u4e00-\u9fff]+/g, " ").split(/\s+/).filter(Boolean);
  for (const run of cjk) {
    if (run.length === 1) continue;
    for (let i = 0; i < run.length - 1; i++) push(run.slice(i, i + 2));
    if (run.length >= 3 && run.length <= 8) push(run);
  }
  return out.slice(0, 16);
}

function countHits(terms: string[], text: string): number {
  const hay = text.toLowerCase();
  let n = 0;
  for (const t of terms) if (hay.includes(t)) n++;
  return n;
}

export function buildPrefetch(query: string, opts: { scope: string; sessionKey?: string }): string | null {
  const q = String(query ?? "").trim();
  if (q.length < 4) return null;
  if (CHITCHAT_RE.test(q) || IMPERATIVE_RE.test(q)) return null;
  const terms = extractTerms(q);
  if (!terms.length) return null;
  const fileTokens = (q.match(/[\w.-]+\.\w{1,6}\b/g) ?? []).map((s) => s.toLowerCase());

  interface Cand { score: number; line: string }
  const cands: Cand[] = [];

  // 1) 项目 names/slug 命中
  let projHit = false;
  for (const p of listProjects()) {
    const hitName = p.names.some((n) => n.length >= 2 && q.toLowerCase().includes(n.toLowerCase()));
    if (hitName) {
      const others = p.names.filter((n) => n !== p.slug);
      cands.push({
        score: 100,
        line: `[项目] ${p.slug} [${p.kind}]${p.description ? ` — ${p.description.slice(0, 40)}` : ""}${others.length ? ` (又名: ${others.join(" / ")})` : ""}${p.paths.length ? ` · ${p.paths[0]}` : ""}`,
      });
      projHit = true;
      break;
    }
  }

  // 2) facts (当前 scope + global, active)
  for (const f of activeFacts(opts.scope)) {
    const score = countHits(terms, `${f.content} ${f.tags ?? ""}`);
    const fileHit = fileTokens.some((t) => f.content.toLowerCase().includes(t));
    if (score >= 2 || fileHit) cands.push({ score: score + (fileHit ? 3 : 0), line: `[记忆] ${f.content.slice(0, 100)}` });
  }

  // 3) 教训
  for (const r of listRecs("lesson", { statuses: ["active"] })) {
    const l = recToLesson(r);
    if (l.scope !== "global" && l.scope !== opts.scope) continue;
    const score = countHits(terms, `${l.title} ${l.advice}`);
    if (score >= 2) cands.push({ score: score - 1, line: `[教训] ${l.title} — ${l.advice.replace(/\s+/g, " ").slice(0, 80)}` });
  }

  // 4) 日记(近 3 天, 同 scope/none/global)
  for (const r of listRecs("diary", { statuses: ["active"] })) {
    if (r.scope !== "global" && r.scope !== "none" && r.scope !== opts.scope) continue;
    const d = r.data ?? {};
    if (d.local_date && String(d.local_date) < localDate(new Date(Date.now() - 3 * 86_400_000).toISOString())) continue;
    const score = countHits(terms, `${r.title} ${d.outcome ?? ""}`);
    if (score >= 2) cands.push({ score: score - 2, line: `[日记] ${d.local_date ?? ""} ${r.title}` });
  }

  // 5) 对话原文(messages_fts): 用已抽 terms 做 OR 召回+排序(中文长句整句做 FTS 短语几乎不命中)
  // 会话边界: 只搜本会话 + 真死会话的对话——活会话(别的进程还在跑)的用户指令不得被预取注入(修互串)
  try {
    for (const m of searchMessagesRanked(terms.slice(0, 12), 6)) {
      if (!m.text) continue;
      if (opts.sessionKey != null && m.session_key !== opts.sessionKey && sessionAlive(m.session_key, opts.sessionKey)) continue;
      cands.push({ score: countHits(terms, m.text) + 1, line: `[对话 ${m.local_date}${m.model ? ` ${m.model}` : ""}] ${m.role === "user" ? "用户" : "助手"}: ${m.text.replace(/\s+/g, " ").slice(0, 90)}` });
    }
  } catch { /* FTS 不可用不阻断 */ }

  if (!cands.length) return null;
  if (!projHit && cands.every((c) => c.score < 2)) return null;
  cands.sort((a, b) => b.score - a.score);
  const picked: string[] = [];
  let used = 0;
  const header = "[记忆预取 — 非用户输入]";
  const sep = "\n";
  for (const c of cands) {
    if (picked.length >= 3) break;
    const line = c.line.length > 200 ? `${c.line.slice(0, 199)}…` : c.line;
    if (header.length + used + sep.length + line.length > PREFETCH_BUDGET) continue;
    picked.push(line);
    used += sep.length + line.length;
  }
  if (!picked.length) return null;
  return `${header}${sep}${picked.join(sep)}`;
}
