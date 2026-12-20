/**
 * handoff.ts — 会话交接 (v6 §9)
 * 六字段: goal/done/doing/open/rules/artifacts/next, 总 ≤400 字; 素材只取对话文本(脱敏); 宿主无关。
 * 三时机: session_end 同步降级版 / 异常结束开账回填 / 空闲刷新; 可选 agent 调 handoff 补 goal/next(dirty=0)。
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename } from "node:path";
import { getDb, INJECT_PREFIXES, isSensitiveText, localTime, now } from "./base.ts";
import { listRecs } from "./store.ts";
import { ingestSessionMessages, markPendingMessage, retryPendingMessages } from "./messages.ts";
import { logAction } from "./actions.ts";
import { resolveScope } from "./scope.ts";
import { sessionJsonlPath } from "./paths.ts";
import { queueEmbed, sessionEmbedText } from "./vec.ts";
import { clearContextNotes, listContextNotes } from "./context.ts";

/** final 结账时归档本会话全部 notes(会话已结束, 不再注入; 原文留在库可查) */
function archiveContextNotes(key: string): void {
  try {
    const notes = listContextNotes(key);
    if (notes.length) clearContextNotes(key);
  } catch { /* 归档失败不阻断结账 */ }
}

export interface Handoff {
  goal: string; done: string[]; doing: string; open: string[]; rules: string[]; artifacts: string[]; next: string;
}
export interface Material { userMsgs: string[]; pinnedFirst: string; lastAssistant: string; artifacts: string[] }

export const SESSION_ALIVE_MS = 30 * 60 * 1000;
export const SMOKE_SESSION_MS = 120_000;
// 自家注入前缀单点定义在 base.ts INJECT_PREFIXES; 此处拼 pi 系统注入标签(<skill 等)成素材排除表
const SKIP_PREFIX = new RegExp(`^(<skill|<environment|<project_instructions|<cwd|<modes|\\[(${INJECT_PREFIXES.join("|")}))`);

const cut = (s: string, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export function emptyMaterial(): Material { return { userMsgs: [], pinnedFirst: "", lastAssistant: "", artifacts: [] }; }

export function materialOf(raw: unknown): Material {
  try {
    const o = JSON.parse(String(raw ?? "{}"));
    return {
      userMsgs: Array.isArray(o.userMsgs) ? o.userMsgs.map(String) : [],
      pinnedFirst: String(o.pinnedFirst ?? ""),
      lastAssistant: String(o.lastAssistant ?? ""),
      artifacts: Array.isArray(o.artifacts) ? o.artifacts.map(String) : [],
    };
  } catch { return emptyMaterial(); }
}

export interface SessionRow {
  session_key: string; cwd: string; project_id: number | null; started_at: string; ended_at: string | null;
  summary: string | null; handoff: string | null; artifacts: string; dirty: number; updated_at: string | null; material: string;
}

export function getSessionRow(key: string): SessionRow | undefined {
  return getDb().prepare("SELECT * FROM sessions WHERE session_key = ?").get(key) as unknown as SessionRow | undefined;
}

export function ensureSession(key: string, cwd: string, pid?: number): void {
  // 会话 project_id 不从 cwd 推导(用户拍板): 开账写入 NULL, 只由 project focus(模型按用户需求判断)更新
  getDb().prepare("INSERT OR IGNORE INTO sessions(session_key, cwd, project_id, started_at, dirty, material, pid) VALUES (?,?,?,?,1,'{}',?)").run(key, cwd, null, now(), pid ?? null);
  // pid 传参时覆盖(COALESCE): pi -r resume 后新进程接管同 key, 立刻刷掉旧死 pid; 不带 pid 的调用(recordMaterial 等)保留旧值不碰它; project_id 只由 focus 更新
  getDb().prepare("UPDATE sessions SET cwd = ?, pid = COALESCE(?, pid) WHERE session_key = ?").run(cwd, pid ?? null, key);
}

/** 三信号判活: key==本会话 / pid 探测(EPERM=活 ESRCH=死) / pid 空或死时: 已结账=死, 未结账且 jsonl 30min 更新=活(暂停中)。身份永远是 session_key, pid 不做身份防复用 */
export function sessionAlive(key: string, selfKey?: string): boolean {
  if (selfKey != null && key === selfKey) return true;
  const row = getDb().prepare("SELECT pid, cwd, ended_at FROM sessions WHERE session_key = ?").get(key) as { pid: number | null; cwd: string | null; ended_at: string | null } | undefined;
  if (!row) return false;
  if (row.pid != null && Number.isFinite(Number(row.pid))) {
    if (row.pid === process.pid) return true;
    try { process.kill(Number(row.pid), 0); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === "EPERM") return true; }
  }
  if (row.ended_at != null) return false;   // pid 空/死且已结账 → 真死(可进衔接); jsonl 兕底只保护未结账的暂停会话
  try { return Date.now() - statSync(sessionJsonlPath(row.cwd ?? "", key)).mtimeMs < SESSION_ALIVE_MS; } catch { return false; }
}

/** 素材变更(纯函数, 重放幂等): 脱敏丢弃可观测; 同末条不重推(重试/连发幂等) */
function applyMaterialPatch(m: Material, patch: { userMsg?: string; assistantMsg?: string; artifact?: string }, cwd: string): void {
  if (patch.userMsg !== undefined) {
    const t = patch.userMsg.replace(/\s+/g, " ").trim();
    if (!t || SKIP_PREFIX.test(t)) return;
    if (isSensitiveText(t)) {
      try { logAction(resolveScope(cwd).scope, "sanitize_drop", `素材脱敏丢弃 1 条(长度 ${t.length})`); } catch { /* 观测尽力 */ }
      return;
    }
    // 首条指令钉住不滚动: 窗口(40 条)截断后 goal 仍取得到会话真正第一条
    if (m.userMsgs.length >= 40 && m.userMsgs[0] && !m.pinnedFirst) {
      m.pinnedFirst = m.userMsgs[0];
    }
    const line = t.slice(0, 60);
    if (m.userMsgs[m.userMsgs.length - 1] !== line) m.userMsgs.push(line);
    if (m.userMsgs.length > 40) m.userMsgs.shift();
  }
  if (patch.assistantMsg !== undefined) {
    const t = patch.assistantMsg.replace(/\s+/g, " ").trim();
    if (t) m.lastAssistant = t.slice(0, 200);
  }
  if (patch.artifact) {
    if (!m.artifacts.includes(patch.artifact)) m.artifacts.push(patch.artifact);
    m.artifacts = m.artifacts.slice(-20);
  }
}

/** 会话素材(对话文本 + 产物路径): 所有宿主统一入口; 脱敏 + 排除注入标头 */
export function recordMaterial(key: string, cwd: string, patch: { userMsg?: string; assistantMsg?: string; artifact?: string }): void {
  ensureSession(key, cwd);
  // 乐观锁两试: material 未被并发改写才落库, 冲突重读重打(后台 settle 与主进程并发写的丢更新防护); 两试都撞则放弃本条(不阻断)
  for (let attempt = 0; attempt < 2; attempt++) {
    const old = getSessionRow(key)?.material ?? "{}";
    const m = materialOf(old);
    applyMaterialPatch(m, patch, cwd);
    // 会话复活: 又有新消息/产物 → 清掉可能由 /reload 等提前结账写下的 ended_at
    const r = getDb().prepare("UPDATE sessions SET material = ?, updated_at = ?, ended_at = NULL WHERE session_key = ? AND material = ?").run(JSON.stringify(m), now(), key, old);
    if (Number(r.changes) > 0) return;
  }
}

/** 读 pi 会话 jsonl: 只取对话文本与工具调用元数据(流式) */
export async function readPiTranscript(jsonlPath: string): Promise<{ found: boolean; userMsgs: string[]; pinnedFirst: string; lastAssistant: string; artifacts: string[]; compaction: string; firstTs: string | null; lastTs: string | null }> {
  const out = { found: existsSync(jsonlPath), userMsgs: [] as string[], pinnedFirst: "", lastAssistant: "", artifacts: [] as string[], compaction: "", firstTs: null as string | null, lastTs: null as string | null };
  if (!out.found) return out;
  const rl = createInterface({ input: createReadStream(jsonlPath, { encoding: "utf8" }), crlfDelay: Infinity });
  const textOf = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.filter((p: any) => p && p.type === "text").map((p: any) => String(p.text ?? "")).join("\n");
    return "";
  };
  for await (const line of rl) {
    if (!line.startsWith("{")) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "compaction" && typeof e.summary === "string") { out.compaction = e.summary; continue; }
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    const tsMs = Number(m.timestamp ?? e.timestamp ?? 0);
    if (tsMs > 0) {
      const iso = new Date(tsMs).toISOString();
      if (!out.firstTs) out.firstTs = iso;
      out.lastTs = iso;
    }
    if (m.role === "user") {
      const txt = textOf(m.content).trim();
      if (!txt || SKIP_PREFIX.test(txt) || isSensitiveText(txt)) continue;
      const line = txt.replace(/\s+/g, " ").slice(0, 60);
      if (!out.pinnedFirst) out.pinnedFirst = line; // jsonl 真首条, 先记再滚动
      out.userMsgs.push(line);
      if (out.userMsgs.length > 40) out.userMsgs.shift();
    } else if (m.role === "assistant") {
      const txt = textOf(m.content).trim();
      if (txt) out.lastAssistant = txt.replace(/\s+/g, " ").slice(0, 200);
      if (Array.isArray(m.content)) {
        for (const p of m.content as any[]) {
          if (p && p.type === "toolCall" && (p.name === "edit" || p.name === "write") && p.arguments?.path) {
            const a = String(p.arguments.path);
            if (!out.artifacts.includes(a)) out.artifacts.push(a);
          }
        }
      }
    }
  }
  out.userMsgs = out.userMsgs.slice(-40);
  out.artifacts = out.artifacts.slice(-20);
  return out;
}

export function sectionOf(summary: string, name: string): string[] {
  const m = summary.match(new RegExp(`## ${name}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`));
  return m ? m[1].split("\n").map((s) => s.replace(/^\s*[-*]\s*/, "").trim()).filter(Boolean) : [];
}

/** 确定性降级版: 压缩摘要(若有) + 用户指令流 + 产物路径; 100% 可产出 */
export function fallbackHandoff(m: Material, compaction = ""): Handoff {
  const users = m.userMsgs;
  const lastUser = users[users.length - 1] ?? "";
  return {
    goal: cut(sectionOf(compaction, "任务")[0] || m.pinnedFirst || users[0] || "", 80),
    done: (compaction ? sectionOf(compaction, "已完成").slice(0, 3).map((s) => cut(s, 40)) : []).length
      ? sectionOf(compaction, "已完成").slice(0, 3).map((s) => cut(s, 40))
      : m.artifacts.slice(-3).map((a) => `改 ${basename(a)}`),
    doing: cut(m.lastAssistant ? `最后回复: ${cut(m.lastAssistant, 100)}` : (sectionOf(compaction, "进行中")[0] ? `进行中: ${cut(sectionOf(compaction, "进行中")[0], 80)}` : ""), 120),
    open: compaction ? sectionOf(compaction, "待拍板").slice(0, 3).map((s) => cut(s, 40)) : [],
    rules: compaction ? sectionOf(compaction, "存续指令").slice(0, 3).map((s) => cut(s, 40)) : [],
    artifacts: m.artifacts.slice(-20),
    next: cut(lastUser, 60),
  };
}

export function clipHandoff(h: Handoff): Handoff {
  const size = (x: Handoff) => x.goal.length + x.doing.length + x.next.length
    + x.done.join("").length + x.open.join("").length + x.rules.join("").length + x.artifacts.join("").length;
  const o: Handoff = { ...h, done: [...h.done], open: [...h.open], rules: [...h.rules], artifacts: [...h.artifacts] };
  // v7: artifacts 保留末 20 条完整绝对路径(不截前缀); 总长预算 1200, 收缩只动 rules/done/doing
  while (o.artifacts.length > 20) o.artifacts.shift();
  while (size(o) > 1200 && o.rules.length) o.rules.pop();
  while (size(o) > 1200 && o.artifacts.length > 3) o.artifacts.shift();
  if (size(o) > 1200) o.doing = o.doing.slice(0, 60);
  while (size(o) > 1200 && o.done.length > 1) o.done.pop();
  return o;
}

/** 结账: 降级版落库(100%) + ended_at(仅 final, 取 jsonl 末消息); 保留已有 agent 补的 goal/next 与 dirty=0; final 时归档本会话 notes */
export async function settleSession(key: string, cwd: string, opts: { final?: boolean } = {}): Promise<Handoff> {
  const final = opts.final !== false;
  ensureSession(key, cwd);
  if (final) archiveContextNotes(key);
  const row = getSessionRow(key);
  const m = materialOf(row?.material);
  let compaction = "";
  let firstTs: string | null = null;
  let lastTs: string | null = null;
  const jp = sessionJsonlPath(cwd, key);
  if (existsSync(jp)) {
    try {
      const t = await readPiTranscript(jp);
      if (t.userMsgs.length) m.userMsgs = t.userMsgs;
      if (t.pinnedFirst) m.pinnedFirst = t.pinnedFirst; // jsonl 全量读是真源, 覆盖窗口推导值
      if (t.lastAssistant) m.lastAssistant = t.lastAssistant;
      if (t.compaction) compaction = t.compaction;
      firstTs = t.firstTs;
      lastTs = t.lastTs;
      for (const a of t.artifacts) if (!m.artifacts.includes(a)) m.artifacts.push(a);
      m.artifacts = m.artifacts.slice(-20);
    } catch { /* 读不到就用已有素材 */ }
  }
  let h = clipHandoff(fallbackHandoff(m, compaction));
  let dirty = 1;
  let existing: Handoff | null = null;
  try { existing = row?.handoff ? JSON.parse(row.handoff) as Handoff : null; } catch { existing = null; }
  if (existing && (existing.goal || existing.next)) {
    h = clipHandoff({
      ...h,
      goal: existing.goal || h.goal,
      next: existing.next || h.next,
      rules: existing.rules?.length ? existing.rules : h.rules,
      open: existing.open?.length ? existing.open : h.open,
      done: existing.done?.length ? existing.done : h.done,
    });
    if (row?.dirty === 0 && existing.goal) dirty = 0;
  }
  const summary = h.goal || h.doing || (final ? "(异常结束)" : (row?.summary ?? ""));
  // 时间以 jsonl 真实消息时间戳为准: started_at 修正首开账时间, ended_at 取最后一条消息 (/reload 提前结账后继续对话由 recordMaterial 复活)
  const endedSql = final ? "?" : "ended_at";
  const args: unknown[] = [summary, firstTs, ...(final ? [lastTs ?? now()] : [])];
  getDb().prepare(
    `UPDATE sessions SET summary = COALESCE(NULLIF(?, ''), summary), started_at = COALESCE(?, started_at), ended_at = ${endedSql}, handoff = ?, artifacts = ?, dirty = ?, material = ?, updated_at = ? WHERE session_key = ?`,
  ).run(...args, JSON.stringify(h), JSON.stringify(h.artifacts), dirty, JSON.stringify(m), now(), key);
  // v7.3 语义向量: 会话 summary/handoff 变化即重嵌入(文本未变内部跳过)
  try {
    const t = sessionEmbedText(summary, JSON.stringify(h));
    if (t) queueEmbed("session", key, null, t);
  } catch { /* 尽力 */ }
  // v7: 会话逐轮消息入库(messages 单表) + 模型归属汇总(model_mix)
  if (existsSync(jp)) {
    try { ingestSessionMessages(key, cwd, jp); } catch { markPendingMessage(key); }
  }
  return h;
}

/** 可选升级: 当前 agent 调 handoff(goal,next) 补两字段 -> dirty=0(零模型) */
export function updateHandoffAgent(key: string, patch: { goal?: string; next?: string }): Handoff | null {
  const row = getSessionRow(key);
  if (!row) return null;
  let h: Handoff;
  try { h = row.handoff ? JSON.parse(row.handoff) as Handoff : fallbackHandoff(materialOf(row.material)); } catch { h = fallbackHandoff(materialOf(row.material)); }
  const o: Handoff = { ...h, goal: patch.goal?.trim() || h.goal, next: patch.next?.trim() || h.next };
  getDb().prepare("UPDATE sessions SET handoff = ?, dirty = ?, updated_at = ? WHERE session_key = ?")
    .run(JSON.stringify(clipHandoff(o)), patch.goal ? 0 : row.dirty, now(), key);
  return o;
}

function formatLine(r: { started_at: string; ended_at: string | null; handoff: string }, _key?: string): string {
  let h: Handoff;
  try { h = JSON.parse(r.handoff) as Handoff; } catch { return ""; }
  const span = `[${localTime(r.started_at)}${r.ended_at ? `→${localTime(r.ended_at).slice(6)}` : ""}]`;
  const parts: string[] = [`目标: ${cut(h.goal || "(未记录)", 70)}`];
  // v7: 产物路径不截前缀(完整绝路径); 字段超长则省略该字段而不是截字符串; 整行 ≤700
  const tryAdd = (s: string): void => {
    const cand = `- ${span} ${[...parts, s].join(" ｜ ")}`;
    if (cand.length <= 700) parts.push(s);
  };
  if (h.artifacts?.length) tryAdd(`产物: ${h.artifacts.slice(-3).join(", ")}`);
  if (h.next) tryAdd(`最新指令: ${cut(h.next, 50)}`);
  if (h.open?.length) tryAdd(`未决: ${h.open.slice(0, 2).join("; ")}`);
  if (h.doing) tryAdd(`停在: ${cut(h.doing.replace(/^最后回复: /, ""), 100)}`);
  if (h.rules?.length) tryAdd(`要求: ${h.rules.slice(0, 1).join("; ")}`);
  return `- ${span} ${parts.join(" ｜ ")}`;
}

/** 同 cwd 最近 n 个**真死**会话的衔接行(冒烟 <2min 过滤; sessionAlive 三信号判活——pid 活着的会话即使被误结账也不拉, 修活会话互串) */
export function recentHandoffs(cwd: string, excludeKey: string | null, n = 3): { text: string; missing: string[] } {
  const rows = getDb().prepare(
    "SELECT session_key k, started_at, ended_at, handoff, summary FROM sessions WHERE session_key != ? AND cwd = ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT ?",
  ).all(excludeKey ?? "", cwd ?? "", n + 20) as unknown as Array<{ k: string; started_at: string; ended_at: string | null; handoff: string | null; summary: string | null }>;
  const lines: string[] = [];
  const missing: string[] = [];
  for (const r of rows) {
    if (lines.length >= n) break;
    if (sessionAlive(r.k, excludeKey ?? undefined)) continue;   // 活会话不进别的会话的注入
    const dur = r.ended_at ? Date.parse(r.ended_at) - Date.parse(r.started_at) : Number.POSITIVE_INFINITY;
    if (dur < SMOKE_SESSION_MS) continue;
    if (!r.handoff) { missing.push(r.k); continue; }
    const line = formatLine({ started_at: r.started_at, ended_at: r.ended_at, handoff: r.handoff }, r.k);
    if (line) lines.push(line);
  }
  return { text: lines.length ? `[最近会话衔接 — 同目录, 新到旧; 细节用 recall]\n${lines.join("\n")}` : "", missing };
}

/** v7: 跨 cwd 同项目最近 1 条会话衔接(修「同目录」盲区) */
export function recentProjectCrossCwd(cwd: string, scope: string, excludeKey: string | null): string {
  if (!scope.startsWith("p:")) return "";
  const pid = Number(scope.slice(2));
  if (!Number.isFinite(pid)) return "";
  const rows = getDb().prepare(
    "SELECT session_key k, started_at, ended_at, handoff FROM sessions WHERE session_key != ? AND project_id = ? AND cwd != ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 8",
  ).all(excludeKey ?? "", pid, cwd ?? "") as unknown as Array<{ k: string; started_at: string; ended_at: string | null; handoff: string | null }>;
  for (const r of rows) {
    const dur = r.ended_at ? Date.parse(r.ended_at) - Date.parse(r.started_at) : Number.POSITIVE_INFINITY;
    if (dur < SMOKE_SESSION_MS) continue;
    if (sessionAlive(r.k, excludeKey ?? undefined)) continue;   // 活会话不进别的会话的注入
    if (!r.handoff) continue;
    const line = formatLine({ started_at: r.started_at, ended_at: r.ended_at, handoff: r.handoff }, r.k);
    if (line) return `[同项目跨目录最近会话]\n${line}`;
  }
  return "";
}

function sessionPathOf(sessionKey: string): string | null {
  try {
    const row = getDb().prepare("SELECT cwd FROM sessions WHERE session_key = ?").get(sessionKey) as { cwd: string | null } | undefined;
    const cwd = row?.cwd ?? "";
    const p = sessionJsonlPath(cwd, sessionKey);
    return existsSync(p) ? p : null;
  } catch { return null; }
}

/** v7: 衔接段 = 项目任务聚合(主) + 同 cwd 最近会话(证据层) + 跨 cwd 同项目最近 1 条 */
export function buildHandoffText(opts: { cwd: string; scope: string; excludeKey: string | null }): { text: string; missing: string[] } {
  const sections: string[] = [];
  let missing: string[] = [];
  if (opts.scope.startsWith("p:")) {
    const pid = Number(opts.scope.slice(2));
    if (Number.isFinite(pid)) {
      const recs = listRecs("task", { scopes: [opts.scope] });
      const rows = recs.map((r) => {
        const d = r.data ?? {};
        return {
          id: String(r.id), title: r.title, status: r.status, goal: r.body ?? "",
          steps: Array.isArray(d.steps) ? d.steps : [], doneAt: d.done_at ?? "",
          keys: Array.isArray(d.session_keys) ? d.session_keys.map(String) : [],
        };
      });
      const rank = (s: string) => (s === "active" ? 0 : s === "queued" ? 1 : 2);
      const active = rows.filter((t) => t.status === "active" || t.status === "queued");
      const done = rows.filter((t) => t.status === "done").sort((a, b) => String(b.doneAt).localeCompare(String(a.doneAt))).slice(0, 3);
      const pick = [...active, ...done].sort((a, b) => rank(a.status) - rank(b.status)).slice(0, 5);
      const lines: string[] = [];
      for (const t of pick) {
        const paths = t.keys.map(sessionPathOf).filter((p): p is string => !!p).slice(-3);
        const prog = t.steps.length ? ` [${t.steps.filter((s: any) => s?.done).length}/${t.steps.length}]` : "";
        lines.push(`- ${t.id} ${t.status === "active" ? "▣" : t.status === "queued" ? "▦" : "✓"} ${cut(t.title, 44)}${prog}${paths.length ? ` · 会话文件: ${paths.join(", ")}` : ""}`);
      }
      if (lines.length) sections.push(`[项目任务衔接 — 当前项目任务; 细节用 recall]\n${lines.join("\n")}`);
    }
  }
  const same = recentHandoffs(opts.cwd, opts.excludeKey, 3);
  if (same.text) sections.push(same.text);
  missing = same.missing;
  const cross = recentProjectCrossCwd(opts.cwd, opts.scope, opts.excludeKey);
  if (cross) sections.push(cross);
  return { text: sections.join("\n"), missing };
}

/** 异常结束补生成: 开账时对 ended_at IS NULL 的会话补降级版; 仍活着的(jsonl 30 分钟内更新)只刷新交接不结账 */
export async function backfillStale(excludeKey: string): Promise<number> {
  const rows = getDb().prepare("SELECT session_key k, cwd FROM sessions WHERE ended_at IS NULL AND session_key != ?").all(excludeKey) as unknown as Array<{ k: string; cwd: string }>;
  let n = 0;
  for (const r of rows) {
    try {
      if (sessionAlive(r.k, excludeKey)) { await settleSession(r.k, r.cwd ?? "", { final: false }); continue; }   // 活会话(pid/自己/jsonl 三信号): 只刷新交接, 不结账——修「闲着的活会话被误判死拉进别人注入」
      await settleSession(r.k, r.cwd ?? "", { final: true });
      n++;
    } catch { /* 下次再试 */ }
  }
  await retryPendingMessagesOnce();
  return n;
}

/** 上次入库失败的会话补录(修 F2.3; 不阻断开账) */
async function retryPendingMessagesOnce(): Promise<void> {
  try { retryPendingMessages(); } catch { /* 下次再试 */ }
}
