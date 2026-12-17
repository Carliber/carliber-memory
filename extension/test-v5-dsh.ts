// DSH state.js 冒烟: 装载段 + 硬闸 + onTurnEnd 规则段 走共享层(沙箱库; scope 须与 agent.cwd 解析的 slug 一致)
const S = await import("/Users/tongxl/personal-project/carliber-memory/dsh-plugin/state.js");
const DB = await import("/Users/tongxl/personal-project/carliber-memory/extension/db.ts");
const DET = await import("/Users/tongxl/personal-project/carliber-memory/extension/detector.ts");

const sent = [];
const agent = { session: { id: "s1", header: { cwd: "/tmp/smokeproj" } }, inject: (m) => sent.push(m), steer: (m) => sent.push(m) };
const st = S.getSt(agent);
S.bind(agent);
const SCOPE = st.slug;

// 造: 一条 critical(硬闸) + 一条 medium argsRegex(规则段), scope 对齐
const r1 = DB.insertLessonDraft("svn 删除前逐条对账", "先列目标", "high", SCOPE, JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: "svn delete" }), "user");
DB.setLessonStatus(r1.id, "active"); DB.getLessonsDb().prepare("UPDATE lessons SET severity='critical' WHERE id=?").run(r1.id);
DB.insertLessonDraft("sed -i 禁用", "用 edit 工具", "medium", SCOPE, JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: "sed -i" }), "user");

const out = [];
const t = (n, c, x = "") => out.push(`${c ? "PASS" : "FAIL"} ${n}${x ? " — " + x : ""}`);

// ① 装载段
const open = S.buildOpenSection(st);
t("装载段含索引结构", open.includes("<carliber-memory") && open.includes("[教训索引"), `len=${open.length}`);

// ② 硬闸
const block = S.hardGate(st, "bash", { command: "svn delete src/foo" });
t("硬闸 critical 命中→block", !!block && block.includes("教训硬闸") && block.includes(r1.id));
t("硬闸 非命中→null", S.hardGate(st, "bash", { command: "ls" }) === null);

// ③ 规则段
DET.noteToolStart("bash", { command: "sed -i s/a/b/ file" });
S.pushAction(st, "bash", { command: "sed -i s/a/b/ file" });
const before = sent.length;
S.onTurnEnd(st);
t("规则段 detector 命中 sed-i → 注入一段", sent.length === before + 1 && JSON.stringify(sent[before]).includes("sed -i"), `sent=${sent.length - before}`);
t("注入消息 source.kind=carliber-memory", sent[before]?.source?.kind === "carliber-memory");
t("配额记账 inj.injectedCount", (st.inj.injectedCount[r2Id()] ?? 0) === 1);
function r2Id() { return DB.listActiveLessons(SCOPE).find((l) => l.title.includes("sed"))?.id ?? ""; }

for (const l of out) console.log(l);
const failed = out.some((l) => l.startsWith("FAIL"));
console.log(failed ? "FAILED" : "ALL PASS");
DB.getLessonsDb().close();
process.exit(failed ? 1 : 0);
