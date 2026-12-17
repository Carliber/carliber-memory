// v5 端到端冒烟: advisor 起草门禁三例 + 装载段(沙箱库, CARLIBER_STATE_DIR 重定向)
const a = await import("/Users/tongxl/personal-project/carliber-memory/extension/advisor.ts");
const s = await import("/Users/tongxl/personal-project/carliber-memory/extension/store.ts");
const i = await import("/Users/tongxl/personal-project/carliber-memory/extension/inject.ts");

const r1 = a.applyAdvisorResult({ notes: [], drafts: [{ title: "svn 删除前逐条对账", advice: "先列目标再删", keywords: ["svn delete"] }], counters: [] }, "smoke");
console.log("起草(正常):", JSON.stringify(r1));
const r2 = a.applyAdvisorResult({ notes: [], drafts: [{ title: "泛词条目", advice: "x", keywords: ["write"] }], counters: [] }, "smoke");
console.log("起草(泛词拒):", JSON.stringify(r2));
const r3 = a.applyAdvisorResult({ notes: [], drafts: [{ title: "svn 删除前逐条对账", advice: "另一建议", keywords: ["svn delete"] }], counters: [] }, "smoke");
console.log("起草(重复拒):", JSON.stringify(r3));
const r4 = a.applyAdvisorResult({ notes: [], drafts: [{ title: "rm -rf 前列出删除目标核对授权范围", advice: "先 ls 再删", keywords: ["rm -rf"], severity: "high" }], counters: [] }, "smoke");
const l4 = r4.draftIds[0] ? s.getLesson(r4.draftIds[0]) : null;
console.log("起草(不可逆 high→pending+候选):", JSON.stringify(r4), "| critical_candidate:", l4?.criticalCandidate);

const open = i.buildOpenSection("smoke", i.newSessionState(), { facts: () => ({ list: [], hidden: 0 }), diary: () => [], fmtTime: () => "" });
console.log("装载段含索引:", (open ?? "").includes("[教训索引"), "| 含待审:", (open ?? "").includes("[教训待审") === false, "(1 条未达阈值 5)");
console.log("gate_log 行数:", s.getLessonsDb().prepare("SELECT COUNT(*) n FROM gate_log").get().n, "(应为 2)");
console.log("lessons 总数:", s.getLessonsDb().prepare("SELECT COUNT(*) n FROM lessons").get().n, "(应为 2)");
const gates = s.getLessonsDb().prepare("SELECT COUNT(*) n FROM gate_log").get().n;
const total = s.getLessonsDb().prepare("SELECT COUNT(*) n FROM lessons").get().n;
const ok = r1.draftIds.length === 1 && r2.rejected.length === 1 && r3.rejected.length === 1 && r4.draftIds.length === 1 && l4?.criticalCandidate && gates === 2 && total === 2;
console.log(ok ? "ALL PASS" : "FAILED");
s.getLessonsDb().close();
process.exit(ok ? 0 : 1);
