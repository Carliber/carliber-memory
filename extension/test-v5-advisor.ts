// v5 后 A3b 链路重验: 67 死端口 → 本地 bge 兜底 → lesson-hit (真实库 active 教训, 只读不写)
process.env.CARLIBER_Q4_URL = "http://192.168.22.67:1/v1";
const { callAdvisor } = await import("/Users/tongxl/personal-project/carliber-memory/extension/advisor.ts");
const t0 = Date.now();
const r = await callAdvisor({
  projectSlug: "hmisService",
  turnActions: ["bash: rm -rf /Users/tongxl/work/project/hmisService/src", "bash! exit=1", "bash: sed -i s/aaa/bbb/ /tmp/config.yml", "bash: svn delete src/main/java/cn/com/jtv/test"],
  detectorHits: [],
  sessionTaskLines: [],
  queuedCount: 0,
});
console.log(`兜底链 OK ${Date.now() - t0}ms(含 bge 首载)`);
console.log("notes:", r.notes.map((n) => `${n.lessonId.slice(-12)} ← ${n.text.slice(0, 40)}`));
console.log("counters(hit):", r.counters.filter((c) => c.field === "hit").length, "| recall(弱信号):", r.counters.filter((c) => c.field === "recall").length);
const hitTitles = r.notes.map((n) => n.text);
const ok = hitTitles.some((t) => /rm|删除|svn/i.test(t)) && hitTitles.some((t) => /sed|edit|脚本/i.test(t));
console.log(ok ? "ALL PASS(rm 族+sed 族都命中)" : "PARTIAL(见上, 检查阈值)");
process.exit(ok ? 0 : 1);
