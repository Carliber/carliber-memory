/**
 * backfill.mjs — 历史会话回填台账(一次性工具)
 * 用法: node backfill.mjs [--write]
 * 扫描 ~/.pi/agent/sessions/ 全部 *.jsonl:
 *   - 按 cwd 分组回填 projects(created_at=最早会话, last_active_at=最晚)
 *   - 每文件一条 sessions(session_key=文件名去 .jsonl, summary=首条真实用户消息截断)
 * 已存在的 session_key / slug 跳过,不动现有数据。
 */
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";

const WRITE = process.argv.includes("--write");
const SESS_DIR = join(homedir(), ".pi", "agent", "sessions");
const DB_PATH = join(homedir(), ".pi", "agent", "ledger", "ledger.db");

/** 从 jsonl 提取: cwd, startedAt, endedAt, summary(首条真实用户消息), msgCount */
function scanFile(path) {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  let cwd = null, startedAt = null, endedAt = null, summary = null, msgCount = 0;
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "session") { cwd = e.cwd; startedAt = e.timestamp; continue; }
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (e.timestamp) endedAt = e.timestamp;
    if (m.role === "user") {
      msgCount++;
      if (!summary) {
        let t = typeof m.content === "string" ? m.content
          : Array.isArray(m.content) ? m.content.filter(p => p.type === "text").map(p => p.text).join(" ") : "";
        // 跳过系统注入(教训/上下文包裹),只认真人输入
        if (t && !t.startsWith("⚠") && !t.startsWith("<") && !t.startsWith("Caveat:")) {
          summary = t.replace(/\s+/g, " ").slice(0, 120);
        }
      }
    } else if (m.role === "assistant") msgCount++;
  }
  return { cwd, startedAt, endedAt, summary, msgCount };
}

// 1. 扫描
const rows = [];
for (const dir of readdirSync(SESS_DIR, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  for (const f of readdirSync(join(SESS_DIR, dir.name))) {
    if (!f.endsWith(".jsonl")) continue;
    const r = scanFile(join(SESS_DIR, dir.name, f));
    rows.push({ key: f.replace(/\.jsonl$/, ""), file: `${dir.name}/${f}`, ...r });
  }
}
rows.sort((a, b) => (a.startedAt || "").localeCompare(b.startedAt || ""));

// 2. 按 cwd 分组统计
const byCwd = new Map();
for (const r of rows) {
  if (!r.cwd) continue;
  if (!byCwd.has(r.cwd)) byCwd.set(r.cwd, []);
  byCwd.get(r.cwd).push(r);
}

console.log(`扫描 ${rows.length} 个会话文件, ${byCwd.size} 个项目目录:\n`);
for (const [cwd, list] of [...byCwd].sort((a, b) => b[1].length - a[1].length)) {
  const first = list[0].startedAt?.slice(0, 10), last = list[list.length - 1].endedAt?.slice(0, 10);
  console.log(`  ${String(list.length).padStart(3)} 个 | ${first}~${last} | ${basename(cwd) || cwd}`);
}
const noCwd = rows.filter(r => !r.cwd);
if (noCwd.length) console.log(`\n⚠ ${noCwd.length} 个文件无 session 行(损坏/空): ${noCwd.map(r => r.file).join(", ")}`);

// 3. 落库
if (!WRITE) { console.log("\n[dry-run] 加 --write 落库"); process.exit(0); }
const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode=WAL");
let newProjects = 0, newSessions = 0;
const tx = db.exec("BEGIN");
try {
  for (const [cwd, list] of byCwd) {
    const slug = basename(cwd) || cwd.replace(/\W+/g, "-");
    let pid = db.prepare("SELECT id FROM projects WHERE slug=?").get(slug)?.id;
    if (pid == null) {
      pid = Number(db.prepare(
        "INSERT INTO projects(slug,name,cwd,created_at,last_active_at) VALUES (?,?,?,?,?)"
      ).run(slug, slug, cwd, list[0].startedAt, list[list.length - 1].endedAt ?? list[list.length - 1].startedAt).lastInsertRowid);
      newProjects++;
    }
    for (const r of list) {
      const hit = db.prepare("SELECT started_at FROM sessions WHERE session_key=?").get(r.key);
      if (hit) continue; // 已有(含当前活跃会话),只补 summary/ended_at 缺口
      db.prepare(
        "INSERT INTO sessions(session_key,project_id,summary,started_at,ended_at) VALUES (?,?,?,?,?)"
      ).run(r.key, pid, r.summary ? `[历史回填] ${r.summary}` : "[历史回填]", r.startedAt, r.endedAt);
      newSessions++;
    }
  }
  db.exec("COMMIT");
} catch (err) { db.exec("ROLLBACK"); throw err; }
console.log(`\n落库完成: 新增 ${newProjects} 项目, ${newSessions} 会话`);
