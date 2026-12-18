/**
 * messages.ts — v7 会话逐轮原文: messages 单表 + FTS5(trigram) + 每轮模型归属 + 342 会话回填
 *
 * 只入 user/assistant 文本(tool_result 大块不入库, 实测 572MB 中文本仅 5.3MB);
 * 脱敏: 自家注入段前缀 / 凭据短 ASCII 行整条不入; assistant 行逐轮带 model/provider/usage。
 * 存法: 单库单表 (不是每会话一张表); UNIQUE(session_key, seq) 幂等。
 */
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, join } from "node:path";
import { getDb, INJECT_PREFIX_RE, isSensitiveText, localDate, now } from "./base.ts";
import { piSessionsDir, sessionJsonlPath } from "./paths.ts";
import { tx } from "./store.ts";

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
  tx(() => {
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO messages(session_key, seq, ts, local_date, role, text, model, provider, in_tokens, out_tokens, stop_reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const m of msgs) {
      const r = stmt.run(sessionKey, m.seq, m.ts, localDate(m.ts), m.role, m.text, m.model, m.provider, m.in_tokens, m.out_tokens, m.stop_reason);
      inserted += Number(r.changes ?? 0);
    }
  });
  syncSessionModelMix(sessionKey);
  return inserted;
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

/** 全文检索(对话原文): trgm>=3 用 FTS5 trigram, 2 字及以下回退 LIKE; 多词 AND */
export function searchMessages(query: string, limit = 5): Array<MessageRow & { cwd: string | null }> {
  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!terms.length) return [];
  const db = getDb();
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const t of terms) {
    if (t.length >= 3) {
      conds.push("m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)");
      params.push(`"${t.replace(/"/g, '""')}"`);
    } else {
      conds.push("m.text LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(t)}%`);
    }
  }
  const sql = `SELECT m.*, s.cwd FROM messages m LEFT JOIN sessions s ON s.session_key = m.session_key
    WHERE ${conds.join(" AND ")} ORDER BY m.ts DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id), session_key: String(r.session_key), seq: Number(r.seq), ts: String(r.ts), local_date: String(r.local_date),
    role: String(r.role), text: String(r.text ?? ""), model: r.model == null ? null : String(r.model),
    provider: r.provider == null ? null : String(r.provider),
    in_tokens: r.in_tokens == null ? null : Number(r.in_tokens), out_tokens: r.out_tokens == null ? null : Number(r.out_tokens),
    stop_reason: r.stop_reason == null ? null : String(r.stop_reason),
    cwd: r.cwd == null ? null : String(r.cwd),
  }));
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

/** 流式扫一遍(大文件也不全读内存) —— 目前解析用 readFileSync, 单文件最大 ~100MB 可接受 */
export async function countJsonlLines(jsonlPath: string): Promise<number> {
  let n = 0;
  const rl = createInterface({ input: createReadStream(jsonlPath, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const _ of rl) n++;
  return n;
}
