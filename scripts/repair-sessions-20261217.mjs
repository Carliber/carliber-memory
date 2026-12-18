/**
 * scripts/repair-sessions-20261217.mjs — 一次性修复 sessions 表时间戳与 handoff
 *
 * 背景: 旧结账用 now() 当 ended_at, /reload 触发提前结账, 且部分行 started_at 被首次开账时间覆盖。
 * 口径: started_at = jsonl 首行 session 的 timestamp (= 会话创建/文件名时刻); ended_at = jsonl 最后一条带时间戳的行。
 * 用法:
 *   node scripts/repair-sessions-20261217.mjs                 # dry-run: 只读对比
 *   CARLIBER_ALLOW_REAL=1 node scripts/repair-sessions-20261217.mjs --apply   # 备份后写库
 *   CARLIBER_ALLOW_REAL=1 node scripts/repair-sessions-20261217.mjs --apply --force  # 时间无偏差也重算 handoff
 */
import { DatabaseSync } from "node:sqlite";
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { getDb, STATE_DIR, now } from "../extension/core/base.ts";
import { sessionJsonlPath } from "../extension/core/paths.ts";
import { settleSession, readPiTranscript, materialOf, fallbackHandoff, clipHandoff, getSessionRow, recentHandoffs } from "../extension/core/handoff.ts";

const apply = process.argv.includes("--apply");
const force = process.argv.includes("--force");
if (apply && process.env.CARLIBER_ALLOW_REAL !== "1") {
  console.error("拒绝写库: 需 CARLIBER_ALLOW_REAL=1 (先 dry-run 核对)");
  process.exit(1);
}

const toMs = (ts) => {
  if (ts == null) return null;
  if (typeof ts === "number") return ts;
  const n = Date.parse(String(ts));
  return Number.isNaN(n) ? null : n;
};
const iso = (ms) => (ms == null ? new Date() : new Date(ms)).toISOString();

/** jsonl 真实时间: session 行(或最早 timestamp) → started; 最后带时间戳行 → ended */
async function scanTimes(p) {
  let startedMs = null, endedMs = null;
  const rl = createInterface({ input: createReadStream(p, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.startsWith("{")) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const t = toMs(o.timestamp ?? o.message?.timestamp);
    if (t != null) { if (startedMs == null) startedMs = t; endedMs = t; }
    if (o.type === "session" && toMs(o.timestamp) != null) startedMs = toMs(o.timestamp);
  }
  return { startedMs, endedMs };
}

const db = getDb();
const rows = db.prepare("SELECT session_key, cwd, started_at, ended_at, handoff FROM sessions WHERE ended_at IS NOT NULL ORDER BY started_at").all();
const since = Date.UTC(2026, 11, 17, 0, 0, 0); // 2026-12-17 08:00 北京
const plan = [];
for (const r of rows) {
  const jp = sessionJsonlPath(r.cwd ?? "", r.session_key);
  if (!existsSync(jp)) continue;
  const times = await scanTimes(jp).catch(() => null);
  if (!times || times.endedMs == null || times.endedMs < since) continue;
  const sDb = toMs(r.started_at), eDb = toMs(r.ended_at);
  const dS = Math.abs((sDb ?? 0) - times.startedMs) / 1000;
  const dE = Math.abs((eDb ?? 0) - times.endedMs) / 1000;
  if (!force && dS <= 2 && dE <= 2) continue;
  plan.push({ key: r.session_key, cwd: r.cwd ?? "", before: { started_at: r.started_at, ended_at: r.ended_at }, after: { started_at: iso(times.startedMs), ended_at: iso(times.endedMs) }, dS: Math.round(dS), dE: Math.round(dE) });
}

const fmt = (s) => new Date(s).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).slice(11, 19);
console.log(`待修 ${plan.length} 行 (dry-run=${!apply})`);
for (const p of plan) {
  console.log(`  ${p.key.slice(0, 19)}  ${fmt(p.before.started_at)}→${fmt(p.before.ended_at)}  改为  ${fmt(p.after.started_at)}→${fmt(p.after.ended_at)}  (偏差 s=${p.dS}s e=${p.dE}s)`);
}

if (!apply) {
  console.log("\n预览 handoff 重算 (第一行样例):");
  if (plan[0]) {
    const t = await readPiTranscript(sessionJsonlPath(plan[0].cwd, plan[0].key));
    const m = materialOf(getSessionRow(plan[0].key)?.material);
    const h = clipHandoff(fallbackHandoff({ userMsgs: t.userMsgs.length ? t.userMsgs : m.userMsgs, lastAssistant: t.lastAssistant || m.lastAssistant, artifacts: t.artifacts.length ? t.artifacts : m.artifacts }));
    console.log("  goal:", h.goal, "\n  done:", JSON.stringify(h.done), "\n  doing:", h.doing, "\n  next:", h.next);
  }
  process.exit(0);
}

// ---- apply: 先备份真库 ----
const bak = `${STATE_DIR}/memory.db.bak-repair-${now().replace(/[:.]/g, "-")}`;
db.exec(`VACUUM INTO '${bak.replaceAll("'", "''")}'`);
console.log(`已备份 → ${bak}`);

for (const p of plan) {
  await settleSession(p.key, p.cwd, { final: true });
  db.prepare("UPDATE sessions SET started_at = ?, ended_at = ?, updated_at = ? WHERE session_key = ?").run(p.after.started_at, p.after.ended_at, now(), p.key);
  const row = getSessionRow(p.key);
  console.log(`已修 ${p.key.slice(0, 19)} → ${fmt(row.started_at)}→${fmt(row.ended_at)}`);
}

console.log("\n最近会话衔接重算后:");
console.log(recentHandoffs(plan[0]?.cwd ?? "", null, 3).text);
