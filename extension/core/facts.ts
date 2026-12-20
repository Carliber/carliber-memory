/**
 * facts.ts — facts + diary (v6 §8.2 / §11.2 / §11.3)
 * facts: retain 子串去重 / 曝光衰减(每会话一次) / recall 恢复 / 冲突裁决; diary: 30min 合并 / worklog 原料。
 */
import { localDate, now } from "./base.ts";
import { counterInc, getRec, insertRec, listRecs, nextSeq, updateRec, type Rec } from "./store.ts";
import { logAction } from "./actions.ts";
import { bigrams, findProjectByName } from "./scope.ts";

export const FACTS_LOAD_BUDGET = 700;
export const FACT_EXPOSURE_MAX = 30;
export const DIARY_MERGE_WINDOW_MS = 30 * 60 * 1000;

// ---------- facts ----------

export interface Fact {
  id: string; scope: string; status: string; content: string; tags: string | null;
  inject: "always" | "recall";   // always=主动注入(装载段常驻, 不参与曝光衰减/预算淘汰); recall=需召回(默认, 预算装+recall 查)
  valid_until: string | null; supersedes_of: string | null; origin: string;
  counters: { recall: number; exposure: number }; created_at: string; updated_at: string | null;
}

export function recToFact(r: Rec): Fact {
  const d = r.data ?? {};
  return {
    id: r.id, scope: r.scope, status: r.status, content: r.body ?? r.title,
    tags: d.tags ?? null, inject: d.inject === "always" ? "always" : "recall",
    valid_until: d.valid_until ?? null, supersedes_of: d.supersedes_of ?? null,
    origin: String(d.origin ?? "retain"),
    counters: { recall: Number(r.counters?.recall ?? 0), exposure: Number(r.counters?.exposure ?? 0) },
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

function factScopes(scope: string): string[] {
  return scope === "global" ? ["global"] : ["global", scope];
}

export function activeFacts(scope: string): Fact[] {
  const n = now();
  return listRecs("fact", { scopes: factScopes(scope), statuses: ["active"] }).map(recToFact)
    .filter((f) => !f.valid_until || f.valid_until > n);
}

function sortForLoad(list: Fact[]): Fact[] {
  return [...list].sort((a, b) => {
    const ia = a.inject === "always" ? 0 : 1, ib = b.inject === "always" ? 0 : 1;
    if (ia !== ib) return ia - ib;   // 主动注入(always)恒排最前, 预算内必装
    const dr = b.counters.recall - a.counters.recall;
    if (dr) return dr;
    const ka = a.updated_at || a.created_at;
    const kb = b.updated_at || b.created_at;
    return ka === kb ? 0 : ka < kb ? 1 : -1;
  });
}

/** 曝光衰减: 本项目 facts 装载 ≥30 次仍零召回 -> 转按需(不装载可 recall 不删); global 恒装载; inject=always 免衰减(主动注入) */
export function factsForLoad(scope: string): Fact[] {
  return activeFacts(scope).filter((f) => f.inject === "always" || f.scope === "global" || f.counters.recall > 0 || f.counters.exposure < FACT_EXPOSURE_MAX);
}

export function factsBudgeted(scope: string, maxChars = FACTS_LOAD_BUDGET): { list: Fact[]; hidden: number } {
  const sorted = sortForLoad(factsForLoad(scope));
  const list: Fact[] = [];
  let used = 0;
  for (const f of sorted) {
    const cost = f.content.length + (f.tags?.length ?? 0) + 12;
    if (list.length > 0 && used + cost > maxChars) break;
    list.push(f);
    used += cost;
  }
  return { list, hidden: sorted.length - list.length };
}

export function markFactsLoaded(ids: string[]): void {
  for (const id of ids) counterInc(id, "exposure", 1);
}

export function markFactsRecalled(ids: string[]): void {
  for (const id of ids) counterInc(id, "recall", 1);
}

export function searchFacts(kw: string): Fact[] {
  const terms = kw.trim().split(/\s+/).filter(Boolean).map((t) => t.toLowerCase());
  if (!terms.length) return [];
  return listRecs("fact").map(recToFact).filter((f) => {
    const hay = `${f.content} ${f.tags ?? ""}`.toLowerCase();
    return terms.some((t) => hay.includes(t));
  });
}

/** retain: 子串去重(完全相同/一方包含 -> 旧条 recall++ 不新建) */
export function retainFact(content: string, tags: string | null, scope: string, validUntil: string | null, inject?: "always" | "recall", writerModel?: string): { status: "created" | "dup"; id: string } {
  const c = content.trim();
  for (const f of activeFacts(scope)) {
    const old = f.content.trim();
    if (old === c || old.includes(c) || c.includes(old)) {
      counterInc(f.id, "recall", 1);
      return { status: "dup", id: f.id };
    }
  }
  const id = `f:${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  insertRec({
    id, kind: "fact", scope, status: "active", title: c.slice(0, 80), body: c,
    data: { tags, valid_until: validUntil, inject: inject ?? "recall", supersedes_of: null, origin: "retain", ...(writerModel ? { writer_model: writerModel } : {}) },
    counters: { recall: 0, exposure: 0 }, actor: "agent",
  });
  return { status: "created", id };
}

export function archiveFact(id: string): boolean {
  const r = getRec(id);
  if (!r || r.kind !== "fact" || r.status !== "active") return false;
  updateRec(id, { status: "archived" }, { type: "record.archived", actor: "user" });
  return true;
}

/** 沉淀(learned/冲突路径): new / update / conflict 三动作 */
export function settleFact(
  content: string, tags: string | null, scope: string,
  action: "new" | "update" | "conflict", supersedesId?: string,
): { status: "created" | "dup" | "superseded" | "conflict" | "rejected"; id?: string; note?: string } {
  const c = content.trim();
  if (!c) return { status: "rejected" };
  for (const f of activeFacts(scope)) {
    const old = f.content.trim();
    if (old === c || old.includes(c) || c.includes(old)) {
      counterInc(f.id, "recall", 1);
      return { status: "dup", id: f.id };
    }
  }
  const id = `f:${now().replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const base = { tags, valid_until: null, origin: "settle" };
  if (action === "update" && supersedesId) {
    const old = getRec(supersedesId);
    if (!old || old.kind !== "fact" || old.status !== "active") return { status: "rejected", note: `supersedes 目标 ${supersedesId} 非 active` };
    updateRec(supersedesId, { status: "superseded" }, { type: "record.status", actor: "system" });
    insertRec({ id, kind: "fact", scope, status: "active", title: c.slice(0, 80), body: c, data: { ...base, supersedes_of: supersedesId }, counters: { recall: 0, exposure: 0 }, actor: "system" });
    return { status: "superseded", id };
  }
  if (action === "conflict" && supersedesId) {
    const old = getRec(supersedesId);
    if (!old || old.kind !== "fact" || old.status !== "active") return { status: "rejected", note: `conflict 目标 ${supersedesId} 非 active` };
    updateRec(supersedesId, { status: "conflict" }, { type: "record.status", actor: "system" });
    insertRec({ id, kind: "fact", scope, status: "conflict", title: c.slice(0, 80), body: c, data: { ...base, supersedes_of: supersedesId }, counters: { recall: 0, exposure: 0 }, actor: "system" });
    logAction(scope, "fact_conflict", `两条记忆冲突, 暂按新的: 「${c.slice(0, 40)}」(旧: 「${String(old.body ?? old.title).slice(0, 40)}」)— 不同意说一声`);
    return { status: "conflict", id };
  }
  insertRec({ id, kind: "fact", scope, status: "active", title: c.slice(0, 80), body: c, data: { ...base, supersedes_of: null }, counters: { recall: 0, exposure: 0 }, actor: "system" });
  return { status: "created", id };
}

export function listConflicts(scope: string): Fact[] {
  return listRecs("fact", { scopes: factScopes(scope), statuses: ["conflict"] }).map(recToFact);
}

/** 裁决冲突: keep 恢复 active; 同组对立条(keep.supersedes_of / 指向 keep 的 conflict 条) -> archived */
export function resolveConflict(keepId: string): { resolved: number } | { error: string } {
  const r = getRec(keepId);
  if (!r || r.kind !== "fact" || r.status !== "conflict") return { error: `无 conflict 事实 ${keepId}` };
  const group = new Set<string>([keepId]);
  const so = r.data?.supersedes_of;
  if (so) group.add(String(so));
  for (const other of listRecs("fact", { statuses: ["conflict"] })) {
    if (other.data?.supersedes_of === keepId) group.add(other.id);
  }
  group.delete(keepId);
  updateRec(keepId, { status: "active" }, { type: "record.status", actor: "user" });
  let resolved = 1;
  for (const id of group) {
    if (id === keepId) continue;
    updateRec(id, { status: "archived" }, { type: "record.status", actor: "user" });
    resolved++;
  }
  return { resolved };
}

// ---------- diary ----------

export interface DiaryRow {
  id: string; title: string; outcome: string | null; minutes: number | null;
  local_date: string; project_id: number | null; session_key: string;
  task_id: string | null; status: string; kind: string | null; created_at: string; updated_at: string | null;
}

export function recToDiary(r: Rec): DiaryRow {
  const d = r.data ?? {};
  return {
    id: r.id, title: r.title, outcome: d.outcome ?? null, minutes: d.minutes == null ? null : Number(d.minutes),
    local_date: String(d.local_date ?? localDate(r.created_at)), project_id: d.project_id == null ? null : Number(d.project_id),
    session_key: String(d.session_key ?? ""), task_id: d.task_id ?? null, status: r.status,
    kind: d.kind == null ? null : String(d.kind),
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

function dice(a: string, b: string): number {
  const x = bigrams(a);
  const y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let hit = 0;
  for (const g of x) if (y.has(g)) hit++;
  return (2 * hit) / (x.size + y.size);
}

export function addDiary(input: {
  key: string; projectId: number | null; title: string; outcome?: string | null;
  minutes?: number | null; taskId?: string | null; kind?: string | null; writerModel?: string;
}): { id: string; merged: boolean } {
  const title = input.title.trim().slice(0, 80);
  const today = localDate();
  const nowMs = Date.now();
  const candidates = listRecs("diary", { statuses: ["active"] }).map(recToDiary)
    .filter((d) => d.local_date === today && d.session_key === input.key && d.project_id === input.projectId);
  for (const d of candidates) {
    const fresh = nowMs - Date.parse(d.created_at) <= DIARY_MERGE_WINDOW_MS;
    if (!fresh || dice(d.title, title) < 0.5) continue;
    const rec = getRec(d.id)!;
    const newOutcome = input.outcome?.trim() || d.outcome;
    const newMinutes = (d.minutes ?? 0) + (input.minutes ?? 0) || null;
    updateRec(d.id, {
      data: { ...rec.data, outcome: newOutcome, minutes: newMinutes, task_id: input.taskId ?? d.task_id },
    }, { type: "record.status", actor: "agent" });
    return { id: d.id, merged: true };
  }
  const seq = nextSeq("diary_seq");
  const id = `d:${seq}`;
  insertRec({
    id, kind: "diary", scope: input.projectId == null ? "none" : `p:${input.projectId}`, status: "active",
    title, body: input.outcome ?? null,
    data: {
      outcome: input.outcome ?? null, minutes: input.minutes ?? null, task_id: input.taskId ?? null,
      local_date: today, session_key: input.key, project_id: input.projectId,
      ...(input.kind ? { kind: input.kind } : {}), ...(input.writerModel ? { writer_model: input.writerModel } : {}),
    },
    counters: {}, actor: "agent",
  });
  return { id, merged: false };
}

export function updateDiary(id: string, patch: { title?: string; outcome?: string; minutes?: number | null }): boolean {
  const r = getRec(id);
  if (!r || r.kind !== "diary") return false;
  const d = { ...(r.data ?? {}) };
  if (patch.outcome !== undefined) d.outcome = patch.outcome;
  if (patch.minutes !== undefined) d.minutes = patch.minutes;
  updateRec(id, { ...(patch.title !== undefined ? { title: patch.title.slice(0, 80), body: d.outcome ?? null } : {}), data: d }, { type: "record.status", actor: "agent" });
  return true;
}

export function mergeDiary(dstId: string, srcIds: string[]): { merged: number } {
  const dst = getRec(dstId);
  if (!dst || dst.kind !== "diary") return { merged: 0 };
  let minutes = Number(dst.data?.minutes ?? 0) || null;
  const outcomes: string[] = dst.data?.outcome ? [String(dst.data.outcome)] : [];
  let merged = 0;
  for (const sid of srcIds) {
    if (sid === dstId) continue;
    const s = getRec(sid);
    if (!s || s.kind !== "diary" || s.status !== "active") continue;
    if (s.data?.minutes) minutes = (minutes ?? 0) + Number(s.data.minutes);
    if (s.data?.outcome) outcomes.push(String(s.data.outcome));
    updateRec(sid, { status: "archived" }, { type: "record.merged", extra: { merged_into: dstId } });
    merged++;
  }
  const outcome = outcomes.join("; ") || null;
  updateRec(dstId, { body: outcome, data: { ...dst.data, outcome, minutes } }, { type: "record.status", actor: "agent" });
  return { merged };
}

export function diaryRecent(days: number, projectId: number | null = null): DiaryRow[] {
  const cutoff = localDate(new Date(Date.now() - days * 86_400_000).toISOString());
  return listRecs("diary", { statuses: ["active"] }).map(recToDiary)
    .filter((d) => d.local_date >= cutoff)
    .filter((d) => projectId == null || d.project_id === projectId)
    .sort((a, b) => a.local_date.localeCompare(b.local_date) || a.created_at.localeCompare(b.created_at));
}

export function diaryTodayCount(): number {
  const today = localDate();
  return listRecs("diary", { statuses: ["active"] }).map(recToDiary).filter((d) => d.local_date === today).length;
}

export interface DiaryActionParams {
  action: string; text?: string; outcome?: string; minutes?: number;
  project?: string; id?: number; ids?: number[]; days?: number; kind?: string;
}

export function diaryAction(p: DiaryActionParams, ctx: { key: string; projectId: number | null; writerModel?: string }): string {
  const resolvePid = (): { ok: true; pid: number | null } | { ok: false; error: string } => {
    if (p.project) {
      const proj = findProjectByName(p.project);
      if (!proj) return { ok: false, error: `Error: 未注册项目 ${p.project}` };
      return { ok: true, pid: proj.id };
    }
    return { ok: true, pid: ctx.projectId };
  };
  if (p.action === "add") {
    if (!p.text?.trim()) return "Error: text 必填";
    const rp = resolvePid();
    if (!rp.ok) return rp.error;
    const r = addDiary({ key: ctx.key, projectId: rp.pid, title: p.text, outcome: p.outcome ?? null, minutes: p.minutes ?? null, kind: p.kind ?? null, writerModel: ctx.writerModel });
    return `${r.merged ? "已合并到日记" : "已记日记"} ${r.id}: ${p.text.slice(0, 30)}`;
  }
  if (p.action === "update") {
    if (p.id == null) return "Error: id 必填";
    const ok = updateDiary(`d:${p.id}`, { title: p.text, outcome: p.outcome, minutes: p.minutes });
    return ok ? `已更新日记 #${p.id}` : `Error: 无日记 #${p.id}`;
  }
  if (p.action === "merge") {
    if (p.id == null || !Array.isArray(p.ids) || !p.ids.length) return "Error: id 与 ids 必填";
    const r = mergeDiary(`d:${p.id}`, p.ids.map((n) => `d:${n}`));
    return `已并入 ${r.merged} 条`;
  }
  if (p.action === "list") {
    const days = Number(p.days) || 3;
    let pid: number | null = ctx.projectId;
    if (p.project) {
      const rp = resolvePid();
      if (!rp.ok) return rp.error;
      pid = rp.pid;
    }
    const rows = diaryRecent(days, p.project || pid != null ? pid : null);
    if (!rows.length) return `(近 ${days} 天无日记)`;
    return rows.map((d) => `${d.id} ${d.local_date} ${d.title}${d.outcome ? ` (${d.outcome})` : ""}${d.minutes ? ` ${d.minutes}min` : ""}`).join("\n");
  }
  return "Error: action 须为 add|update|merge|list";
}
