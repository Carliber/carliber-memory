/**
 * tasks.ts — 任务台账 (v6 §11.1): 项目→任务两级, 每项目进行中 ≤1, 每会话同时进行 ≤1, 排队按 priority DESC, id ASC
 */
import { now } from "./base.ts";
import { getRec, insertRec, listRecs, nextSeq, updateRec, type Rec } from "./store.ts";
import { classifyProject, findProjectByName, getProject, listProjects, resolveScope } from "./scope.ts";
import { addDiary, retainFact } from "./facts.ts";

export interface Step { text: string; done: boolean }
export interface Task {
  id: number; recId: string; projectId: number | null; title: string; goal: string | null;
  steps: Step[]; status: string; priority: number; sessionKeys: string[]; ownerPid: number | null;
  creatorKey: string | null;   // 创建会话(排队任务 session_keys 为空, 创建会话身份靠它; 会话项目回落链用)
  created_at: string; updated_at: string | null; done_at: string | null;
}

export function recToTask(r: Rec): Task {
  const d = r.data ?? {};
  return {
    id: Number(String(r.id).replace(/^T/, "")), recId: r.id,
    projectId: d.project_id == null ? null : Number(d.project_id),
    title: r.title, goal: r.body ?? null,
    steps: Array.isArray(d.steps) ? d.steps.map((s: any) => ({ text: String(s?.text ?? ""), done: !!s?.done })) : [],
    status: r.status, priority: Number(d.priority ?? 1),
    creatorKey: d.creator_key == null ? null : String(d.creator_key),
    sessionKeys: Array.isArray(d.session_keys) ? d.session_keys.map(String) : [],
    ownerPid: d.owner_pid == null ? null : Number(d.owner_pid),
    created_at: r.created_at, updated_at: r.updated_at, done_at: d.done_at ?? null,
  };
}

export function getTask(n: number): Task | undefined {
  const r = getRec(`T${n}`);
  return r && r.kind === "task" ? recToTask(r) : undefined;
}

function rank(status: string): number {
  if (status === "active") return 0;
  if (status === "queued") return 1;
  return 2;
}

/** 列表排序上下文: 当前项目(会话变量, 不从 cwd 推) + 会话 key(本会话接手的任务置顶) */
export interface ListOpts { key?: string; projectId?: number | null }

/** 接手写入: owner_pid 替换(死进程残留不保留), session_keys 保留历史 */
function setOwner(recId: string, ctx: TaskCtx, extraData: Record<string, unknown> = {}): void {
  const rec = getRec(recId)!;
  updateRec(recId, {
    data: { ...(rec.data ?? {}), owner_pid: ctx.pid ?? null, ...extraData },
  }, { type: "record.status", actor: "agent" });
}

/**
 * 会话的当前项目(2026-12-20 用户指令「没任务也要挂项目」): 有进行中任务 → 任务项目;
 * 归档/无任务不丢身份, 回落链: 本会话最近任务(任意状态, 含归档)的项目 → 本会话最近日记的项目 → cwd 归类(传 cwd 时)。
 * 是压缩后主线锾点之一: 身份丢失则压缩后只剩 cwd 误导方向。
 */
export function sessionProject(key: string, pid?: number, cwd?: string): number | null {
  const active = sessionCurrentTasks(key, pid).find((t) => t.status === "active");
  if (active?.projectId != null) return active.projectId;
  // 回落 1: 本会话最近的任务(接手或创建, 任意状态, 含归档)的项目——任务干完, 项目身份仍在; 从最近往回找第一条有项目的(无项目任务不抹身份)
  const mineTasks = listRecs("task").map(recToTask)
    .filter((t) => t.sessionKeys.includes(key) || t.creatorKey === key);
  for (let i = mineTasks.length - 1; i >= 0; i--) {
    if (mineTasks[i].projectId != null) return mineTasks[i].projectId;
  }
  // 回落 2: 本会话最近的日记的项目
  const diaries = listRecs("diary").map((r) => (r.data ?? {}) as { session_key?: string; project_id?: number | null });
  for (let i = diaries.length - 1; i >= 0; i--) {
    const d = diaries[i];
    if (d.session_key === key && d.project_id != null) return Number(d.project_id);
  }
  // 回落 3: cwd 归类(无任何会话历史时的新会话)
  if (cwd != null) { try { return resolveScope(cwd).projectId; } catch { return null; } }
  return null;
}

/** 进程存活探测: process.kill(pid, 0) 抛 ESRCH=进程不存在; EPERM=存在(别用户进程) */
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * 回收死进程接手的任务: owner_pid 的进程已死 且 其会话 key 不是当前会话(resume 兼容: pi -r 重启后 key 不变 pid 变)
 * → 转回 queued(待接手), 清 owner_pid/session_keys, 步骤进度保留。
 * 返回被回收的任务。
 */
export function reclaimDeadOwners(cur: { key: string; pid?: number; alive?: (pid: number) => boolean }): Task[] {
  const alive = cur.alive ?? pidAlive;
  const out: Task[] = [];
  for (const t of listRecs("task").map(recToTask)) {
    if (t.status !== "active" || t.ownerPid == null) continue;
    if (t.ownerPid === cur.pid) continue;                    // 当前进程自己
    if (t.sessionKeys.includes(cur.key)) continue;           // resume 接续: 同 key 新进程接手
    if (alive(t.ownerPid)) continue;                         // 进程还活着
    updateRec(t.recId, { status: "queued", data: { ...(getRec(t.recId)!.data ?? {}), owner_pid: null, session_keys: [] } }, { type: "record.status", actor: "agent", extra: { reclaimed: "dead-owner" } });
    out.push(getTask(t.id)!);
  }
  return out;
}

export function listTasks(pid?: number | null, all = false, o: ListOpts = {}): Task[] {
  const cur = o.projectId ?? null;
  const mine = (t: Task): boolean => !!o.key && t.status === "active" && t.sessionKeys.includes(o.key);
  const projRank = (t: Task): number => (cur != null && t.projectId === cur ? 0 : t.projectId != null ? 1 : 2);
  const tasks = listRecs("task").map(recToTask)
    .filter((t) => pid === undefined || t.projectId === pid)
    .filter((t) => all || t.status === "active" || t.status === "queued");
  return tasks.sort((a, b) =>
    (Number(mine(b)) - Number(mine(a)))                    // 1. 本会话接手的进行中置顶
    || (projRank(a) - projRank(b))                        // 2. 当前项目 → 其他项目 → 无项目
    || (rank(a.status) - rank(b.status))                  // 3. 进行中 → 排队
    || (a.status === "queued" ? (b.priority - a.priority) || (a.id - b.id) : a.status === "active" ? a.id - b.id : b.id - a.id));
}

export function projectSlugOf(pid: number | null): string {
  if (pid == null) return "无项目";
  return getProject(pid)?.slug ?? `#${pid}`;
}

export function taskLine(t: Task, key?: string, pid?: number): string {
  const steps = t.steps.length ? ` [${t.steps.filter((s) => s.done).length}/${t.steps.length}]` : "";
  const mine = (key && t.sessionKeys.includes(key)) || (pid != null && t.ownerPid === pid) ? " · 本会话已接手" : "";
  const pri = t.status === "queued" && t.priority > 1 ? ` (p${t.priority})` : "";
  return `T${t.id} ${t.title}${steps}${mine}${pri}`;
}

function demoteActive(pid: number, excludeId?: number): Task[] {
  const out: Task[] = [];
  for (const t of listRecs("task", { scopes: [`p:${pid}`] }).map(recToTask)) {
    if (t.status !== "active" || t.id === excludeId) continue;
    updateRec(t.recId, { status: "queued" }, { type: "record.status", extra: { demoted_by: "active-cap" } });
    out.push(t);
  }
  return out;
}

export function sessionCurrentTasks(key: string, pid?: number): Task[] {
  return listRecs("task").map(recToTask)
    .filter((t) => (t.status === "active" || t.status === "queued") && (t.sessionKeys.includes(key) || (pid != null && t.ownerPid === pid)));
}

export function sessionHasTask(key: string, pid?: number): boolean {
  return sessionCurrentTasks(key, pid).length > 0;
}

/** 进行中任务快照: 判断一个 run 里台账有没有动 */
export interface TaskSnap { id: number; status: string; done: number; total: number; updated: string | null; title: string; next: string | null }
export function sessionTaskSnap(key: string, pid?: number): TaskSnap[] {
  return sessionCurrentTasks(key, pid).filter((t) => t.status === "active").map((t) => ({
    id: t.id, status: t.status, done: t.steps.filter((s) => s.done).length, total: t.steps.length,
    updated: t.updated_at ?? t.created_at, title: t.title, next: t.steps.find((s) => !s.done)?.text ?? null,
  }));
}
/** 快照比较键: 状态/进度/标题/下一步/更新时间(updated_at 毫秒级, 同毫秒内的改动靠前面几项兜住) */
const snapKey = (s: TaskSnap): string => `${s.status}|${s.done}/${s.total}|${s.title}|${s.next ?? ""}|${s.updated}`;
/**
 * run 结束判定: 本 run 用过工具 且 本会话接手的进行中任务原样未动 → 提醒文案; 否则 null
 * reminded = 已提醒过的任务 id(调用方持有): 每任务每会话只提醒一次, 防注入→再跑→再注入的循环
 */
export function taskStaleMessage(before: TaskSnap[] | undefined, after: TaskSnap[], toolCalls: number, reminded: Set<number>): string | null {
  if (!before?.length || toolCalls <= 0) return null;
  const now = new Map(after.map((s) => [s.id, s]));
  const stale = before.filter((b) => now.has(b.id) && snapKey(now.get(b.id)!) === snapKey(b) && !reminded.has(b.id));
  if (!stale.length) return null;
  for (const s of stale) reminded.add(s.id);
  return [
    `[任务未收口] 本轮用了 ${toolCalls} 次工具, 但本会话接手的任务没有变化:`,
    ...stale.map((s) => `  T${s.id} ${s.title} [${s.done}/${s.total}]${s.next ? ` 下一步: ${s.next}` : ""}`),
    "工作已完成 → task step / task done; 未完成 → 继续; 不需要动 → 忽略(本任务本会话只提醒一次)",
  ].join("\n");
}

/** 写/执行类工具名(判定「非问答模式」: 纯问答/查证只读不写; 小写匹配, 覆盖 pi 与常见宿主命名) */
const UNREG_WRITE_TOOLS = new Set(["edit", "write", "multiedit", "multi_edit", "apply_patch", "applypatch", "bash", "shell", "powershell", "execute_command", "run_terminal_command"]);
/**
 * run 结束判定(强制任务注册, 2026-12-20 用户指令): 本 run 用过写/执行类工具(=动手工作, 非问答)
 * 且本会话无进行中任务 → 返回强制注册提醒; hasActive=true、没用写工具或提醒满 3 次(防刷屏) → null。
 * remindCount 由调用方持有(本会话累计, 含本次), 调用方命中即 +1。
 */
export function taskUnregisteredMessage(toolNames: Iterable<string>, hasActive: boolean, remindCount: number): string | null {
  if (hasActive || remindCount >= 3) return null;
  for (const n of toolNames) if (UNREG_WRITE_TOOLS.has(String(n).toLowerCase())) {
    return [
      "[未注册任务] 本轮动用了写/执行类工具(edit/write/bash 等), 属动手工作(非问答), 但本会话没有进行中任务。",
      "强制规则: 动手干活前必须先 task add 注册(步骤一次性拆到原子); 临时/无归属任务可不传 project, 无项目任务合法。",
      "立即 task add(title+steps+when:now) 补注册再继续; 纯查证/回答类工作不受此约束。",
    ].join("\n");
  }
  return null;
}

/** 会话级限制: 一个会话(同 key 或同 pid)同时只进行 1 个任务; 返回本会话正在进行的任务(排除 excludeId 自己) */
function sessionActiveTask(key: string, pid: number | undefined, excludeId?: number): Task | undefined {
  return listRecs("task").map(recToTask).find((t) => t.status === "active" && (t.sessionKeys.includes(key) || (pid != null && t.ownerPid === pid)) && t.id !== excludeId);
}
const sessionBusyError = (t: Task): string =>
  `Error: 本会话正在进行 T${t.id}(先 task suspend ${t.id} 或 task done ${t.id}); 一个会话同时只进行 1 个任务`;

export interface TaskParams {
  action: string; title?: string; goal?: string; steps?: string[];
  when?: string; project?: string; to?: string; id?: number | number[];
  stepDone?: number; priority?: number; learned?: string; outcome?: string;
}

export interface TaskCtx { key: string; cwd: string; writerModel?: string; pid?: number }

function archiveTask(t: Task, extra: { learned?: string; outcome?: string }, key: string, writerModel?: string): void {
  const doneAt = now();
  const rec = getRec(t.recId)!;
  updateRec(t.recId, { status: "done", data: { ...(rec.data ?? {}), done_at: doneAt } }, { type: "record.status" });
  addDiary({ key, projectId: t.projectId, title: t.title, outcome: extra.outcome ?? null, taskId: t.recId, writerModel });
  if (extra.learned?.trim()) {
    const scope = t.projectId == null ? "none" : `p:${t.projectId}`;
    retainFact(extra.learned.trim().slice(0, 60), null, scope, null, writerModel);
  }
}

export function executeTaskAction(p: TaskParams, ctx: TaskCtx): string {
  if (p.action === "list") {
    const all = false;
    const pid = p.project ? findProjectByName(p.project)?.id : undefined;
    if (p.project && pid === undefined) return `Error: 未注册项目 ${p.project}`;
    return fmtTasks(all, ctx.key, pid);
  }
  if (p.action === "add") {
    const title = (p.title ?? "").trim();
    if (!title) return "Error: title 必填";
    if (p.when !== "now" && p.when !== "later") return "Error: when 必填(now|later)";
    let proj = null as ReturnType<typeof findProjectByName> | null;
    if (p.project) {
      proj = findProjectByName(p.project) ?? null;
      if (!proj) return `Error: 未注册项目 ${p.project}(先 /projects add)`;
    } else {
      proj = classifyProject(title);
    }
    const pid = proj?.id ?? null;
    let pri = Number(p.priority ?? 1);
    if (!Number.isInteger(pri) || pri < 1 || pri > 9) pri = 1;
    const steps: Step[] = (Array.isArray(p.steps) ? p.steps : []).map((s) => ({ text: String(s), done: false }));
    if (p.when === "now") {
      const busy = sessionActiveTask(ctx.key, ctx.pid);
      if (busy) return sessionBusyError(busy);
    }
    const prevActive = p.when === "now" && pid != null ? demoteActive(pid) : [];
    const seq = nextSeq("task_seq");
    const id = `T${seq}`;
    const status = p.when === "now" ? "active" : "queued";
    insertRec({
      id, kind: "task", scope: pid == null ? "none" : `p:${pid}`, status, title: title.slice(0, 100),
      body: p.goal?.trim() || null,
      data: {
        project_id: pid, goal: p.goal?.trim() || null, steps, priority: pri,
        session_keys: p.when === "now" ? [ctx.key] : [], owner_pid: p.when === "now" ? (ctx.pid ?? null) : null,
        creator_key: ctx.key, done_at: null,
        ...(ctx.writerModel ? { writer_model: ctx.writerModel } : {}),
      },
      counters: {}, actor: "agent",
    });
    const projText = pid == null ? "【无项目】" : `→ ${projectSlugOf(pid)}`;
    const demotedText = prevActive.length ? `; 原进行中回排队: ${prevActive.map((t) => `T${t.id}`).join(", ")}` : "";
    return `已创建 T${seq}: ${title} (${steps.length} 步) ${projText} — ${p.when === "now" ? "立即进行中" : "排队"}${demotedText}`;
  }
  if (p.action === "continue") {
    if (typeof p.id !== "number") return "Error: id 必填(单个任务号)";
    const t = getTask(p.id);
    if (!t) return `Error: 无任务 T${p.id}`;
    if (t.status !== "active" && t.status !== "queued") return `Error: T${p.id} 已归档, 不能接手`;
    const busy = sessionActiveTask(ctx.key, ctx.pid, t.id);
    if (busy) return sessionBusyError(busy);
    let demoted: Task[] = [];
    if (t.projectId != null) demoted = demoteActive(t.projectId, t.id).filter((x) => x.id !== t.id);
    const rec = getRec(t.recId)!;
    const keys = t.sessionKeys.includes(ctx.key) ? t.sessionKeys : [...t.sessionKeys, ctx.key];
    updateRec(t.recId, { status: "active", data: { ...(rec.data ?? {}), session_keys: keys, owner_pid: ctx.pid ?? t.ownerPid } }, { type: "record.status" });
    return `已接手 T${t.id}: ${t.title}${demoted.length ? `; 原进行中回排队: ${demoted.map((x) => `T${x.id}`).join(", ")}` : ""}`;
  }
  if (p.action === "step") {
    if (typeof p.id !== "number") return "Error: id 必填(单个任务号)";
    const t = getTask(p.id);
    if (!t) return `Error: 无任务 T${p.id}`;
    if (t.status !== "active") return `Error: T${p.id} 非进行中; 先 task continue ${p.id}`;
    if (!t.sessionKeys.includes(ctx.key)) return `Error: T${p.id} 本会话未接手; 先 task continue ${p.id}`;
    const idx = Number(p.stepDone ?? 0) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= t.steps.length) return `Error: stepDone 越界(1..${t.steps.length})`;
    const steps = t.steps.map((s, i) => (i === idx ? { ...s, done: true } : s));
    const rec = getRec(t.recId)!;
    const allDone = steps.length > 0 && steps.every((s) => s.done);
    updateRec(t.recId, { data: { ...(rec.data ?? {}), steps } }, { type: "record.status" });
    const updated = getTask(p.id)!;
    if (allDone) {
      archiveTask(updated, { learned: p.learned, outcome: p.outcome }, ctx.key, ctx.writerModel);
      return `T${p.id} 全部步骤划完, 已归档`;
    }
    return `T${p.id} 已划掉第 ${p.stepDone} 步 (${steps.filter((s) => s.done).length}/${steps.length})`;
  }
  if (p.action === "update") {
    if (typeof p.id !== "number") return "Error: id 必填(单个任务号)";
    const t = getTask(p.id);
    if (!t) return `Error: 无任务 T${p.id}`;
    const pri = p.priority === undefined ? undefined : Number(p.priority);
    if (pri !== undefined && t.status !== "queued") return `Error: T${p.id} 非排队任务, 只有排队任务能改优先级`;
    if (pri !== undefined && (!Number.isInteger(pri) || pri < 1 || pri > 9)) return "Error: priority 须为 1-9 的整数";
    const rec = getRec(t.recId)!;
    updateRec(t.recId, {
      ...(p.title !== undefined ? { title: p.title.trim().slice(0, 100) } : {}),
      ...(p.goal !== undefined ? { body: p.goal.trim() || null } : {}),
      ...(pri !== undefined ? { data: { ...(rec.data ?? {}), priority: pri } } : {}),
    }, { type: "record.status", actor: "agent" });
    return `已更新 T${t.id}${pri !== undefined ? ` (优先级 ${t.priority} → ${pri})` : ""}`;
  }
  if (p.action === "move") {
    if (typeof p.id !== "number") return "Error: id 必填(单个任务号)";
    const t = getTask(p.id);
    if (!t) return `Error: 无任务 T${p.id}`;
    const to = String(p.to ?? "").trim();
    if (!to) return "Error: to 必填(项目名/别名 或 none)";
    let pid: number | null = null;
    if (to !== "none") {
      const proj = findProjectByName(to);
      if (!proj) return `Error: 未注册项目 ${to}`;
      pid = proj.id;
    }
    const rec = getRec(t.recId)!;
    const demoted = pid != null && t.status === "active" ? demoteActive(pid, t.id) : [];
    let status = t.status;
    if (demoted.length && t.status === "active") status = "queued";
    updateRec(t.recId, {
      scope: pid == null ? "none" : `p:${pid}`, status,
      data: { ...(rec.data ?? {}), project_id: pid },
    }, { type: "record.status", actor: "agent" });
    return `T${t.id} 已归到 ${pid == null ? "无项目" : projectSlugOf(pid)}${demoted.length ? `; 目标项目已有进行中, 本任务转排队` : ""}`;
  }
  if (p.action === "done") {
    if (typeof p.id !== "number") return "Error: id 必填(单个任务号)";
    const t = getTask(p.id);
    if (!t) return `Error: 无任务 T${p.id}`;
    if (t.status !== "active" && t.status !== "queued") return `Error: T${p.id} 已归档`;
    archiveTask(t, { learned: p.learned, outcome: p.outcome }, ctx.key, ctx.writerModel);
    return `T${t.id} 已归档${p.outcome ? `: ${p.outcome.slice(0, 40)}` : ""}`;
  }
  if (p.action === "suspend") {
    if (typeof p.id !== "number") return "Error: id 必填(单个任务号)";
    const t = getTask(p.id);
    if (!t) return `Error: 无任务 T${p.id}`;
    if (t.status !== "active" && t.status !== "queued") return `Error: T${p.id} 已归档, 无需挂起`;
    const rec = getRec(t.recId)!;
    updateRec(t.recId, { status: "queued", data: { ...(rec.data ?? {}), session_keys: [] } }, { type: "record.status", actor: "agent" });
    return `T${t.id} 已挂起回排队(解除本会话接手): ${t.title}`;
  }
  if (p.action === "cancel") {
    const ids = Array.isArray(p.id) ? p.id : (typeof p.id === "number" ? [p.id] : []);
    if (!ids.length) return "Error: id 必填(任务号或数组)";
    const done: number[] = [];
    const miss: number[] = [];
    for (const n of ids) {
      const t = getTask(Number(n));
      if (!t || (t.status !== "active" && t.status !== "queued")) { miss.push(Number(n)); continue; }
      updateRec(t.recId, { status: "cancelled" }, { type: "record.status", actor: "agent" });
      done.push(t.id);
    }
    return `已作废 ${done.length} 条${done.length ? `: ${done.map((n) => `T${n}`).join(", ")}` : ""}${miss.length ? `; 跳过无效: ${miss.map((n) => `T${n}`).join(", ")}` : ""}`;
  }
  return `Error: 未知 action ${p.action}`;
}

export function fmtTasks(all: boolean, key?: string, pid?: number): string {
  const rows = listTasks(pid, all);
  if (!rows.length) return all ? "(无任务)" : "(无进行中/排队任务)";
  const byProj = new Map<number | null, Task[]>();
  for (const t of rows) {
    if (!byProj.has(t.projectId)) byProj.set(t.projectId, []);
    byProj.get(t.projectId)!.push(t);
  }
  const out: string[] = [];
  for (const [p, list] of byProj) {
    out.push(`[${projectSlugOf(p)}]`);
    for (const t of list) out.push(`  ${t.status === "done" ? "✓" : t.status === "cancelled" ? "✗" : "·"} ${taskLine(t, key)}${t.goal ? ` — ${t.goal.slice(0, 40)}` : ""}`);
  }
  return out.join("\n");
}

/** 台账段(注入 system 的独立 section): 进行中/排队/本会话接手清单; 无任务返回 undefined */
export function ledgerText(key: string, cwd: string, pid?: number): string | undefined {
  void cwd;
  const active = listTasks(undefined, false).filter((t) => t.status === "active");
  const queued = listTasks(undefined, false).filter((t) => t.status === "queued");
  const mine = sessionCurrentTasks(key, pid);
  if (!active.length && !queued.length && !mine.length) return undefined;
  const lines: string[] = [];
  if (active.length) lines.push(`▣ 进行中: ${active.map((t) => `[${projectSlugOf(t.projectId)}] ${taskLine(t, key, pid)}`).join(" · ")}`);
  else lines.push("▣ 进行中: 无");
  if (queued.length) lines.push(`▦ 排队 ${queued.length} (按优先级): ${queued.slice(0, 8).map((t) => `${taskLine(t, key)}`).join(" · ")}`);
  if (mine.length) {
    lines.push("◇ 本会话接手: " + mine.map((t) => `T${t.id} ${t.title}`).join("; "));
    for (const t of mine) {
      if (!t.steps.length) continue;
      lines.push(`  T${t.id}: ${t.steps.map((s, i) => `${s.done ? "[x]" : "[ ]"} ${i + 1}.${s.text}`).join(" ")}`);
    }
  }
  return lines.join("\n");
}

/** 全库任务计数摘要(footer 右上): `进行中 N · 排队 M` */
export function taskCountsText(): string {
  const all = listTasks(undefined, false);
  const active = all.filter((t) => t.status === "active").length;
  const queued = all.filter((t) => t.status === "queued").length;
  return `进行中 ${active} · 排队 ${queued}`;
}

const WIDGET_MAX_LINES = 3;

/** 任务卡 widget(pi aboveEditor, 至多 3 行): 标题+进度条 / 已完成摘要 / 下一步; 无接手 → 空(隐藏) */
export function widgetLines(key: string | undefined, pid?: number): string[] {
  const all = listTasks(undefined, false);
  const mine = key ? all.filter((t) => t.status === "active" && (t.sessionKeys.includes(key) || (pid != null && t.ownerPid === pid))) : [];
  if (!mine.length) return [];
  const t = mine[0];
  const steps = t.steps ?? [];
  const done = steps.filter((s) => s.done).length;
  const total = steps.length;
  const undone = steps.map((s, i) => ({ s, i })).filter((x) => !x.s.done);
  const bar = total ? ` ${"▰".repeat(done)}${"▱".repeat(total - done)}` : "";
  const lines: string[] = [
    `▣ T${t.id} ${t.title}${total ? ` [${done}/${total}]` : ""}${bar}${mine.length > 1 ? ` +${mine.length - 1}` : ""}`,
  ];
  const doneText = steps.map((s, i) => (s.done ? `${i + 1} ${s.text}` : "")).filter(Boolean).join(" · ");
  if (doneText) lines.push(`已完成 ${doneText}`);
  if (!total) lines.push("▸ 下一步 未拆步骤 · /tasks 看全");
  else if (!undone.length) lines.push("▸ 下一步 全部划完, /task done 归档");
  else {
    const next = undone[0];
    const rest = undone.length > 1 ? ` (另 ${undone.length - 1} 步)` : "";
    lines.push(`▸ 下一步 ${next.i + 1} ${next.s.text}${rest} · /tasks 看全`);
  }
  return lines.slice(0, WIDGET_MAX_LINES);
}

export function resolveProjectId(name: string): number | null {
  return findProjectByName(name)?.id ?? null;
}

export function allProjects() {
  return listProjects();
}
