/**
 * handoff.ts — 会话交接(carliber-memory v5 §4; 本版核心新增)
 *
 * 回答用户 2026-12-17 的失忆场景: 新会话开场就知道上个会话在做什么、停在哪、还有什么没定、东西写在哪个文件。
 * 结构六字段(与 carliber-context 压缩摘要同构, 可直接互通): goal / done / doing / open / rules / artifacts / next
 * 生成顺序(零拨号优先):
 *   1. 确定性降级版(100% 可产出): 只取对话文本 — 用户真人消息(≤40 条×60 字) + 最后一次压缩摘要 + 工具调用元数据里的产物路径
 *   2. 模型升级版(异步可失败): 67 qwen4 判别式一次; 成功置 dirty=0
 * 脱敏(硬规则, §4.4): 含凭据形态的整条排除; 纯 ASCII 短串(账号/口令常见形态)排除; 永不取工具参数与工具返回
 * 时机: 退出 spawn settle.mjs / 异常结束由任一宿主下次开账补生成 / 会话中空闲 ≥10 分钟刷新
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { getTasksDb } from "./task.ts";
import { sessionJsonlPath } from "./paths.ts";
import { q4Chat, loggedCall } from "./advisor.ts";
import { logAction } from "./actions.ts";

export interface Handoff {
  goal: string; done: string[]; doing: string; open: string[]; rules: string[]; artifacts: string[]; next: string;
}
export interface Transcript { userMsgs: string[]; compaction: string; artifacts: string[]; lastAssistant: string; found: boolean }

const SKIP_PREFIX = /^(<skill|<environment|<project_instructions|<cwd|<modes|\[苗头警示|\[教训提示|\[记忆召回|\[审查打断|\[教训硬闸|\[预压缩|\[carliber-context)/;
/** 凭据形态: 关键词后跟冒号/等号 */
const SENSITIVE = /(password|passwd|密码|口令|token|secret|api[_-]?key|access[_-]?key|凭据|私钥)\s*[:=：]/i;
/** 纯 ASCII 短串(6-24 位字母数字符号): 账号/口令常见形态, 整条排除 */
const OPAQUE = /^[A-Za-z0-9!@#$%^&*_.\-]{6,24}$/;

export function isSensitive(text: string): boolean {
  const t = text.trim();
  return SENSITIVE.test(t) || OPAQUE.test(t);
}

function textOf(m: { content?: unknown }): string {
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((p) => p && p.type === "text").map((p) => p.text ?? "").join("\n");
  return "";
}

/** 读会话 jsonl: 只取对话文本与工具调用元数据(流式, 大文件可承受) */
export async function readTranscript(jsonlPath: string): Promise<Transcript> {
  const t: Transcript = { userMsgs: [], compaction: "", artifacts: [], lastAssistant: "", found: existsSync(jsonlPath) };
  if (!t.found) return t;
  const rl = createInterface({ input: createReadStream(jsonlPath, { encoding: "utf8" }), crlfDelay: Infinity });
  let compaction = "";
  for await (const line of rl) {
    if (!line.startsWith("{")) continue;
    let e: { type?: string; summary?: string; message?: { role?: string; content?: unknown } };
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "compaction" && typeof e.summary === "string") { compaction = e.summary; continue; }
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (m.role === "user") {
      const txt = textOf(m).trim();
      if (!txt || SKIP_PREFIX.test(txt) || isSensitive(txt)) continue;
      t.userMsgs.push(txt.replace(/\s+/g, " ").slice(0, 60));
      if (t.userMsgs.length > 40) t.userMsgs.shift();
    } else if (m.role === "assistant") {
      const txt = textOf(m).trim();
      if (txt) t.lastAssistant = txt.replace(/\s+/g, " ").slice(0, 200);
      if (Array.isArray(m.content)) {
        for (const p of m.content as Array<{ type?: string; name?: string; arguments?: { path?: unknown } }>) {
          if (p && p.type === "toolCall" && (p.name === "edit" || p.name === "write") && p.arguments?.path) {
            const a = String(p.arguments.path);
            if (!t.artifacts.includes(a)) t.artifacts.push(a);
          }
        }
      }
    }
  }
  t.compaction = compaction;
  t.artifacts = t.artifacts.slice(-20);
  return t;
}

/** 压缩摘要的某一节(## 名称)下的条目 */
export function sectionOf(summary: string, name: string): string[] {
  const m = summary.match(new RegExp(`## ${name}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`));
  return m ? m[1].split("\n").map((s) => s.replace(/^\s*[-*]\s*/, "").trim()).filter(Boolean) : [];
}

const cut = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** 确定性降级版: 压缩摘要(若有) + 用户指令流 + 产物路径; 100% 可产出 */
export function fallbackHandoff(t: Transcript, lastAssistantFallback = ""): Handoff {
  const c = t.compaction;
  const users = t.userMsgs;
  const lastUser = users[users.length - 1] ?? "";
  const lastAsst = t.lastAssistant || lastAssistantFallback.replace(/\s+/g, " ");
  return {
    goal: cut(sectionOf(c, "任务")[0] || users[0] || "", 80),
    done: c ? sectionOf(c, "已完成").slice(0, 3).map((s) => cut(s, 60)) : [],
    doing: cut(lastAsst ? `最后回复: ${cut(lastAsst, 80)}` : (sectionOf(c, "进行中")[0] ? `进行中: ${cut(sectionOf(c, "进行中")[0], 80)}` : ""), 100),
    open: c ? sectionOf(c, "待拍板").slice(0, 3).map((s) => cut(s, 60)) : [],
    rules: c ? sectionOf(c, "存续指令").slice(0, 3).map((s) => cut(s, 60)) : [],
    artifacts: t.artifacts.slice(-10),
    next: cut(lastUser, 60),
  };
}

/** 总长 ≤400 字: 超出先截 done/rules, 再截 doing; 保 goal/open/artifacts/next */
export function clipHandoff(h: Handoff): Handoff {
  const size = (x: Handoff) => x.goal.length + x.doing.length + x.next.length + x.done.join("").length + x.open.join("").length + x.rules.join("").length + x.artifacts.join("").length;
  const o: Handoff = { ...h, done: [...h.done], open: [...h.open], rules: [...h.rules], artifacts: [...h.artifacts] };
  while (size(o) > 400 && o.rules.length) o.rules.pop();
  while (size(o) > 400 && o.done.length) o.done.pop();
  if (size(o) > 400) o.doing = o.doing.slice(0, 60);
  return o;
}

// ---------- 存储(tasks.db.sessions: handoff / artifacts / dirty / updated_at, 列由 task.ts migrate 加) ----------

export function saveHandoff(key: string, h: Handoff, dirty: boolean): void {
  const c = clipHandoff(h);
  getTasksDb().prepare("UPDATE sessions SET handoff = ?, artifacts = ?, dirty = ?, updated_at = ? WHERE session_key = ?")
    .run(JSON.stringify(c), JSON.stringify(c.artifacts), dirty ? 1 : 0, new Date().toISOString(), key);
}

export function loadHandoff(key: string): { h: Handoff; dirty: boolean } | null {
  const r = getTasksDb().prepare("SELECT handoff, dirty FROM sessions WHERE session_key = ?").get(key) as { handoff: string | null; dirty: number } | undefined;
  if (!r?.handoff) return null;
  try { return { h: JSON.parse(r.handoff) as Handoff, dirty: !!r.dirty }; } catch { return null; }
}

export function summaryOf(h: Handoff): string {
  return h.goal || h.doing || "(无摘要)";
}

// ---------- 时机 ----------

/** 结账: 降级版落库(100%), ended_at 补齐; 有 pi 会话文件则 dirty=1 待升级 */
/** final=true(结账): 补 ended_at; final=false(会话中空闲刷新): 只刷新交接, 绝不结账 */
export async function settleSession(key: string, cwd: string, lastAssistantFallback = "", final = true): Promise<Handoff> {
  const path = sessionJsonlPath(cwd || "", key);
  const t = await readTranscript(path);
  const h = clipHandoff(fallbackHandoff(t, lastAssistantFallback));
  const summary = (t.found || h.goal || h.doing) && final ? summaryOf(h) : ((t.found || h.goal || h.doing) ? summaryOf(h) : (final ? "(异常结束)" : ""));
  getTasksDb().prepare(
    `UPDATE sessions SET summary = COALESCE(NULLIF(?, ''), summary), ended_at = ${final ? "COALESCE(ended_at, ?)" : "ended_at"}, handoff = ?, artifacts = ?, dirty = ?, updated_at = ? WHERE session_key = ?`,
  ).run(...(final ? [summary, new Date().toISOString()] : [summary]), JSON.stringify(h), JSON.stringify(h.artifacts), t.found ? 1 : 0, new Date().toISOString(), key);
  return h;
}

/** 会话文件在此时间内更新过 = 仍活着(别的 pi 进程/窗口在做), 不结账只刷新交接。旧版把其他活会话一律标「(异常结束)」, 多窗口并行时误结账 */
export const SESSION_ALIVE_MS = 30 * 60 * 1000;
function jsonlAgeMs(cwd: string, key: string): number | null {
  try { return Date.now() - statSync(sessionJsonlPath(cwd, key)).mtimeMs; } catch { return null; }
}

/** 异常结束补生成: 任一宿主开账时对 ended_at 为空的会话(排除当前)读其会话文件生成; 活着的只刷新交接; 返回结账数 */
export async function backfillStale(excludeKey: string, keys?: string[]): Promise<number> {
  const rows = (keys
    ? getTasksDb().prepare(`SELECT session_key k, cwd FROM sessions WHERE session_key IN (${keys.map(() => "?").join(",")})`).all(...keys)
    : getTasksDb().prepare("SELECT session_key k, cwd FROM sessions WHERE ended_at IS NULL AND session_key != ?").all(excludeKey)) as unknown as Array<{ k: string; cwd: string | null }>;
  let n = 0;
  for (const r of rows) {
    try {
      const age = jsonlAgeMs(r.cwd ?? "", r.k);
      if (age != null && age < SESSION_ALIVE_MS) { await settleSession(r.k, r.cwd ?? "", "", false); continue; } // 活着: 不结账
      await settleSession(r.k, r.cwd ?? "", "");
      n++;
    } catch { /* 下次再试 */ }
  }
  return n;
}

// ---------- 升级(67 qwen4 判别式一次) ----------

const HANDOFF_PROMPT = `你是会话交接器。根据【素材】输出新会话接手所需的交接摘要。只输出严格 JSON:
{"goal":"本会话要做成什么(1 句)","done":["已完成…"],"doing":"停在哪一步","open":["待拍板/未决…"],"rules":["用户本会话强调过的要求…"],"next":"下一步建议(1 句)"}
规则: 只依据素材, 不编造; done/open/rules 各 ≤3 条, 每条 ≤40 字; 禁止任何解释文字。`;

/** 升级版: 读会话文件 → q4 一次 → 落库 dirty=0; 失败保留降级版 */
export async function upgradeHandoffFor(key: string): Promise<boolean> {
  const row = getTasksDb().prepare("SELECT cwd FROM sessions WHERE session_key = ?").get(key) as { cwd: string | null } | undefined;
  if (!row) return false;
  const t = await readTranscript(sessionJsonlPath(row.cwd ?? "", key));
  if (!t.found) return false;
  const fb = fallbackHandoff(t);
  try {
    const up = await loggedCall("handoff", { users: t.userMsgs.length, artifacts: t.artifacts.length }, async () => {
      const material = `【压缩摘要(若有)】\n${t.compaction.slice(0, 1500)}\n\n【用户指令流(新到旧未排序, 按时间)】\n${t.userMsgs.join("\n")}\n\n【最后一条回复】\n${t.lastAssistant}\n\n【产物路径】\n${t.artifacts.join("\n") || "(无)"}`;
      const text = await q4Chat(HANDOFF_PROMPT, material, 600, 30_000);
      const m = text.match(/\{[\s\S]*\}/);
      const p = m ? JSON.parse(m[0]) as Partial<Handoff> : null;
      if (!p || typeof p.goal !== "string") throw new Error("交接 JSON 解析失败");
      return p;
    });
    saveHandoff(key, {
      goal: cut(up.goal, 80) || fb.goal,
      done: Array.isArray(up.done) ? up.done.slice(0, 3).map((s) => cut(s, 60)) : fb.done,
      doing: cut(String(up.doing ?? ""), 100) || fb.doing,
      open: Array.isArray(up.open) ? up.open.slice(0, 3).map((s) => cut(s, 60)) : fb.open,
      rules: Array.isArray(up.rules) ? up.rules.slice(0, 3).map((s) => cut(s, 60)) : fb.rules,
      artifacts: fb.artifacts,
      next: cut(String(up.next ?? ""), 60) || fb.next,
    }, false);
    return true;
  } catch {
    saveHandoff(key, fb, true);
    logAction("", "handoff_fail", "上个会话交接只生成了简版, 需要细节请说「找上次」");
    return false;
  }
}

// ---------- 装载段衔接文本 ----------

const localTime = (ts: string) => {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ts)).slice(5);
  } catch { return ts.slice(5, 16); }
};

function formatLine(r: { started_at: string; ended_at: string | null; handoff: string | null; summary: string | null }, key: string): string {
  let h: Handoff | null = null;
  try { h = r.handoff ? JSON.parse(r.handoff) as Handoff : null; } catch { h = null; }
  const span = `[${localTime(r.started_at)}${r.ended_at ? `→${localTime(r.ended_at).slice(6)}` : ""}]`;
  if (!h) {
    const s = r.summary && !/^\(.+\)$/.test(r.summary) ? r.summary : "(未生成交接)";
    return `- ${span} ${cut(s, 100)}`;
  }
  const parts = [`目标: ${cut(h.goal || "(未记录)", 70)}`];
  if (h.next) parts.push(`最新指令: ${cut(h.next, 50)}`);
  if (h.open.length) parts.push(`未决: ${h.open.slice(0, 2).join("; ")}`);
  if (h.artifacts.length) parts.push(`产物: ${h.artifacts.slice(-3).map((a) => a.length > 44 ? `…${a.slice(-41)}` : a).join(", ")}`);
  if (h.doing) parts.push(`停在: ${cut(h.doing.replace(/^最后回复: /, ""), 50)}`);
  if (h.rules.length) parts.push(`要求: ${h.rules.slice(0, 1).join("; ")}`);
  return `- ${span} ${parts.join(" ｜ ")}`.slice(0, 360);
}

/** 同目录最近 n 个已结束会话的衔接行; 缺交接的返回 key 供异步回填 */
export function recentHandoffs(cwd: string, excludeKey: string | null, n = 3): { text: string; missing: string[] } {
  // 候选拉宽 n+20: 冒烟短会话过滤后仍够 n 条真实会话
  const rows = getTasksDb().prepare(
    `SELECT session_key k, started_at, ended_at, handoff, summary FROM sessions
     WHERE session_key != ? AND session_key NOT LIKE 'zcode:%' AND (? = '' OR cwd = ?) AND ended_at IS NOT NULL
     ORDER BY started_at DESC LIMIT ?`,
  ).all(excludeKey ?? "", cwd, cwd, n + 20) as unknown as Array<{ k: string; started_at: string; ended_at: string | null; handoff: string | null; summary: string | null }>;
  const lines: string[] = [];
  const missing: string[] = [];
  for (const r of rows) {
    if (lines.length >= n) break;
    // 冒烟/探针会话(<2 分钟即结账)不进衔接段: echo hi 类无信息量, 挤占真实会话位置
    const durMs = r.ended_at ? Date.parse(r.ended_at) - Date.parse(r.started_at) : Number.POSITIVE_INFINITY;
    if (durMs < 120_000) continue;
    if (!r.handoff) missing.push(r.k);
    lines.push(formatLine(r, r.k));
  }
  return { text: lines.length ? `[最近会话衔接 — 同目录, 新到旧; 细节用 recall]\n${lines.join("\n")}` : "", missing };
}

/** 开场异步: 对缺交接的最近会话补生成(下次会话可见) */
export function backfillMissing(keys: string[]): void {
  if (!keys.length) return;
  void (async () => {
    try { await backfillStale("", keys); } catch { /* 下次再试 */ }
  })();
}
