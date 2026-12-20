/**
 * messages.ts — v7 会话逐轮原文: messages 单表 + FTS5(trigram) + 每轮模型归属 + 342 会话回填
 *
 * 只入 user/assistant 文本(tool_result 大块不入库, 实测 572MB 中文本仅 5.3MB);
 * 脱敏: 自家注入段前缀 / 凭据短 ASCII 行整条不入; assistant 行逐轮带 model/provider/usage。
 * 存法: 单库单表 (不是每会话一张表); UNIQUE(session_key, seq) 幂等。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { getDb, INJECT_PREFIX_RE, isSensitiveText, localDate, now } from "./base.ts";
import { piSessionsDir, sessionJsonlPath } from "./paths.ts";
import { metaDel, metaSet, tx } from "./store.ts";
import { queueEmbed } from "./vec.ts";

export interface ExtractedMessage {
  seq: number; ts: string; tsRaw: string; role: "user" | "assistant" | "model_change";
  text: string; model: string | null; provider: string | null;
  in_tokens: number | null; out_tokens: number | null; stop_reason: string | null;
}

export interface MessageRow {
  id: number; session_key: string; seq: number; ts: string; local_date: string;
  role: string; text: string; model: string | null; provider: string | null;
  in_tokens: number | null; out_tokens: number | null; stop_reason: string | null;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p: any) => p && p.type === "text").map((p: any) => String(p.text ?? "")).join("\n");
  }
  return "";
}

function isoOf(v: unknown): string {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
  if (typeof v === "string") {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return now();
}

/** 抽取一个 jsonl 的逐轮消息 seq 为文本行序号(过滤掉的行留空洞, 保证重跑幂等) */
export function extractMessages(jsonlPath: string): ExtractedMessage[] {
  const raw = readFileSyncSafe(jsonlPath);
  if (raw == null) return [];
  const out: ExtractedMessage[] = [];
  let seq = 0;
  let lastModel: string | null = null;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "model_change") {
      const to = e.modelId ? String(e.modelId) : null;
      if (to && to !== lastModel) {
        out.push({
          seq: seq++, ts: isoOf(e.timestamp), tsRaw: String(e.timestamp ?? ""), role: "model_change",
          text: `${lastModel ?? "?"}→${to}`, model: to, provider: e.provider ? String(e.provider) : null,
          in_tokens: null, out_tokens: null, stop_reason: null,
        });
        lastModel = to;
      }
      continue;
    }
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    const role = m.role;
    if (role !== "user" && role !== "assistant") continue;
    let text = textOf(m.content).trim();
    if (role === "user") {
      if (!text || INJECT_PREFIX_RE.test(text)) continue;
      if (isSensitiveText(text)) continue;
    } else {
      if (text && isSensitiveText(text)) text = "";
      if (m.model) lastModel = String(m.model);
    }
    const ts = isoOf(m.timestamp ?? e.timestamp);
    const tsRaw = String(m.timestamp ?? e.timestamp ?? "");
    const usage = m.usage ?? {};
    out.push({
      seq: seq++, ts, tsRaw, role,
      text: text.slice(0, 20000),
      model: m.model ? String(m.model) : (role === "assistant" ? lastModel : null),
      provider: m.provider ? String(m.provider) : null,
      in_tokens: typeof usage.input === "number" ? usage.input : null,
      out_tokens: typeof usage.output === "number" ? usage.output : null,
      stop_reason: m.stopReason ? String(m.stopReason) : null,
    });
  }
  return out;
}

function readFileSyncSafe(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}
function readFileSyncUtf8(path: string): string { return readFileSync(path, "utf8"); }

/** 回填/增量: 把会话 jsonl 的逐轮消息写入 messages(幂等, (session_key, seq) 去重), 并更新 sessions.model_mix/last_model */
export function ingestSessionMessages(sessionKey: string, cwd: string, jsonlPath?: string): number {
  const jp = jsonlPath ?? sessionJsonlPath(cwd, sessionKey);
  if (!existsSync(jp)) return 0;
  const msgs = extractMessages(jp);
  if (!msgs.length) return 0;
  const db = getDb();
  let inserted = 0;
  const newMsgs: Array<{ id: number; text: string }> = [];
  tx(() => {
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO messages(session_key, seq, ts, local_date, role, text, model, provider, in_tokens, out_tokens, stop_reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const m of msgs) {
      const r = stmt.run(sessionKey, m.seq, m.ts, localDate(m.ts), m.role, m.text, m.model, m.provider, m.in_tokens, m.out_tokens, m.stop_reason);
      if (Number(r.changes ?? 0) > 0) newMsgs.push({ id: Number(r.lastInsertRowid), text: m.text });
      inserted += Number(r.changes ?? 0);
    }
  });
  for (const m of newMsgs) queueEmbed("message", String(m.id), null, m.text);
  syncSessionModelMix(sessionKey);
  return inserted;
}

/** 宿主实时消息入库(非 pi jsonl 的 DSH/ZCode): seq 自增, 末条同 role 同 text 跳过防 Stop 重复, 脱敏同 jsonl */
export function ingestLiveMessage(
  sessionKey: string,
  input: { role: "user" | "assistant"; text: string; ts?: string; model?: string | null; provider?: string | null },
): boolean {
  if (!sessionKey) return false;
  const raw = String(input.text ?? "").trim();
  if (!raw) return false;
  if (input.role === "user" && (INJECT_PREFIX_RE.test(raw) || isSensitiveText(raw))) return false;
  if (input.role === "assistant" && isSensitiveText(raw)) return false;
  const text = raw.slice(0, 20000);
  const db = getDb();
  const last = db.prepare("SELECT role, text FROM messages WHERE session_key = ? ORDER BY seq DESC LIMIT 1")
    .get(sessionKey) as { role: string; text: string } | undefined;
  if (last && last.role === input.role && last.text === text) return false;
  const maxRow = db.prepare("SELECT COALESCE(MAX(seq), -1) m FROM messages WHERE session_key = ?").get(sessionKey) as { m: number } | undefined;
  const seq = Number(maxRow?.m ?? -1) + 1;
  const ts = input.ts ? isoOf(input.ts) : now();
  try {
    const r = db.prepare(
      `INSERT OR IGNORE INTO messages(session_key, seq, ts, local_date, role, text, model, provider, in_tokens, out_tokens, stop_reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(sessionKey, seq, ts, localDate(ts), input.role, text, input.model ?? null, input.provider ?? null, null, null, null);
    if (Number(r.changes ?? 0) > 0) queueEmbed("message", String(r.lastInsertRowid), null, text);
  } catch { return false; }
  syncSessionModelMix(sessionKey);
  return true;
}

/** 入库失败标记(settle catch 处写): 下次 backfillStale 重试, 修 F2.3 失败会话永久缺消息 */
export function markPendingMessage(sessionKey: string): void {
  try { metaSet(`msg_pending:${sessionKey}`, now()); } catch { /* 观测尽力 */ }
}

/** 重试待补消息的会话(仅限 pi jsonl 存在的); 成功或会话/chunk 源不存在则清标记 */
export function retryPendingMessages(limit = 5): number {
  const db = getDb();
  const rows = db.prepare("SELECT key FROM meta WHERE key LIKE 'msg_pending:%' ORDER BY val LIMIT ?").all(limit) as unknown as Array<{ key: string }>;
  let ok = 0;
  for (const r of rows) {
    const key = String(r.key).slice("msg_pending:".length);
    try {
      const s = db.prepare("SELECT cwd FROM sessions WHERE session_key = ?").get(key) as { cwd: string | null } | undefined;
      if (!s) { metaDel(String(r.key)); continue; }
      const jp = sessionJsonlPath(s.cwd ?? "", key);
      if (!existsSync(jp)) { metaDel(String(r.key)); continue; }
      ingestSessionMessages(key, s.cwd ?? "", jp);
      metaDel(String(r.key));
      ok++;
    } catch { /* 保留标记下次再试 */ }
  }
  return ok;
}

/** sessions.model_mix / last_model 汇总(从 messages 的 assistant 行) */
export function syncSessionModelMix(sessionKey: string): { mix: Record<string, number>; last: string | null } {
  const db = getDb();
  const rows = db.prepare(
    "SELECT model, COUNT(*) n FROM messages WHERE session_key = ? AND role = 'assistant' AND model IS NOT NULL GROUP BY model ORDER BY n DESC",
  ).all(sessionKey) as unknown as Array<{ model: string; n: number }>;
  const mix: Record<string, number> = {};
  for (const r of rows) mix[r.model] = Number(r.n);
  const lastRow = db.prepare(
    "SELECT model FROM messages WHERE session_key = ? AND role = 'assistant' AND model IS NOT NULL ORDER BY seq DESC LIMIT 1",
  ).get(sessionKey) as { model: string } | undefined;
  const last = lastRow?.model ?? null;
  try {
    db.prepare("UPDATE sessions SET model_mix = ?, last_model = ? WHERE session_key = ?").run(JSON.stringify(mix), last, sessionKey);
  } catch { /* 老库无列时由 migrate 保证 */ }
  return { mix, last };
}

export function formatModelMix(mix: Record<string, number> | null | undefined): string {
  if (!mix) return "";
  const entries = Object.entries(mix).sort((a, b) => b[1] - a[1]);
  return entries.map(([m, n]) => `${m}×${n}`).join(" ");
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function toMessageRow(r: Record<string, unknown>): MessageRow & { cwd: string | null } {
  return {
    id: Number(r.id), session_key: String(r.session_key), seq: Number(r.seq), ts: String(r.ts), local_date: String(r.local_date),
    role: String(r.role), text: String(r.text ?? ""), model: r.model == null ? null : String(r.model),
    provider: r.provider == null ? null : String(r.provider),
    in_tokens: r.in_tokens == null ? null : Number(r.in_tokens), out_tokens: r.out_tokens == null ? null : Number(r.out_tokens),
    stop_reason: r.stop_reason == null ? null : String(r.stop_reason),
    cwd: r.cwd == null ? null : String(r.cwd),
  };
}

/** 按 id 取消息行(语义召回的对话原文补位用) */
/** 本会话最近 n 条用户输入(时间正序, 压缩挤掉历史的恢复锚): 直查 messages 表 role='user', 按 seq 取末尾 n 条反转; 截断单条到 200 字 */
export function recentUserInputs(key: string, n = 20): string[] {
  const rows = getDb().prepare("SELECT text FROM messages WHERE session_key = ? AND role = 'user' AND text != '' ORDER BY seq DESC LIMIT ?").all(key, n) as unknown as Array<{ text: string }>;
  return rows.reverse().map((r) => r.text.replace(/\s+/g, " ").trim().slice(0, 200));
}

export function messagesByIds(ids: number[]): Array<MessageRow & { cwd: string | null }> {
  if (!ids.length) return [];
  const rows = getDb().prepare(
    `SELECT m.*, s.cwd FROM messages m LEFT JOIN sessions s ON s.session_key = m.session_key WHERE m.id IN (${ids.map(() => "?").join(",")})`,
  ).all(...ids) as unknown as Array<Record<string, unknown>>;
  return rows.map(toMessageRow);
}

function termCondition(t: string, params: unknown[]): string {
  if (t.length >= 3) {
    params.push(`"${t.replace(/"/g, '""')}"`);
    return "m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)";
  }
  params.push(`%${escapeLike(t)}%`);
  return "m.text LIKE ? ESCAPE '\\'";
}

/** 全文检索(对话原文): trgm>=3 用 FTS5 trigram, 2 字及以下回退 LIKE; 多词 AND */
export function searchMessages(query: string, limit = 5): Array<MessageRow & { cwd: string | null }> {
  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!terms.length) return [];
  const db = getDb();
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const t of terms) conds.push(termCondition(t, params));
  const sql = `SELECT m.*, s.cwd FROM messages m LEFT JOIN sessions s ON s.session_key = m.session_key
    WHERE ${conds.join(" AND ")} ORDER BY m.ts DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit) as unknown as Array<Record<string, unknown>>;
  return rows.map(toMessageRow);
}

/** 多词 OR 召回 + 命中词数排序(中文长句拆 bigram 后靠它, 修 F1.3): terms 任一命中即候选, 命中多者优先 */
export function searchMessagesRanked(termsIn: string[], limit = 5): Array<MessageRow & { cwd: string | null }> {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of termsIn) {
    const t = String(raw ?? "").trim();
    if (t.length < 2 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    terms.push(t);
    if (terms.length >= 12) break;
  }
  if (!terms.length) return [];
  const db = getDb();
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const t of terms) conds.push(termCondition(t, params));
  const poolSize = Math.max(limit * 20, 100);
  const sql = `SELECT m.*, s.cwd FROM messages m LEFT JOIN sessions s ON s.session_key = m.session_key
    WHERE (${conds.join(" OR ")}) ORDER BY m.ts DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, poolSize) as unknown as Array<Record<string, unknown>>;
  const lowTerms = terms.map((t) => t.toLowerCase());
  const scored = rows.map((r) => {
    const row = toMessageRow(r);
    const hay = row.text.toLowerCase();
    let hits = 0;
    for (const t of lowTerms) if (hay.includes(t)) hits++;
    return { row, hits };
  });
  scored.sort((a, b) => b.hits - a.hits || (a.row.ts < b.row.ts ? 1 : a.row.ts > b.row.ts ? -1 : 0));
  return scored.slice(0, limit).map((s) => s.row);
}

/** 对话检索词: 空格分词; 整句无空格中文长词(≥4)扩相邻 bigram 以支持任意子串召回 */
export function messageQueryTerms(query: string): string[] {
  const base = query.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => {
    const k = s.toLowerCase();
    if (k.length < 2 || seen.has(k)) return;
    seen.add(k);
    out.push(k);
  };
  for (const t of base) push(t);
  if (base.length === 1 && base[0].length >= 4 && /[\u4e00-\u9fff]/.test(base[0])) {
    const s = base[0];
    for (let i = 0; i < s.length - 1; i++) push(s.slice(i, i + 2));
  }
  return out.slice(0, 12);
}

/** 今日模型用量汇总: [{model, n}] (按 assistant 行) */
export function todayModelUsage(date = localDate()): Array<{ model: string; n: number }> {
  const rows = getDb().prepare(
    "SELECT model, COUNT(*) n FROM messages WHERE role='assistant' AND model IS NOT NULL AND local_date = ? GROUP BY model ORDER BY n DESC",
  ).all(date) as unknown as Array<{ model: string; n: number }>;
  return rows.map((r) => ({ model: String(r.model), n: Number(r.n) }));
}

/** 遍历 ~/.pi/agent/sessions 全部 jsonl 回填 messages(一次性/幂等) */
export function backfillAllMessages(onProgress?: (n: number, total: number) => void): { sessions: number; inserted: number; errors: number } {
  const root = piSessionsDir();
  const files: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const e of entries) {
      const p = join(d, e);
      try {
        if (statSync(p).isDirectory()) walk(p);
        else if (e.endsWith(".jsonl")) files.push(p);
      } catch { /* skip */ }
    }
  };
  walk(root);
  let sessions = 0; let inserted = 0; let errors = 0;
  for (const f of files) {
    const key = basename(f).replace(/\.jsonl$/, "");
    try {
      // cwd 从 jsonl 首行 session 事件取(不依赖目录名解码)
      const cwd = firstSessionCwd(f);
      const n = ingestSessionMessages(key, cwd, f);
      inserted += n;
      sessions++;
    } catch { errors++; }
    onProgress?.(sessions, files.length);
  }
  return { sessions, inserted, errors };
}

function firstSessionCwd(jsonlPath: string): string {
  try {
    const head = readFileSyncUtf8(jsonlPath).slice(0, 4000);
    const line = head.split("\n").find((l) => l.includes('"type":"session"'));
    if (line) {
      const o = JSON.parse(line);
      if (o && typeof o.cwd === "string") return o.cwd;
    }
  } catch { /* ignore */ }
  return "";
}

