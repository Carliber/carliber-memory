/**
 * tools/merge-projects.mjs — 一次性项目合并迁移(用户拍板 2026-12-20: 一个项目绝两条记录)
 * 用法: node tools/merge-projects.mjs <fromId> <toId>   例: node tools/merge-projects.mjs 4 5
 * 迁移: 六表 scope + tasks/diaries data.project_id + sessions.project_id + events/embeddings scope → to;
 *       to 项目 paths/cws/names 合并 from 的; from 行物理删除(绝两条)。
 * 事务: 全程单事务, 任何一步失败回滚; 事务外校验 from 引用清零。
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { homedir } from "node:os";

const [from, to] = [Number(process.argv[2]), Number(process.argv[3])];
if (!from || !to || from === to) { console.error("用法: node tools/merge-projects.mjs <fromId> <toId>"); process.exit(1); }
const db = new DatabaseSync(join(homedir(), ".local/state/carliber-memory/memory.db"));
const FROM = `p:${from}`, TO = `p:${to}`;
const n = (sql, ...a) => db.prepare(sql).run(...a).changes;
const q = (sql, ...a) => db.prepare(sql).all(...a);

// 预检
const fromRow = q("SELECT id, title, status, data FROM projects WHERE id = ?", FROM)[0];
const toRow = q("SELECT id, title, data FROM projects WHERE id = ?", TO)[0];
if (!fromRow) { console.error(`Error: 无 ${FROM}`); process.exit(1); }
if (!toRow) { console.error(`Error: 无 ${TO}`); process.exit(1); }
const fd = JSON.parse(fromRow.data), td = JSON.parse(toRow.data);
const pl = (s) => String(s).trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
const merge = (fresh, old) => [...fresh.filter(Boolean), ...old.filter((o) => !fresh.some((x) => pl(x) === pl(o)))].slice(0, 5);

const counts = {};
const countAll = () => {
  counts.scope = {};
  for (const t of ["tasks", "facts", "diaries", "lessons", "notes", "events", "embeddings"]) counts.scope[t] = q(`SELECT COUNT(*) c FROM ${t} WHERE scope = ?`, FROM)[0].c;
  counts.pid = q("SELECT COUNT(*) c FROM tasks WHERE json_extract(data,'$.project_id') = ?", from)[0].c + q("SELECT COUNT(*) c FROM diaries WHERE json_extract(data,'$.project_id') = ?", from)[0].c;
  counts.sessions = q("SELECT COUNT(*) c FROM sessions WHERE project_id = ?", from)[0].c;
};
countAll();
console.log(`合并 ${fromRow.title}(${FROM}) → ${toRow.title}(${TO}); 迁移前引用:`, JSON.stringify(counts));

db.exec("BEGIN");
try {
  const t2 = q("SELECT COUNT(*) c FROM tasks WHERE json_extract(data,'$.project_id') = ? AND scope NOT IN (?, ?)", from, FROM, TO)[0].c;
  if (t2 > 0) throw new Error("tasks 存在 data.project_id=from 但 scope 不是 p:from 的混合行, 先人工核对");
  let total = 0;
  for (const t of ["tasks", "facts", "diaries", "lessons", "notes", "events", "embeddings"]) total += n(`UPDATE ${t} SET scope = ? WHERE scope = ?`, TO, FROM);
  total += n("UPDATE tasks SET data = json_set(data, '$.project_id', ?) WHERE json_extract(data,'$.project_id') = ?", to, from);
  total += n("UPDATE diaries SET data = json_set(data, '$.project_id', ?) WHERE json_extract(data,'$.project_id') = ?", to, from);
  total += n("UPDATE sessions SET project_id = ? WHERE project_id = ?", to, from);
  // to 项目属性合并(paths/cws 头插 to 原值, names 并集)
  const nd = { ...td, paths: merge(td.paths ?? [], fd.paths ?? []), cws: merge(td.cws ?? [], fd.cws ?? []), names: [...(td.names ?? []), ...(fd.names ?? [])].filter((x, i, a) => a.indexOf(x) === i) };
  delete nd.cwd; delete nd.aliases;
  n("UPDATE projects SET data = ?, updated_at = ?, version = version + 1 WHERE id = ?", JSON.stringify(nd), new Date().toISOString(), TO);
  n("DELETE FROM projects WHERE id = ?", FROM);
  db.exec("COMMIT");
  console.log(`已迁移 ${total} 行引用; ${TO} paths=[${nd.paths.join(", ")}] cws=[${nd.cws.join(", ")}] names=[${nd.names.join(", ")}]; ${FROM} 行已删`);
} catch (e) {
  db.exec("ROLLBACK");
  console.error(`迁移失败已回滚: ${e.message}`);
  process.exit(1);
}

// 事后校验: from 引用清零 + to 项目唯一
const leftover = { ...counts.scope && {} };
let bad = 0;
for (const t of ["tasks", "facts", "diaries", "lessons", "notes", "events", "embeddings"]) bad += q(`SELECT COUNT(*) c FROM ${t} WHERE scope = ?`, FROM)[0].c;
bad += q("SELECT COUNT(*) c FROM sessions WHERE project_id = ?", from)[0].c;
bad += q("SELECT COUNT(*) c FROM tasks WHERE json_extract(data,'$.project_id') = ?", from)[0].c;
bad += q("SELECT COUNT(*) c FROM diaries WHERE json_extract(data,'$.project_id') = ?", from)[0].c;
const dup = q("SELECT title, COUNT(*) c FROM projects WHERE status='active' GROUP BY title HAVING c > 1");
console.log(`校验: ${FROM} 残留引用=${bad}(须 0); 同名双活=${JSON.stringify(dup)}(须空)`);
process.exit(bad || dup.length ? 1 : 0);
