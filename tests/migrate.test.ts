/**
 * tests/migrate.test.ts — v7.4 records 单表物理拆分验收: 旧库迁移 / 六表生成列 / store 路由往返 / 未知 kind 响亮中止
 * 运行: CARLIBER_TEST=1 CARLIBER_STATE_DIR=<沙箱> node tests/migrate.test.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// ---------- fixture: 手工造一个 v7.3 旧 schema 库(records 单表 + events + meta) ----------
const dir1 = mkdtempSync(join(tmpdir(), "cm-mig-"));
const oldDb = join(dir1, "memory.db");
{
  const db = new DatabaseSync(oldDb);
  db.exec(`CREATE TABLE records (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL,
    title TEXT NOT NULL, body TEXT, data TEXT NOT NULL DEFAULT '{}',
    counters TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT,
    version INTEGER NOT NULL DEFAULT 1)`);
  db.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, type TEXT NOT NULL, record_id TEXT, scope TEXT, session_key TEXT, actor TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}')");
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, val TEXT)");
  const ins = db.prepare("INSERT INTO records(id, kind, scope, status, title, body, data, counters, created_at, version) VALUES (?,?,?,?,?,?,?,?,?,?)");
  ins.run("T1", "task", "p:1", "done", "拆表任务", "目标全文", JSON.stringify({ goal: "目标全文", priority: 3, steps: [{ text: "步骤A", done: true }, { text: "步骤B", done: false }], project_id: 1, creator_key: "sess-a", session_keys: ["sess-a"], done_at: "2026-12-20T00:00:00Z" }), JSON.stringify({ recall: 2 }), "2026-12-19T00:00:00Z", 4);
  ins.run("f:20261220000000-aaaa", "fact", "global", "active", "全局记忆", "完整内容", JSON.stringify({ tags: "env,decision", inject: "always", origin: "retain", valid_until: null, supersedes_of: null }), JSON.stringify({ recall: 5, exposure: 1 }), "2026-12-18T00:00:00Z", 1);
  ins.run("d:7", "diary", "p:1", "active", "写日志", "结果", JSON.stringify({ outcome: "结果", minutes: 30, task_id: "T1", local_date: "2026-12-20", session_key: "sess-a", project_id: 1 }), "{}", "2026-12-20T00:00:00Z", 1);
  ins.run("l:xyz123", "lesson", "global", "active", "教训标题", "可执行建议", JSON.stringify({ severity: "high", delivery: "semantic", origin: "agent", trigger: { type: "semantic" } }), JSON.stringify({ hit: 1 }), "2026-12-19T00:00:00Z", 1);
  ins.run("p:1", "project", "global", "active", "demo", "描述", JSON.stringify({ kind: "work", names: ["demo", "演示"], paths: ["/tmp/demo"], repo: "", cwd: "", description: "描述" }), "{}", "2026-12-18T00:00:00Z", 2);
  ins.run("n:20261220000000-bbbb", "note", "none", "active", "笔记首行", "笔记全文", JSON.stringify({ sessionKey: "sess-a", cwd: "E:/x" }), "{}", "2026-12-20T00:00:00Z", 1);
  db.prepare("INSERT INTO events(ts, type, record_id, scope, actor, payload) VALUES (?,?,?,?,?,?)").run("2026-12-19T00:00:00Z", "record.created", "T1", "p:1", "agent", JSON.stringify({ prev: null, after: {} }));
  db.prepare("INSERT INTO meta(key, val) VALUES ('schema_version','7')").run();
  db.close();
}
process.env.CARLIBER_STATE_DIR = dir1;
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
process.env.CARLIBER_PI_SESSIONS_DIR = join(dir1, "pi-sessions");
process.env.CARLIBER_NO_EMBED ??= "1";

const B = await import("../extension/core/base.ts");
const ST = await import("../extension/core/store.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

// ---------- 旧库迁移 ----------
const db = B.getDb();
const tbl = (n: string) => !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(n);
t("mig: 六张物理表建立", ["tasks", "facts", "diaries", "lessons", "projects", "notes"].every(tbl));
t("mig: 阶段1 records 表保留(两阶段首连只拷贝)", tbl("records"));
t("mig: 阶段1 迁移标记 records_migrated_at 在", !!db.prepare("SELECT val FROM meta WHERE key = 'records_migrated_at'").get());
t("mig: schema_version=8", (db.prepare("SELECT val FROM meta WHERE key='schema_version'").get() as { val: string }).val === "8");
t("mig: events 表保留(事件源不断)", Number((db.prepare("SELECT COUNT(*) c FROM events").get() as { c: number }).c) === 1);

// 生成列: data JSON 关键字段展开成真列
const t1 = db.prepare("SELECT goal, priority, steps, project_id, creator_key, done_at FROM tasks WHERE id = 'T1'").get() as Record<string, unknown>;
t("mig: tasks 生成列展开(goal/priority/project_id/creator_key)", t1?.goal === "目标全文" && Number(t1?.priority) === 3 && Number(t1?.project_id) === 1 && t1?.creator_key === "sess-a" && t1?.done_at === "2026-12-20T00:00:00Z");
t("mig: tasks steps(JSON 数组列)", Array.isArray(JSON.parse(String(t1?.steps))) && JSON.parse(String(t1.steps)).length === 2);
const f1 = db.prepare("SELECT tags, inject, origin FROM facts WHERE id LIKE 'f:%'").get() as Record<string, unknown>;
t("mig: facts 生成列(tags/inject)", f1?.tags === "env,decision" && f1?.inject === "always");
const l1 = db.prepare("SELECT severity, delivery, trigger FROM lessons WHERE id = 'l:xyz123'").get() as Record<string, unknown>;
t("mig: lessons 生成列(severity/delivery/trigger)", l1?.severity === "high" && l1?.delivery === "semantic" && String(l1?.trigger).includes("semantic"));
const p1 = db.prepare("SELECT ptype, names, paths FROM projects WHERE id = 'p:1'").get() as Record<string, unknown>;
t("mig: projects 生成列(ptype=work/names 数组)", p1?.ptype === "work" && Array.isArray(JSON.parse(String(p1?.names))) && JSON.parse(String(p1.names)).length === 2);
const n1 = db.prepare("SELECT session_key, cwd FROM notes WHERE id LIKE 'n:%'").get() as Record<string, unknown>;
t("mig: notes 生成列(驼峰键 sessionKey 正确提取)", n1?.session_key === "sess-a" && n1?.cwd === "E:/x");
const d1 = db.prepare("SELECT minutes, local_date, project_id FROM diaries WHERE id = 'd:7'").get() as Record<string, unknown>;
t("mig: diaries 生成列(minutes/local_date)", Number(d1?.minutes) === 30 && d1?.local_date === "2026-12-20");
t("mig: 每表行数=1(全量迁移无丢行)", ["tasks", "facts", "diaries", "lessons", "projects", "notes"].every((tb) => Number((db.prepare(`SELECT COUNT(*) c FROM ${tb}`).get() as { c: number }).c) === 1));

// ---------- store 路由往返(旧数据经接口读回) ----------
const rec = ST.getRec("T1");
t("route: getRec 按前缀路由(kind 还原)", rec?.kind === "task" && rec?.title === "拆表任务" && rec?.data.priority === 3 && rec?.version === 4);
t("route: getRec 跨类路由(fact/note/diary)", ST.getRec("p:1")?.kind === "project" && ST.getRec("d:7")?.kind === "diary" && (ST.getRec("n:20261220000000-bbbb")?.kind === "note"));
const tasks = ST.listRecs("task");
t("route: listRecs(kind) 走分表", tasks.length === 1 && tasks[0].id === "T1");
const upd = ST.updateRec("T1", { status: "queued" }, { type: "record.status" });
t("route: updateRec 路由表写回", upd?.status === "queued" && upd?.version === 5);
ST.counterInc("T1", "recall", 1);
t("route: counterInc 路由", Number(ST.getRec("T1")?.counters?.recall) === 3);
const rev = ST.revertLast("T1");
t("route: revertLast 跨表回放(payload prev 快照)", rev.ok === true && (rev.ok && rev.rec.status === "done") && (rev.ok && rev.rec.version === 7), JSON.stringify(rev.ok ? { status: rev.rec.status, version: rev.rec.version } : rev));

// 新写入走分表 + 生成列同步
const r2 = ST.insertRec({ id: "T99", kind: "task", scope: "p:1", title: "新任务", body: "新目标", data: { goal: "新目标", priority: 7, steps: [{ text: "s1", done: false }] } });
t("route: insertRec 写入分表(生成列即时生效)", r2.id === "T99" && db.prepare("SELECT goal, priority FROM tasks WHERE id='T99'").get().goal === "新目标" && Number(db.prepare("SELECT priority FROM tasks WHERE id='T99'").get().priority) === 7);
t("route: 未知 kind 响亮抛错", (() => { try { ST.insertRec({ id: "z:1", kind: "zombie", scope: "none", title: "x" }); return false; } catch { return true; } })());
t("route: 未知前缀 id 路由抛错", (() => { try { ST.getRec("z:9"); return false; } catch { return true; } })());

// ---------- 阶段2: 旧连接过渡期写入 → closeDb 重连 → 差量补拷 + 旧表让位 ----------
{
  const oldConn = new DatabaseSync(oldDb); // 模拟旧 pi 进程(旧代码仍写 records)
  oldConn.prepare("INSERT INTO records(id, kind, scope, status, title, body, data, counters, created_at, version) VALUES (?,?,?,?,?,?,?,?,?,?)").run("T2", "task", "p:1", "queued", "过渡期写入", "旧连接写的", JSON.stringify({ goal: "旧连接写的", priority: 1 }), "{}", "2026-12-20T00:00:00Z", 1);
  oldConn.close();
}
B.closeDb();
const db2 = B.getDb(); // 新连接触发阶段2: 差量补拷 + 旧表让位 + 消标记
const tbl2 = (n: string) => !!db2.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(n);
const t2row = db2.prepare("SELECT title, goal FROM tasks WHERE id='T2'").get() as Record<string, unknown>;
t("mig: 阶段2 差量带走过渡期写入(T2 入 tasks)", Number((db2.prepare("SELECT COUNT(*) c FROM tasks").get() as { c: number }).c) === 3 && t2row?.title === "过渡期写入" && t2row?.goal === "旧连接写的");
t("mig: 阶段2 重连后 records 让位(换轨完成)", !tbl2("records"));
t("mig: 阶段2 迁移标记消了", !db2.prepare("SELECT val FROM meta WHERE key = 'records_migrated_at'").get());
const t1v = db2.prepare("SELECT title, version FROM tasks WHERE id='T1'").get() as Record<string, unknown>;
t("mig: 阶段2 原数据无伤(新表优先, 旧值不回滚新连接变更)", t1v?.title === "拆表任务" && Number(t1v?.version) === 7);

console.log(`\n=== migrate: ${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
