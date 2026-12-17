// 规则段(③)真实拦截验证(沙箱): 造 3 条 argsRegex 教训 → detector 命中 → inject 共享层节流/拼段/记账
const DET = await import("/Users/tongxl/personal-project/carliber-memory/extension/detector.ts");
const INJ = await import("/Users/tongxl/personal-project/carliber-memory/extension/inject.ts");
const TL = await import("/Users/tongxl/personal-project/carliber-memory/extension/task.ts");
const S = await import("/Users/tongxl/personal-project/carliber-memory/extension/store.ts");

TL.openLedger("/tmp/ruleproj", "test-rule"); // projectSlug=ruleproj(沙箱)
const P = (p: string) => JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: p });
for (const [title, pat, sev] of [["sed -i 禁用", "sed -i", "high"], ["svn delete 前对账授权", "svn delete", "medium"], ["rm -rf 前逐条核对", "rm -rf", "high"]]) {
  S.insertLessonDraft(title, "建议", sev, "ruleproj", P(pat), "user");
}

const st = INJ.newSessionState();
const out = [];
const t = (n, c, x = "") => out.push(`${c ? "PASS" : "FAIL"} ${n}${x ? " — " + x : ""}`);

for (const cmd of ["sed -i s/a/b/ f", "svn delete src/x", "rm -rf /tmp/x", "ls -la"]) {
  DET.noteToolStart("bash", { command: cmd });
  const { now } = INJ.drainTurn(st, "ruleproj", DET.turnHits, DET.hitTriggers);
  const seg = INJ.buildSegment(now, st, "即时");
  const titles = now.map((d) => d.l.title);
  if (cmd === "ls -la") t(`规则段无关命令不误触`, seg === null && titles.length === 0);
  else t(`规则段拦截「${cmd}」`, seg !== null && titles.some((x) => x.includes(cmd.split(" ")[0])), `命中: ${titles.join(" | ")}`);
  st.runSegments = 0;
}
// 配额: high 3 次 — 第 4 次 sed -i 应被拒
DET.noteToolStart("bash", { command: "sed -i s/c/d/ g" });
DET.noteToolStart("bash", { command: "sed -i s/e/f/ h" });
const { now: n2 } = INJ.drainTurn(st, "ruleproj", DET.turnHits, DET.hitTriggers);
t("high 配额: 第 2 次仍放行", n2.length === 1);
INJ.buildSegment(n2, st, "即时"); st.runSegments = 0;
DET.noteToolStart("bash", { command: "sed -i s/x/y/ z" });
const { now: n3 } = INJ.drainTurn(st, "ruleproj", DET.turnHits, DET.hitTriggers);
t("high 配额: 第 3 次仍放行", n3.length === 1);
INJ.buildSegment(n3, st, "即时"); st.runSegments = 0;
DET.noteToolStart("bash", { command: "sed -i s/p/q/ w" });
const { now: n4 } = INJ.drainTurn(st, "ruleproj", DET.turnHits, DET.hitTriggers);
t("high 配额: 第 4 次拒(命中计数照记, 不注入)", n4.length === 0 && st.injectedCount[n2[0]?.l.id ?? ""] === 3, `injectedCount=${st.injectedCount[n2[0]?.l.id ?? "none"]}`);

for (const l of out) console.log(l);
const failed = out.some((l) => l.startsWith("FAIL"));
console.log(failed ? "FAILED" : "ALL PASS");
S.getLessonsDb().close();
process.exit(failed ? 1 : 0);
