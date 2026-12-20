/**
 * store.ts — records / events 基础读写 + 事件回放 + meta (v6 §3)
 *
 * 约定: records 的状态只能经 updateRec / counterInc / insertRec 改, 每次变更同事务追加一条 event,
 * 实质变更(创建/状态/合并等) payload 带完整 prev 快照, revertLast(recordId) 恢复到最近一次实质变更前 (§3.3 / P11);
 * 例外: 计数事件(record.counter)瘦身只带 field/delta 不带快照, revert 跳过计数恢复到上一条实质变更, 事件表不随命中膨胀。
 */
import { getDb, KIND_TABLES, now } from "./base.ts";
import { queueEmbed, recordEmbedText } from "./vec.ts";

/** kind → 表名(白名单, 未知即环境故障抛错) */
function tableOfKind(kind: string): string {
  const t = KIND_TABLES[kind];
  if (!t) throw new Error(`[carliber-memory] 未知记录 kind: ${kind}(表白名单 ${Object.keys(KIND_TABLES).join("/")})`);
  return t;
}
/** id 前缀 → kind(v7.4 拆表后 getRec/updateRec/counterInc/revertLast 的路由键) */
function kindOfId(id: string): string {
  const m: Record<string, string> = { T: "task", f: "fact", d: "diary", l: "lesson", p: "project", n: "note" };
  const k = m[id[0]];
  if (!k) throw new Error(`[carliber-memory] 无法路由记录 id: ${id}(前缀不在 T/f/d/l/p/n)`);
  return k;
}

/** 语义向量挂点: 文本未变时 queueEmbed 内部跳过 */
function embedRecOnChange(r: Rec): void {
  try {
    const t = recordEmbedText(r.kind, r.title, r.body, r.data);
    if (t) queueEmbed(r.kind, r.id, r.scope, t);
  } catch { /* 语义通道尽力: 不影响主写 */ }
}

export interface Rec {
  id: string; kind: string; scope: string; status: string;
  title: string; body: string | null; data: any; counters: any;
  created_at: string; updated_at: string | null; version: number;
}

export interface EventRow {
  id: number; ts: string; type: string; record_id: string | null;
  scope: string | null; session_key: string | null; actor: string; payload: any;
}

function parseJson(v: unknown, d: any): any {
  try { return v ? JSON.parse(String(v)) : d; } catch { return d; }
}

function rowToRec(r: Record<string, unknown>, kind: string): Rec {
  return {
    id: String(r.id), kind, scope: String(r.scope), status: String(r.status),
    title: String(r.title), body: r.body == null ? null : String(r.body),
    data: parseJson(r.data, {}), counters: parseJson(r.counters, {}),
    created_at: String(r.created_at), updated_at: r.updated_at == null ? null : String(r.updated_at),
    version: Number(r.version ?? 1),
  };
}

export function snapshotOf(r: Rec): Rec {
  return {
    ...r, data: JSON.parse(JSON.stringify(r.data ?? {})), counters: JSON.parse(JSON.stringify(r.counters ?? {})),
  };
}

let txDepth = 0;
/** 事务: 嵌套调用借外层事务直接执行(内层抛错自然传播到外层 ROLLBACK); 仅顶层 BEGIN/COMMIT */
export function tx<T>(fn: () => T): T {
  if (txDepth > 0) return fn();
  const db = getDb();
  db.exec("BEGIN");
  txDepth = 1;
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { txDepth = 0; }
}

export function getRec(id: string): Rec | undefined {
  const kind = kindOfId(id);
  const r = getDb().prepare(`SELECT * FROM ${tableOfKind(kind)} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  return r ? rowToRec(r, kind) : undefined;
}

export function listRecs(kind: string, opts: { scopes?: string[]; statuses?: string[] } = {}): Rec[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.scopes && opts.scopes.length) {
    where.push(`scope IN (${opts.scopes.map(() => "?").join(",")})`);
    params.push(...opts.scopes);
  }
  if (opts.statuses && opts.statuses.length) {
    where.push(`status IN (${opts.statuses.map(() => "?").join(",")})`);
    params.push(...opts.statuses);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const rows = getDb().prepare(`SELECT * FROM ${tableOfKind(kind)}${whereSql} ORDER BY rowid`).all(...params) as unknown as Record<string, unknown>[];
  return rows.map((r) => rowToRec(r, kind));
}

export function appendEvent(input: {
  type: string; recordId?: string | null; scope?: string | null;
  sessionKey?: string | null; actor?: string; payload?: unknown;
}): number {
  const r = getDb().prepare(
    "INSERT INTO events(ts, type, record_id, scope, session_key, actor, payload) VALUES (?,?,?,?,?,?,?)",
  ).run(now(), input.type, input.recordId ?? null, input.scope ?? null, input.sessionKey ?? null, input.actor ?? "system", JSON.stringify(input.payload ?? {}));
  return Number(r.lastInsertRowid);
}

export function listEvents(recordId: string, limit = 50): EventRow[] {
  const rows = getDb().prepare("SELECT * FROM events WHERE record_id = ? ORDER BY id DESC LIMIT ?").all(recordId, limit) as unknown as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id), ts: String(r.ts), type: String(r.type),
    record_id: r.record_id == null ? null : String(r.record_id),
    scope: r.scope == null ? null : String(r.scope),
    session_key: r.session_key == null ? null : String(r.session_key),
    actor: String(r.actor), payload: parseJson(r.payload, {}),
  }));
}

export function insertRec(input: {
  id: string; kind: string; scope: string; status?: string; title: string;
  body?: string | null; data?: any; counters?: any; actor?: string; eventType?: string;
}): Rec {
  const rec: Rec = {
    id: input.id, kind: input.kind, scope: input.scope, status: input.status ?? "active",
    title: input.title, body: input.body ?? null,
    data: input.data ?? {}, counters: input.counters ?? {},
    created_at: now(), updated_at: null, version: 1,
  };
  tx(() => {
    getDb().prepare(
      `INSERT INTO ${tableOfKind(rec.kind)}(id, scope, status, title, body, data, counters, created_at, updated_at, version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(rec.id, rec.scope, rec.status, rec.title, rec.body, JSON.stringify(rec.data), JSON.stringify(rec.counters), rec.created_at, null, 1);
    appendEvent({
      type: input.eventType ?? "record.created", recordId: rec.id, scope: rec.scope,
      actor: input.actor ?? "system", payload: { prev: null, after: snapshotOf(rec) },
    });
  });
  embedRecOnChange(rec);
  return rec;
}

export type RecPatch = Partial<Pick<Rec, "title" | "body" | "data" | "status" | "scope" | "counters">>;

/** 唯一状态变更入口: 更新字段 + version+1 + 同事务追加带 prev 快照的事件 */
export function updateRec(
  id: string,
  patch: RecPatch,
  meta: { type: string; actor?: string; sessionKey?: string; extra?: Record<string, unknown> } = { type: "record.status" },
): Rec | undefined {
  const cur = getRec(id);
  if (!cur) return undefined;
  const prev = snapshotOf(cur);
  const next: Rec = {
    ...prev, ...patch,
    data: patch.data !== undefined ? patch.data : prev.data,
    counters: patch.counters !== undefined ? patch.counters : prev.counters,
    updated_at: now(), version: prev.version + 1,
  };
  tx(() => {
    getDb().prepare(
      `UPDATE ${tableOfKind(kindOfId(id))} SET title=?, body=?, data=?, counters=?, status=?, scope=?, updated_at=?, version=? WHERE id=?`,
    ).run(next.title, next.body, JSON.stringify(next.data), JSON.stringify(next.counters), next.status, next.scope, next.updated_at, next.version, id);
    appendEvent({
      type: meta.type, recordId: id, scope: next.scope, sessionKey: meta.sessionKey ?? null,
      actor: meta.actor ?? "system", payload: { prev, after: snapshotOf(next), ...(meta.extra ?? {}) },
    });
  });
  embedRecOnChange(next);
  return next;
}

/** 计数变更: 不改 updated_at(排序不被命中污染), 同样留事件可回放 */
export function counterInc(id: string, field: string, delta = 1, extra: Record<string, unknown> = {}): Rec | undefined {
  const cur = getRec(id);
  if (!cur) return undefined;
  const prev = snapshotOf(cur);
  const c = { ...(cur.counters ?? {}) };
  c[field] = Number(c[field] ?? 0) + delta;
  tx(() => {
    getDb().prepare(`UPDATE ${tableOfKind(kindOfId(id))} SET counters = ?, version = ? WHERE id = ?`).run(JSON.stringify(c), prev.version + 1, id);
    // 瘦身: 计数事件只记字段与增量(semanticToHit 依赖 field/snippet), 不带 prev/after 全量快照; revertLast 跳过计数事件恢复到上一条实质变更
    appendEvent({
      type: "record.counter", recordId: id, scope: cur.scope, actor: "system",
      payload: { field, delta, ...extra },
    });
  });
  return getRec(id);
}

/** 一句话撤销: 恢复该记录最近一次非 revert 变更前的快照 */
export function revertLast(id: string, actor = "user"): { ok: true; rec: Rec } | { ok: false; error: string } {
  const cur = getRec(id);
  if (!cur) return { ok: false, error: `无记录 ${id}` };
  const events = getDb().prepare("SELECT * FROM events WHERE record_id = ? ORDER BY id DESC").all(id) as unknown as Record<string, unknown>[];
  let revertedUpTo = 0;
  for (const e of events) {
    if (String(e.type) === "revert.done") {
      const p = parseJson(e.payload, {});
      revertedUpTo = Math.max(revertedUpTo, Number(p.reverted_event ?? 0));
      break;
    }
  }
  const target = events.find((e) => {
    const idNum = Number(e.id);
    if (idNum <= revertedUpTo) return false;
    const t = String(e.type);
    if (t.startsWith("revert.")) return false;
    const p = parseJson(e.payload, {});
    return p && typeof p === "object" && "prev" in p;
  });
  if (!target) return { ok: false, error: "无可撤销的变更" };
  const p = parseJson(target.payload, {});
  const prev = p.prev as Rec | null;
  const nextVersion = cur.version + 1;
  const targetRow = getDb().prepare(`SELECT * FROM ${tableOfKind(kindOfId(id))} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!targetRow) return { ok: false, error: `无记录 ${id}` };
  const restored: Rec = prev
    ? {
      id: prev.id, kind: prev.kind, scope: prev.scope, status: prev.status, title: prev.title,
      body: prev.body ?? null, data: prev.data ?? {}, counters: prev.counters ?? {},
      created_at: prev.created_at, updated_at: now(), version: nextVersion,
    }
    : { ...cur, updated_at: now(), version: nextVersion };
  tx(() => {
    if (prev) {
      getDb().prepare(
        `UPDATE ${tableOfKind(kindOfId(id))} SET scope=?, status=?, title=?, body=?, data=?, counters=?, updated_at=?, version=? WHERE id=?`,
      ).run(restored.scope, restored.status, restored.title, restored.body, JSON.stringify(restored.data), JSON.stringify(restored.counters), restored.updated_at, restored.version, id);
    }
    appendEvent({
      type: "revert.done", recordId: id, scope: cur.scope, actor,
      payload: { reverted_event: Number(target.id), prev: snapshotOf(cur), after: snapshotOf(restored) },
    });
  });
  return { ok: true, rec: getRec(id) as Rec };
}

// ---------- meta ----------

export function metaGet(key: string): string | null {
  const r = getDb().prepare("SELECT val FROM meta WHERE key = ?").get(key) as { val: string } | undefined;
  return r?.val ?? null;
}
export function metaSet(key: string, val: string): void {
  getDb().prepare("INSERT OR REPLACE INTO meta(key, val) VALUES (?,?)").run(key, val);
}
export function metaDel(key: string): void {
  getDb().prepare("DELETE FROM meta WHERE key = ?").run(key);
}
export function nextSeq(key: string): number {
  const n = Number(metaGet(key) ?? 0) + 1;
  metaSet(key, String(n));
  return n;
}
