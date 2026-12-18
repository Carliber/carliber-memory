/**
 * scripts/migrate-v5-to-v6.mjs — 旧系统(lessons.db/facts.db/tasks.db) -> v6 memory.db
 *
 * 安全: ① 先按 sqlite3 .backup 备份旧三库与目标 memory.db ② 只读打开旧库的备份副本 ③ 幂等(已存在 record/session 跳过或补空字段)
 * 目标库: CARLIBER_STATE_DIR(默认真库目录); 旧库源目录: CARLIBER_LEGACY_DIR(默认真库目录)。
 * 真库写入需显式 CARLIBER_ALLOW_REAL=1(由 gate.assertSandbox 强制)。
 * 作用域映射: 'global' -> 'global'; 旧 scope 命中项目 slug(忽略大小写) -> p:<id>;
 *   旧 scope 不在旧 projects 但旧 sessions 有 basename(cwd)==scope 目录证据 -> 新建项目期(同 slug, path=该 cwd, kind=misc);
 *   其余(无目录证据的散 scope, 如 cc-smoke-m7) -> 'none'。
 * 数据映射: lessons -> records(kind=lesson, channel→delivery, detector→trigger, counters, promotedAt 按 failure 预填);
 *   facts -> records(kind=fact); diary -> records(kind=diary, status=active, meta diary_seq);
 *   projects -> records(kind=project, 保留旧数字 ID, meta project_seq); tasks -> records(kind=task, steps/session_keys/done_at, meta task_seq);
 *   sessions -> sessions 表(已有行只补空字段, 不覆盖 v6 已写入的 handoff/素材)。
 */
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { getDb, now, localDate, STATE_DIR, REAL_STATE_DIR } from "../extension/core/base.ts";
import { getRec, insertRec, metaGet, metaSet } from "../extension/core/store.ts";
import { findProjectByName, listProjects, upsertProject, PROJECT_KINDS } from "../extension/core/scope.ts";

const LEGACY = process.env.CARLIBER_LEGACY_DIR ?? REAL_STATE_DIR;
const TARGET = STATE_DIR;

if (TARGET === REAL_STATE_DIR && process.env.CARLIBER_ALLOW_REAL !== "1") {
  throw new Error("写真库迁移需显式 CARLIBER_ALLOW_REAL=1; 先用 CARLIBER_STATE_DIR=<沙箱> 做 dry-run");
}
if (!existsSync(join(LEGACY, "tasks.db"))) throw new Error(`旧库不存在: ${LEGACY}/tasks.db`);

const compact = (ts) => ts.replace(/[-:TZ.]/g, "").slice(0, 14);
const backupDir = join(TARGET, "backups", `v5-migrate-${compact(now())}`);
mkdirSync(backupDir, { recursive: true });

function backupDb(src, name) {
  if (!existsSync(src)) return null;
  const dst = join(backupDir, name);
  execFileSync("sqlite3", [src, `.backup ${dst}`], { stdio: ["ignore", "ignore", "pipe"] });
  return dst;
}
// 备份先行: 旧三库 + 目标 memory.db(若已存在)
const bakLessons = backupDb(join(LEGACY, "lessons.db"), "lessons.db");
const bakFacts = backupDb(join(LEGACY, "facts.db"), "facts.db");
const bakTasks = backupDb(join(LEGACY, "tasks.db"), "tasks.db");
const bakTarget = backupDb(join(TARGET, "memory.db"), "memory.db");
console.log(`[backup] ${backupDir}`);

function openRO(p) {
  try { return new DatabaseSync(p, { readOnly: true }); } catch { return new DatabaseSync(p); }
}
const rows = (db, sql, ...params) => db.prepare(sql).all(...params);
const parseJson = (s, d) => { try { return s ? JSON.parse(String(s)) : d; } catch { return d; } };

const oldTasks = openRO(bakTasks);
const oldLessons = bakLessons ? openRO(bakLessons) : null;
const oldFacts = bakFacts ? openRO(bakFacts) : null;

const db = getDb(); // 目标库(自建 schema)

const stats = {
  backupDir, projectsNew: 0, projectsSkipped: 0, legacyProjects: [], unmappedScopes: [],
  lessonsNew: 0, lessonsSkipped: 0, factsNew: 0, factsSkipped: 0,
  diaryNew: 0, diarySkipped: 0, tasksNew: 0, tasksSkipped: 0,
  sessionsNew: 0, sessionsMerged: 0,
};

// ---------- 1. 项目(保留旧数字 ID) ----------
const projectIds = new Set(listProjects().map((p) => p.id));
const slugToId = new Map(listProjects().map((p) => [p.slug.toLowerCase(), p.id]));
let maxOldPid = 0;
for (const op of rows(oldTasks, "SELECT * FROM projects ORDER BY id")) {
  const id = Number(op.id);
  if (!Number.isInteger(id) || id <= 0) continue;
  maxOldPid = Math.max(maxOldPid, id);
  if (getRec(`p:${id}`)) { stats.projectsSkipped++; }
  else {
    const kind = PROJECT_KINDS.includes(String(op.kind)) ? String(op.kind) : "misc";
    const aliases = parseJson(op.aliases, []);
    const paths = parseJson(op.paths, []);
    insertRec({
      id: `p:${id}`, kind: "project", scope: "global", status: "active", title: String(op.slug),
      body: op.description ? String(op.description) : null,
      data: {
        kind, description: String(op.description ?? ""),
        aliases: Array.isArray(aliases) ? aliases.map(String) : [],
        paths: Array.isArray(paths) ? paths.map(String) : [],
        cwd: String(op.cwd ?? ""),
      },
      counters: {}, actor: "system", eventType: "record.migrated",
    });
    db.prepare("UPDATE records SET created_at = ?, updated_at = ? WHERE id = ?").run(op.created_at ?? now(), op.last_active_at ?? null, `p:${id}`);
    stats.projectsNew++;
  }
  if (op.slug) slugToId.set(String(op.slug).toLowerCase(), id);
  projectIds.add(id);
}
metaSet("project_seq", String(Math.max(Number(metaGet("project_seq") ?? 0), maxOldPid)));

// ---------- 2. 未匹配旧 scope: 有目录证据的建项目, 其余 -> none ----------
const scopeSet = new Set();
for (const r of rows(oldLessons, "SELECT DISTINCT scope FROM lessons")) if (r.scope) scopeSet.add(String(r.scope));
for (const r of rows(oldFacts, "SELECT DISTINCT scope FROM facts")) if (r.scope) scopeSet.add(String(r.scope));
const sessionCwds = rows(oldTasks, "SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL AND cwd != ''").map((r) => String(r.cwd));
for (const sc of scopeSet) {
  if (sc === "global" || slugToId.has(sc.toLowerCase())) continue;
  const cwds = sessionCwds.filter((c) => basename(c) === sc);
  if (cwds.length) {
    const existing = findProjectByName(sc);
    let id;
    if (existing) id = existing.id;
    else {
      id = upsertProject(sc, { paths: [...new Set(cwds)], kind: "misc" });
      stats.legacyProjects.push({ scope: sc, id, paths: [...new Set(cwds)] });
    }
    slugToId.set(sc.toLowerCase(), id);
    projectIds.add(id);
  } else {
    stats.unmappedScopes.push(sc);
  }
}

function newScope(oldScope) {
  const s = String(oldScope ?? "");
  if (!s) return "none";
  if (s === "global") return "global";
  const id = slugToId.get(s.toLowerCase());
  return id != null ? `p:${id}` : "none";
}

// ---------- 3. lessons ----------
if (oldLessons) {
  for (const r of rows(oldLessons, "SELECT * FROM lessons ORDER BY rowid")) {
    const id = String(r.id);
    if (getRec(id)) { stats.lessonsSkipped++; continue; }
    const det = parseJson(r.detector_json, null);
    let trigger;
    if (det && det.type === "argsRegex" && typeof det.pattern === "string") {
      trigger = { type: "argsRegex", tools: Array.isArray(det.tools) && det.tools.length ? det.tools.map(String) : ["bash", "edit", "write"], pattern: det.pattern };
    } else if (det && det.type === "builtin" && typeof det.name === "string") {
      trigger = { type: "builtin", name: det.name };
    } else trigger = { type: "semantic" };
    const channel = String(r.channel ?? "");
    const resident = Number(r.resident) === 1;
    const delivery = channel === "resident" || resident ? "always" : trigger.type === "semantic" ? "semantic" : "hit";
    const c = parseJson(r.counters_json, {});
    const hit = Number(c.hit ?? 0), failure = Number(c.failure ?? 0), recall = Number(c.recall ?? 0);
    // 旧 v5 failure 升级无档位记录; 按已完成档位(每 3 次一档, 最多 2 档)预填 promotedAt, 避免迁移后下一次失败立刻跳级
    const promotedAt = Array.from({ length: Math.min(2, Math.floor(failure / 3)) }, (_, i) => (i + 1) * 3);
    const severity = ["critical", "high", "medium", "low"].includes(String(r.severity)) ? String(r.severity) : "medium";
    const origin = r.origin === "advisor" ? "agent" : String(r.origin ?? "agent");
    const data = { trigger, delivery, severity, origin, promotedAt, criticalCandidate: Number(r.critical_candidate) || 0 };
    // 旧库里 21 条 advice 存成 JSON 字符串数组 -> 归一为多行文本
    let advice = String(r.advice ?? "");
    if (advice.trim().startsWith("[")) {
      const arr = parseJson(advice, null);
      if (Array.isArray(arr) && arr.length && arr.every((x) => typeof x === "string")) advice = arr.join("\n");
    }
    insertRec({
      id, kind: "lesson", scope: newScope(r.scope), status: r.status === "archived" ? "archived" : "active",
      title: String(r.title ?? "").slice(0, 80), body: advice,
      data, counters: { hit, failure, recall }, actor: "system", eventType: "record.migrated",
    });
    db.prepare("UPDATE records SET created_at = ?, updated_at = ? WHERE id = ?").run(r.created_at ?? now(), r.updated_at ?? null, id);
    stats.lessonsNew++;
  }
}

// ---------- 4. facts ----------
if (oldFacts) {
  for (const r of rows(oldFacts, "SELECT * FROM facts ORDER BY rowid")) {
    const id = String(r.id);
    if (getRec(id)) { stats.factsSkipped++; continue; }
    const c = parseJson(r.counters_json, {});
    const status = ["active", "archived", "conflict", "superseded", "expired"].includes(String(r.status)) ? String(r.status) : "active";
    insertRec({
      id, kind: "fact", scope: newScope(r.scope), status,
      title: String(r.content ?? "").slice(0, 80), body: String(r.content ?? ""),
      data: {
        tags: r.tags ?? null, valid_until: r.valid_until ?? null,
        supersedes_of: r.supersedes_of ?? null, origin: r.origin ?? "import",
      },
      counters: { recall: Number(c.recall ?? 0), exposure: Number(c.exposure ?? 0) },
      actor: "system", eventType: "record.migrated",
    });
    db.prepare("UPDATE records SET created_at = ?, updated_at = ? WHERE id = ?").run(r.created_at ?? now(), r.updated_at ?? null, id);
    stats.factsNew++;
  }
}

// ---------- 5. diary ----------
let maxDiaryId = 0;
for (const r of rows(oldFacts, "SELECT * FROM diary ORDER BY id")) {
  const n = Number(r.id);
  if (!Number.isFinite(n)) continue;
  maxDiaryId = Math.max(maxDiaryId, n);
  const id = `d:${n}`;
  if (getRec(id)) { stats.diarySkipped++; continue; }
  const pid = r.project_id == null ? null : Number(r.project_id);
  const scope = pid != null ? (projectIds.has(pid) ? `p:${pid}` : "none") : newScope(r.scope);
  const title = String(r.title ?? "").slice(0, 80);
  const outcome = r.outcome == null ? null : String(r.outcome);
  insertRec({
    id, kind: "diary", scope, status: "active", title, body: outcome,
    data: {
      outcome, minutes: r.minutes == null ? null : Number(r.minutes),
      task_id: r.task_id ?? null, local_date: r.local_date || localDate(r.ts ?? now()),
      session_key: "", project_id: pid,
    },
    counters: {}, actor: "system", eventType: "record.migrated",
  });
  db.prepare("UPDATE records SET created_at = ?, updated_at = ? WHERE id = ?").run(r.ts ?? now(), r.updated_at ?? null, id);
  stats.diaryNew++;
}
metaSet("diary_seq", String(Math.max(Number(metaGet("diary_seq") ?? 0), maxDiaryId)));

// ---------- 6. tasks(+ task_sessions -> session_keys) ----------
const keyMap = new Map();
for (const r of rows(oldTasks, "SELECT task_id, session_key FROM task_sessions ORDER BY joined_at")) {
  const k = Number(r.task_id);
  if (!keyMap.has(k)) keyMap.set(k, []);
  if (r.session_key && !keyMap.get(k).includes(String(r.session_key))) keyMap.get(k).push(String(r.session_key));
}
let maxTaskId = 0;
for (const r of rows(oldTasks, "SELECT * FROM tasks ORDER BY id")) {
  const n = Number(r.id);
  if (!Number.isFinite(n)) continue;
  maxTaskId = Math.max(maxTaskId, n);
  const id = `T${n}`;
  if (getRec(id)) { stats.tasksSkipped++; continue; }
  const pid = r.project_id == null ? null : Number(r.project_id);
  const scope = pid != null ? (projectIds.has(pid) ? `p:${pid}` : "none") : "none";
  const rawSteps = parseJson(r.steps, []);
  const steps = Array.isArray(rawSteps) ? rawSteps.map((s) => ({ text: String(s?.text ?? s ?? ""), done: !!s?.done })) : [];
  const status = ["active", "queued", "done", "cancelled"].includes(String(r.status)) ? String(r.status) : "queued";
  insertRec({
    id, kind: "task", scope, status, title: String(r.title ?? "").slice(0, 100), body: r.goal ?? null,
    data: {
      project_id: pid, goal: r.goal ?? null, steps, priority: Number(r.priority) || 1,
      session_keys: keyMap.get(n) ?? [], parent_id: r.parent_id ?? null, done_at: r.done_at ?? null,
    },
    counters: {}, actor: "system", eventType: "record.migrated",
  });
  db.prepare("UPDATE records SET created_at = ?, updated_at = ? WHERE id = ?").run(r.created_at ?? now(), r.updated_at ?? null, id);
  stats.tasksNew++;
}
metaSet("task_seq", String(Math.max(Number(metaGet("task_seq") ?? 0), maxTaskId)));

// ---------- 7. sessions(已有行只补空字段) ----------
const getSess = (k) => db.prepare("SELECT * FROM sessions WHERE session_key = ?").get(k);
for (const s of rows(oldTasks, "SELECT * FROM sessions ORDER BY started_at")) {
  const key = String(s.session_key);
  const ex = getSess(key);
  const artifacts = s.artifacts && String(s.artifacts).trim() ? String(s.artifacts) : "[]";
  if (!ex) {
    db.prepare(
      "INSERT INTO sessions(session_key, cwd, project_id, started_at, ended_at, summary, handoff, artifacts, dirty, updated_at, material) VALUES (?,?,?,?,?,?,?,?,?,?, '{}')",
    ).run(key, String(s.cwd ?? ""), s.project_id ?? null, s.started_at ?? now(), s.ended_at ?? null, s.summary ?? null, s.handoff ?? null, artifacts, Number(s.dirty ?? 0), s.updated_at ?? null);
    stats.sessionsNew++;
  } else {
    const merged = {
      project_id: ex.project_id ?? (s.project_id ?? null),
      ended_at: ex.ended_at ?? (s.ended_at ?? null),
      summary: ex.summary ?? (s.summary ?? null),
      handoff: ex.handoff ?? (s.handoff ?? null),
      artifacts: ex.artifacts && ex.artifacts !== "[]" ? ex.artifacts : artifacts,
      dirty: ex.handoff ? ex.dirty : Number(s.dirty ?? ex.dirty ?? 1),
      updated_at: ex.updated_at ?? (s.updated_at ?? null),
    };
    db.prepare("UPDATE sessions SET project_id=?, ended_at=?, summary=?, handoff=?, artifacts=?, dirty=?, updated_at=? WHERE session_key=?")
      .run(merged.project_id, merged.ended_at, merged.summary, merged.handoff, merged.artifacts, merged.dirty, merged.updated_at, key);
    stats.sessionsMerged++;
  }
}

// ---------- 8. 对账汇总 ----------
const count = (sql) => Number((db.prepare(sql).get() ?? {}).n ?? 0);
const summary = {
  ...stats,
  target: TARGET,
  recordsByKind: db.prepare("SELECT kind, status, COUNT(*) n FROM records GROUP BY kind, status ORDER BY kind, status").all(),
  sessionsTotal: count("SELECT COUNT(*) n FROM sessions"),
  lessonsActive: count("SELECT COUNT(*) n FROM records WHERE kind='lesson' AND status='active'"),
  lessonsResident: count("SELECT COUNT(*) n FROM records WHERE kind='lesson' AND status='active' AND json_extract(data,'$.delivery')='always'"),
  factsActive: count("SELECT COUNT(*) n FROM records WHERE kind='fact' AND status='active'"),
  tasksQueued: count("SELECT COUNT(*) n FROM records WHERE kind='task' AND status='queued'"),
  meta: Object.fromEntries(db.prepare("SELECT key,val FROM meta WHERE key LIKE '%seq' OR key LIKE 'sweep:%'").all().map((r) => [r.key, r.val])),
};
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
