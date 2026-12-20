/**
 * tests/vec-off.test.ts — v7.3 断源验证: 语义通道禁用(模型缺失)时行为完整降级
 * 1) 写路径不炸不堆积  2) flush 清队列(embeddings 0 行)  3) recall 退纯关键词(改述不命中、无 {语义} 标记)
 * 运行: CARLIBER_TEST=1 CARLIBER_STATE_DIR=<沙箱> CARLIBER_NO_EMBED=1 node tests/vec-off.test.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-vecoff-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
process.env.CARLIBER_PI_SESSIONS_DIR = join(process.env.CARLIBER_STATE_DIR, "pi-sessions");
process.env.CARLIBER_NO_EMBED ??= "1"; // 独立跑也保持断源

const B = await import("../extension/core/base.ts");
const E = await import("../extension/core/embedding.ts");
const V = await import("../extension/core/vec.ts");
const R = await import("../extension/core/recall.ts");
const F = await import("../extension/core/facts.ts");
const ST = await import("../extension/core/store.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

// 1. 通道禁用
t("vec-off: embedding 通道显式禁用", !(await E.embeddingAvailable()));

// 2. 写路径不炸: retainFact/insertRec/updateRec 全走 queueEmbed
const r1 = F.retainFact("断源测试的记忆条目内容", null, "p:9", null);
const r2 = ST.insertRec({ id: "x-off-1", kind: "task", scope: "p:9", title: "断源任务", body: "目标" });
t("vec-off: 断源下 retainFact 正常", r1.status === "created");
t("vec-off: 断源下 insertRec 正常", r2.id === "x-off-1");

// 3. flush 清队列(等 400ms 定时器 + flush 执行)
await new Promise((r) => setTimeout(r, 900));
const c = Number((B.getDb().prepare("SELECT COUNT(*) c FROM embeddings").get() as { c: number }).c);
t("vec-off: 队列被清空(向量 0 行, 不堆积)", c === 0 && V.pendingEmbedCount() === 0, `rows=${c} pending=${V.pendingEmbedCount()}`);

// 4. recall 退纯关键词: 改述查询无语义命中、无 {语义} 标记、无异常
let out = "";
try { out = await R.searchAllAsync("断源", { scope: "p:9" }); } catch (e) { out = `EXCEPTION:${e}`; }
t("vec-off: searchAllAsync 断源不抛错且有关键词命中", !out.startsWith("EXCEPTION") && out.includes("断源测试的记忆条目"));
const out2 = await R.searchAllAsync("完全不同的改述说法内容", { scope: "p:9" });
t("vec-off: 断源下改述不命中(无 {语义} 降级证据)", !out2.includes("{语义}") && !out2.includes("断源测试"));

// 5. KNN 空向量库查询不炸
const qv = await E.embedTexts(["任意查询"]);
t("vec-off: embedTexts 返回 null(通道禁用)", qv === null);

console.log(`\n=== vec-off: ${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
