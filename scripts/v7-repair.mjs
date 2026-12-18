/**
 * scripts/v7-repair.mjs — carliber-memory v7 真库数据修复(一次性; 幂等; 需 CARLIBER_ALLOW_REAL=1)
 *
 * 覆盖 DESIGN-v7 §4.9:
 *   1. p:52–57 壳项目处置(p:52/53/54/56 删除; p:55 hmisService + p:57 ZxServer 补全)
 *   2. 垃圾教训归档(title「纠正:%」/ advice「按用户纠正执行%」, 只归档 active)
 *   3. 缺 sessions 行补齐(settleSession 降级版) + artifacts 空行从 jsonl 补
 *   4. messages 全量回填(342 jsonl) + sessions.model_mix
 *   5. 项目台账补全: aliases→names 合并(等权) + description/kind/names 补全 + last_active_at/session_keys 回填
 *   6. 输出事实冲突清单(不自动裁决)
 *
 * 用法: CARLIBER_ALLOW_REAL=1 node scripts/v7-repair.mjs [--apply]
 *       不带 --apply 只打印计划(仍会跑 schema 幂等迁移, 因为读写 memory.db 需先 migrate)
 * 前置: 已备份 memory.db(backups/v7-pre-*)。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { getDb, now } from "../extension/core/base.ts";
import { getRec, listRecs, updateRec } from "../extension/core/store.ts";
import {
  findProjectByName, listProjects, removeProject, upsertProject,
} from "../extension/core/scope.ts";
import {
  ensureSession, getSessionRow, readPiTranscript, settleSession,
} from "../extension/core/handoff.ts";
import { backfillAllMessages } from "../extension/core/messages.ts";
import { piSessionsDir, sessionJsonlPath } from "../extension/core/paths.ts";

const APPLY = process.argv.includes("--apply");
const log = (...a) => console.log(...a);

function walkJsonl(root) {
  const out = [];
  const walk = (d) => {
    let ents;
    try { ents = readdirSync(d); } catch { return; }
    for (const e of ents) {
      const p = join(d, e);
      try {
        if (statSync(p).isDirectory()) walk(p);
        else if (e.endsWith(".jsonl")) out.push(p);
      } catch { /* skip */ }
    }
  };
  walk(root);
  return out;
}

function firstSessionCwd(jsonlPath) {
  try {
    const head = readFileSync(jsonlPath, "utf8").slice(0, 4000);
    const line = head.split("\n").find((l) => l.includes('"type":"session"'));
    if (line) return JSON.parse(line).cwd ?? "";
  } catch { /* ignore */ }
  return "";
}

const report = { shells: [], lessonsArchived: [], sessionsAdded: [], artifactsFilled: 0, messages: null, projectsUpdated: [], conflicts: [] };

// ---------- 1. 壳项目处置 ----------
log("== 1. 壳项目处置 ==");
const shellRemove = ["tongxl", "work", "miracle9-demo-single", "LieJianServerBs"];
for (const slug of shellRemove) {
  const p = findProjectByName(slug);
  if (!p) { log(`  - ${slug}: 不存在(已处理)`); continue; }
  const tasks = listRecs("task", { scopes: [`p:${p.id}`] }).filter((t) => t.status === "active" || t.status === "queued");
  if (tasks.length) { log(`  ! ${slug}(p:${p.id}) 仍有 ${tasks.length} 条未归档任务, 跳过`); continue; }
  if (APPLY) { const r = removeProject(p.slug); log(`  - ${slug}(p:${p.id}): ${r.ok ? "已删(归档) 会话置 NULL" : r.error}`); }
  else log(`  - ${slug}(p:${p.id}): 计划删除`);
  report.shells.push(slug);
}

// 补全 hmisService / ZxServer
const fills = [
  { slug: "hmisService", patch: { kind: "work", description: "列检HMIS数据接口服务", names: ["hmisService", "列检HMIS数据接口服务", "列检", "hmis"] } },
  { slug: "ZxServer", patch: { kind: "work", description: "miracle3 demo 项目(ZxServer 公司项目)", names: ["ZxServer"] } },
  { slug: "exam-v2", patch: { kind: "personal", description: "考试系统 exam-v2(Java21 + SpringBoot3; 11 业务模块)", names: ["exam-v2"] } },
  { slug: "novel-writer", patch: { kind: "personal", description: "中文长篇小说桌面写作工具", names: ["novel-writer"] } },
  { slug: "project", patch: { kind: "personal", description: "临时/测试项目(cron 巡检)", names: ["project"] } },
];
for (const f of fills) {
  const p = findProjectByName(f.slug);
  if (!p) { log(`  ! ${f.slug} 不存在, 跳过补全`); continue; }
  if (APPLY) upsertProject(p.slug, f.patch);
  log(`  - ${APPLY ? "已补全" : "计划补全"} ${f.slug}: ${f.patch.description}`);
}

// ---------- 2. 垃圾教训归档 ----------
log("== 2. 垃圾教训归档 ==");
const junk = listRecs("lesson", { statuses: ["active"] }).filter((r) =>
  /^纠正\s*[:：]/.test(r.title) || /^按用户纠正执行/.test(r.body ?? ""));
for (const r of junk) {
  if (APPLY) updateRec(r.id, { status: "archived" }, { type: "record.archived", actor: "user", extra: { why: "v7 清理: 模板垃圾教训" } });
  report.lessonsArchived.push(r.id);
  log(`  - ${APPLY ? "已归档" : "计划归档"} ${r.id} 「${r.title.slice(0, 30)}」`);
}
if (!junk.length) log("  (无 active 垃圾教训)");

// ---------- 3. sessions 缺行补齐 + artifacts 回填 ----------
log("== 3. sessions 缺行补齐 + artifacts 回填 ==");
const files = walkJsonl(piSessionsDir());
log(`  jsonl 总数: ${files.length}`);
const missing = [];
const artifactFixes = [];
for (const f of files) {
  const key = basename(f).replace(/\.jsonl$/, "");
  const cwd = firstSessionCwd(f);
  const row = getSessionRow(key);
  if (!row) missing.push({ key, cwd, f });
  else {
    const arts = (() => { try { const a = JSON.parse(row.artifacts ?? "[]"); return Array.isArray(a) ? a : []; } catch { return []; } })();
    if (!arts.length && cwd) artifactFixes.push({ key, cwd, f });
  }
}
log(`  缺 sessions 行: ${missing.length}; artifacts 空(待查 jsonl): ${artifactFixes.length}`);
for (const m of missing) {
  if (!m.cwd) { log(`  ! 无 cwd, 跳过 ${m.key}`); continue; }
  if (APPLY) {
    ensureSession(m.key, m.cwd);
    try { await settleSession(m.key, m.cwd, { final: true }); report.sessionsAdded.push(m.key); } catch (e) { log(`  ! settle 失败 ${m.key}: ${e?.message ?? e}`); }
  } else report.sessionsAdded.push(m.key);
}
log(`  补 sessions: ${report.sessionsAdded.length}${APPLY ? " 条" : " 条(计划)"}`);
for (const a of artifactFixes) {
  const jp = existsSync(a.f) ? a.f : sessionJsonlPath(a.cwd, a.key);
  if (!existsSync(jp)) continue;
  try {
    const t = await readPiTranscript(jp);
    if (!t.artifacts.length) continue;
    report.artifactsFilled++;
    if (!APPLY) continue;
    const db = getDb();
    db.prepare("UPDATE sessions SET artifacts = ? WHERE session_key = ?").run(JSON.stringify(t.artifacts), a.key);
    const row = getSessionRow(a.key);
    if (row?.handoff) {
      try {
        const h = JSON.parse(row.handoff);
        if (!Array.isArray(h.artifacts) || !h.artifacts.length) {
          h.artifacts = t.artifacts.slice(-20);
          db.prepare("UPDATE sessions SET handoff = ? WHERE session_key = ?").run(JSON.stringify(h), a.key);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
log(`  artifacts 补: ${report.artifactsFilled}${APPLY ? " 条" : " 条(计划)"}`);

// ---------- 4. messages 全量回填 ----------
log("== 4. messages 全量回填 ==");
if (APPLY) {
  report.messages = backfillAllMessages();
  log(`  回填: ${JSON.stringify(report.messages)}`);
} else {
  log("  (dry-run 跳过)");
}

// ---------- 5. 项目台账补全(aliases→names 等 + last_active_at/session_keys) ----------
log("== 5. 项目台账补全 ==");
const db = getDb();
for (const p of listProjects()) {
  const rec = getRec(`p:${p.id}`);
  if (!rec) continue;
  const d = { ...(rec.data ?? {}) };
  const names = Array.from(new Set([
    String(rec.title),
    ...(Array.isArray(d.names) ? d.names.map(String) : []),
    ...(Array.isArray(d.aliases) ? d.aliases.map(String) : []),
  ].map((s) => s.trim()).filter(Boolean)));
  delete d.aliases;
  const sess = db.prepare("SELECT session_key, started_at, ended_at FROM sessions WHERE project_id = ? ORDER BY started_at DESC").all(p.id);
  const lastActive = sess.map((s) => s.ended_at || s.started_at).filter(Boolean).sort().pop() ?? d.last_active_at ?? null;
  d.names = names;
  d.last_active_at = lastActive;
  d.session_keys = sess.slice(0, 20).map((s) => s.session_key);
  if (APPLY) updateRec(rec.id, { data: d }, { type: "record.status", actor: "user", extra: { v7_backfill: true } });
  report.projectsUpdated.push(p.slug);
  log(`  - ${p.slug}(p:${p.id}) names=${names.length} sessions=${sess.length} last=${lastActive ?? "-"}`);
}

// ---------- 6. 冲突事实清单(不自动裁决) ----------
log("== 6. conflict facts (待用户裁决, 不自动改) ==");
for (const r of listRecs("fact", { statuses: ["conflict"] })) {
  report.conflicts.push(r.id);
  log(`  - ${r.id}: ${String(r.body ?? r.title).slice(0, 60)}`);
}

log("\n== 报告 ==");
log(JSON.stringify({ ...report, projectsUpdated: report.projectsUpdated.length }, null, 1));
log(APPLY ? "\nAPPLIED" : "\nDRY-RUN ONLY (加 --apply 才写库)");
