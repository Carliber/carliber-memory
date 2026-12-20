/**
 * tests/vec.test.ts — v7.3 语义向量验收: 建表 / KNN roundtrip / 改述召回(fact+对话原文) / scope 过滤 / 同步版不掺语义
 * 运行: CARLIBER_TEST=1 CARLIBER_STATE_DIR=<沙箱> node tests/vec.test.ts
 * 注意: 本文件自删 CARLIBER_NO_EMBED(真跑模型, 模型在 ~/.local/share/carliber-memory/models/, 离线 local_files_only)
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-vec-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
process.env.CARLIBER_PI_SESSIONS_DIR = join(process.env.CARLIBER_STATE_DIR, "pi-sessions");
delete process.env.CARLIBER_NO_EMBED; // 真跑语义通道

const B = await import("../extension/core/base.ts");
const E = await import("../extension/core/embedding.ts");
const V = await import("../extension/core/vec.ts");
const R = await import("../extension/core/recall.ts");
const F = await import("../extension/core/facts.ts");
const M = await import("../extension/core/messages.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

async function waitEmbedRows(n: number, ms = 25000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const c = Number((B.getDb().prepare("SELECT COUNT(*) c FROM embeddings").get() as { c: number }).c);
    if (c >= n) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// 1. 建表
const db = B.getDb();
t("vec: embeddings/embeddings_vec 两表建立",
  !!db.prepare("SELECT name FROM sqlite_master WHERE name = 'embeddings'").get()
  && !!db.prepare("SELECT name FROM sqlite_master WHERE name = 'embeddings_vec'").get());

// 2. 语义通道可用(模型就位)
t("vec: embedding 通道可用(离线模型)", await E.embeddingAvailable());

// 3. KNN roundtrip: 零共同关键词的两句, 语义近邻排第一(ref 用 9001/9002 避开真实 message 自增 id 域)
V.queueEmbed("message", "9001", null, "把会话压缩摘要存到磁盘");
V.queueEmbed("message", "9002", null, "sqlite-vec 扩展加载失败要响亮报错");
t("vec: queueEmbed 后 flush 写入(异步)", await waitEmbedRows(2));
const qv = await E.embedTexts(["压缩摘要落盘保存"]);
t("vec: embedTexts 返回 512 维向量", !!qv?.[0] && qv[0].length === 512);
if (qv?.[0]) {
  const hits = V.knnSearch(qv[0], 2);
  t("vec: KNN 零关键词改述命中(距离 < 1.2)", hits.length > 0 && hits[0].ref === "9001" && hits[0].distance < 1.2, JSON.stringify(hits.slice(0, 2)));
}

// 4. 改述召回 fact(scope 过滤: p:1 的 fact 不进 p:2 的语义结果)
F.retainFact("刀剑封魔录的贴图资源用 whzlib 提取", null, "p:1", null);
F.retainFact("达梦数据库迁移要开兼容模式", null, "global", null);
t("vec: fact 写入后向量落库", await waitEmbedRows(4));
const outA = await R.searchAllAsync("老游戏美术素材解析工具", { scope: "p:1" });
t("vec: 改述语义命中 fact({语义} 标记)", outA.includes("【记忆 facts】") && outA.includes("{语义}"), outA.slice(0, 200));
const outB = await R.searchAllAsync("老游戏美术素材解析工具", { scope: "p:2" });
t("vec: facts 语义命中遵守 scope(他项目 fact 不补位)", !outB.includes("whzlib"));
const outG = await R.searchAllAsync("信创数据库搬迁要处理什么兼容问题", { scope: "p:2" });
t("vec: global fact 语义命中跨 scope", outG.includes("达梦") && outG.includes("{语义}"), outG.slice(0, 200));

// 5. 改述召回对话原文
M.ingestLiveMessage("s-vec-test", { role: "user", text: "帮我把周报汇总成月度总结" });
t("vec: 消息写入后向量落库", await waitEmbedRows(5));
const outC = await R.searchAllAsync("工作日志按月整合", { scope: "p:1" });
t("vec: 改述语义命中对话原文({语义})", outC.includes("【对话原文】") && outC.includes("{语义}"), outC.slice(0, 300));

// 6. 同步版(关键词路)不掺语义
const syncOut = R.searchAll("老游戏美术素材解析工具", { scope: "p:1" });
t("vec: 同步 searchAll 纯关键词(无 {语义} 标记)", !syncOut.includes("{语义}"));

// 7. 语义专用查询: 关键词零命中时仍有语义结果(不再「无匹配」)
const outD = await R.searchAllAsync("古董网游的美术资源怎么拆", { scope: "p:1" });
t("vec: 关键词零命中时语义路独立召回", outD.includes("whzlib") && outD.includes("{语义}"));

// 8. 存量回填 SQL 回归: 五表 UNION + ORDER BY(rowid 不在 UNION 结果列, 曾报 "1st ORDER BY term does not match")
{
  const db = B.getDb();
  db.prepare("INSERT INTO facts(id, scope, status, title, body, data, counters, created_at, version) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("f:backfill-probe", "global", "active", "回填探针", "裸 SQL 存量行", "{}", "{}", new Date().toISOString(), 1);
  let rows: unknown[] = [];
  let sqlErr = "";
  try {
    rows = db.prepare(`SELECT id, 'task' AS kind, scope, title, body, data FROM tasks
     UNION ALL SELECT id, 'fact', scope, title, body, data FROM facts
     UNION ALL SELECT id, 'diary', scope, title, body, data FROM diaries
     UNION ALL SELECT id, 'lesson', scope, title, body, data FROM lessons
     UNION ALL SELECT id, 'project', scope, title, body, data FROM projects ORDER BY id`).all();
  } catch (e) { sqlErr = e instanceof Error ? e.message : String(e); }
  const probe = (rows as Array<{ id: string }>).find((r) => r.id === "f:backfill-probe");
  t("vec: 回填 UNION SQL 不抛且含存量行(ORDER BY 列回归)", !sqlErr && !!probe, sqlErr);
}

console.log(`\n=== vec: ${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
