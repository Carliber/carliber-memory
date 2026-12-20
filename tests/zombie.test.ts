// 临时: 未知 kind 迁移中止验证(响亮报错不静默丢行)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const d = mkdtempSync(join(tmpdir(), "cm-zombie-"));
const db = new DatabaseSync(join(d, "memory.db"));
db.exec(`CREATE TABLE records(id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT, status TEXT, title TEXT, body TEXT, data TEXT DEFAULT '{}', counters TEXT DEFAULT '{}', created_at TEXT, updated_at TEXT, version INTEGER DEFAULT 1)`);
db.prepare("INSERT INTO records(id, kind, scope, status, title) VALUES ('z:1', 'zombie', 'none', 'active', 'x')").run();
db.close();

process.env.CARLIBER_STATE_DIR = d;
process.env.CARLIBER_TEST = "1";
process.env.CARLIBER_NO_EMBED = "1";
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
try {
  await import("../extension/core/base.ts").then((B) => B.getDb());
  console.log("FAIL: 未抛错(静默丢行风险)");
  process.exit(1);
} catch (e) {
  const ok = String(e).includes("未知 kind") && String(e).includes("zombie");
  console.log(ok ? "OK: 未知 kind 迁移响亮中止" : `FAIL: 抛错但文案异常: ${String(e).slice(0, 120)}`);
  process.exit(ok ? 0 : 1);
}
