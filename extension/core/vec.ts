/**
 * vec.ts — 语义向量存取: embeddings 溯源表 + embeddings_vec(vec0) + 异步写队列 + 存量回填
 * 纪律: 写入路径一律 queueEmbed(异步攒批, 不阻塞同步调用); 查询走 knnSearch(双路召回的语义路)。
 * 坑: vec0 虚拟表 rowid 不能用 ? 参数绑定(node:sqlite 绑定报非整数), rowid 一律 SQL 字面量(内部整数, 无注入面);
 *      向量以 Float32Array 的底层 buffer 作 BLOB 绑定, MATCH 参数同样绑定可行。
 * 模型缺失: flush 即清队列(退关键词, 不堆积); KNN 返回空 —— recall 自动退回纯关键词。
 */
import { getDb, now } from "./base.ts";
import { tx } from "./store.ts";
import { embedTexts } from "./embedding.ts";

export interface VecHit { kind: string; ref: string; text: string; distance: number }

/** records 五类的语义文本(与回填一致); 其他 kind 不 embed 返回 null */
export function recordEmbedText(kind: string, title: string, body: string | null, data: unknown): string | null {
  if (!["fact", "diary", "lesson", "task", "project"].includes(kind)) return null;
  let t = `${title} ${body ?? ""}`.trim();
  if (kind === "project") {
    const d = data as { names?: unknown } | null;
    t = `${Array.isArray(d?.names) ? (d!.names as unknown[]).join(" ") : ""} ${t}`.trim();
  }
  return t || null;
}

/** 会话语义文本: summary + handoff.goal */
export function sessionEmbedText(summary: string | null, handoff: string | null): string | null {
  let goal = "";
  try { goal = handoff ? String(JSON.parse(handoff).goal ?? "") : ""; } catch { /* 用 summary */ }
  return `${summary ?? ""} ${goal}`.trim() || null;
}

// ---------- 写入(同步 upsert + 异步队列) ----------

/** 覆盖式写入一条向量; vec0 rowid 用字面量(见文件头坑注) */
function upsertRaw(kind: string, ref: string, scope: string | null, text: string, vec: Float32Array): void {
  const db = getDb();
  tx(() => {
    const old = db.prepare("SELECT id FROM embeddings WHERE kind = ? AND ref = ?").get(kind, ref) as { id: number } | undefined;
    if (old) {
      db.exec(`DELETE FROM embeddings_vec WHERE rowid = ${Number(old.id)}`);
      db.prepare("DELETE FROM embeddings WHERE id = ?").run(old.id);
    }
    const r = db.prepare("INSERT INTO embeddings(kind, ref, scope, text, updated_at) VALUES (?,?,?,?,?)")
      .run(kind, ref, scope, text, now());
    const id = Number(r.lastInsertRowid);
    db.prepare(`INSERT INTO embeddings_vec(rowid, embedding) VALUES (${id}, ?)`)
      .run(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  });
}

// ---------- KNN 查询 ----------

/** 语义近邻: KNN k 条 -> JS 按 kind/scope 过滤; distance = L2(归一化向量下越小越近) */
export function knnSearch(q: Float32Array, k: number, filter?: { kinds?: string[]; scopeOk?: (kind: string, scope: string | null) => boolean }): VecHit[] {
  const db = getDb();
  const rows = db.prepare(
    "SELECT e.kind kind, e.ref ref, e.scope scope, e.text text, v.distance distance FROM embeddings_vec v JOIN embeddings e ON e.id = v.rowid WHERE v.embedding MATCH ? AND k = ? ORDER BY distance",
  ).all(new Uint8Array(q.buffer, q.byteOffset, q.byteLength), k) as unknown as Array<{ kind: string; ref: string; scope: string | null; text: string; distance: number }>;
  return rows
    .filter((r) => filter?.kinds ? filter.kinds.includes(r.kind) : true)
    .filter((r) => filter?.scopeOk ? filter.scopeOk(r.kind, r.scope) : true)
    .map((r) => ({ kind: r.kind, ref: r.ref, text: r.text, distance: Number(r.distance) }));
}

// ---------- 异步写队列 ----------

const queue = new Map<string, { kind: string; ref: string; scope: string | null; text: string }>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;

/** 写路径入口: 攒批(8 条或 400ms)后台算向量; 文本未变跳过(高频 updateRec 防重复计算); 模型缺失时清队列退关键词 */
export function queueEmbed(kind: string, ref: string, scope: string | null, text: string): void {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return;
  try {
    const cur = getDb().prepare("SELECT text FROM embeddings WHERE kind = ? AND ref = ?").get(kind, ref) as { text: string } | undefined;
    if (cur && cur.text === t.slice(0, 400)) return;
  } catch { /* 表未建等极端情况: 仍入队, flush 报错 */ }
  queue.set(`${kind}\0${ref}`, { kind, ref, scope, text: t.slice(0, 400) });
  if (queue.size >= 8) { void flush(); return; }
  if (!flushTimer) {
    flushTimer = setTimeout(() => { flushTimer = null; void flush(); }, 400);
    flushTimer.unref?.(); // 不阻塞进程退出(测试/短生命周宿主)
  }
}

export function pendingEmbedCount(): number { return queue.size; }

async function flush(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    while (queue.size) {
      const batch = [...queue.values()].slice(0, 16);
      for (const b of batch) queue.delete(`${b.kind}\0${b.ref}`);
      const vecs = await embedTexts(batch.map((b) => b.text));
      if (!vecs) { queue.clear(); return; } // 语义通道禁用: 丢弃(下次写入重试), 关键词不受影响
      for (const [i, b] of batch.entries()) upsertRaw(b.kind, b.ref, b.scope, b.text, vecs[i]);
    }
  } catch (e) {
    console.error("[carliber-memory] vec flush 失败(队列保留待重试):", e instanceof Error ? e.message : e);
  } finally { flushing = false; }
}

// ---------- 存量回填(后台一次性, 幂等查缺) ----------

let backfillStarted = false;

/** 首次语义调用时启动; 之后靠增量 queueEmbed + 幂等查缺 */
export function ensureBackfill(): void {
  if (backfillStarted) return;
  backfillStarted = true;
  void (async () => {
    try {
      const db = getDb();
      // 1. records 五类(v7.4 拆表: UNION 五张物理表; note 不参与语义检索)
      const recs = db.prepare(
        `SELECT id, 'task' AS kind, scope, title, body, data FROM tasks
         UNION ALL SELECT id, 'fact', scope, title, body, data FROM facts
         UNION ALL SELECT id, 'diary', scope, title, body, data FROM diaries
         UNION ALL SELECT id, 'lesson', scope, title, body, data FROM lessons
         UNION ALL SELECT id, 'project', scope, title, body, data FROM projects ORDER BY rowid`,
      ).all() as unknown as Array<{ id: string; kind: string; scope: string; title: string; body: string | null; data: string }>;
      const have = new Set(
        (db.prepare("SELECT kind, ref FROM embeddings WHERE kind IN ('fact','diary','lesson','task','project')").all() as unknown as Array<{ kind: string; ref: string }>)
          .map((r) => `${r.kind}\0${r.ref}`),
      );
      const jobs: Array<{ kind: string; ref: string; scope: string | null; text: string }> = [];
      for (const r of recs) {
        if (have.has(`${r.kind}\0${r.id}`)) continue;
        let data: unknown = {};
        try { data = r.data ? JSON.parse(r.data) : {}; } catch { /* body 直用 */ }
        const t = recordEmbedText(r.kind, r.title, r.body, data);
        if (t) jobs.push({ kind: r.kind, ref: r.id, scope: r.scope, text: t.replace(/\s+/g, " ").trim().slice(0, 400) });
      }
      // 2. sessions
      const sess = db.prepare("SELECT session_key, summary, handoff FROM sessions").all() as unknown as Array<{ session_key: string; summary: string | null; handoff: string | null }>;
      const haveSess = new Set((db.prepare("SELECT ref FROM embeddings WHERE kind = 'session'").all() as unknown as Array<{ ref: string }>).map((r) => r.ref));
      for (const s of sess) {
        if (haveSess.has(s.session_key)) continue;
        const t = sessionEmbedText(s.summary, s.handoff);
        if (t) jobs.push({ kind: "session", ref: s.session_key, scope: null, text: t.replace(/\s+/g, " ").trim().slice(0, 400) });
      }
      // 3. messages(最大头, 只取有文本的)
      const msgs = db.prepare("SELECT id, text FROM messages WHERE text != '' ORDER BY id").all() as unknown as Array<{ id: number; text: string }>;
      const haveMsg = new Set((db.prepare("SELECT ref FROM embeddings WHERE kind = 'message'").all() as unknown as Array<{ ref: string }>).map((r) => Number(r.ref)));
      for (const m of msgs) {
        if (haveMsg.has(m.id)) continue;
        jobs.push({ kind: "message", ref: String(m.id), scope: null, text: m.text.replace(/\s+/g, " ").trim().slice(0, 400) });
      }
      // 分批消化: 每批 16, 批间让步 100ms, 不抢启动期 CPU
      for (let i = 0; i < jobs.length; i += 16) {
        const batch = jobs.slice(i, i + 16);
        const vecs = await embedTexts(batch.map((b) => b.text));
        if (!vecs) return; // 模型缺失: 本轮回填中止, 下次启动重试
        for (const [j, b] of batch.entries()) upsertRaw(b.kind, b.ref, b.scope, b.text, vecs[j]);
        await new Promise((res) => setTimeout(res, 100));
      }
    } catch (e) {
      console.error("[carliber-memory] 存量回填失败(下次启动重试):", e instanceof Error ? e.message : e);
    }
  })();
}
