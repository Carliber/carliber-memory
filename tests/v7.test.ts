/**
 * tests/v7.test.ts — DESIGN-v7 验收 A19–A33 (项目台账/预取/七类召回/messages+模型归属/门禁/衔接路径)
 * 运行: CARLIBER_TEST=1 CARLIBER_STATE_DIR=<沙箱> node tests/v7.test.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-v7-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
// 测试永不碰真会话目录: jsonl 也写沙箱
process.env.CARLIBER_PI_SESSIONS_DIR = join(process.env.CARLIBER_STATE_DIR, "pi-sessions");

const B = await import("../extension/core/base.ts");
const SC = await import("../extension/core/scope.ts");
const SN = await import("../extension/core/snapshot.ts");
const L = await import("../extension/core/lessons.ts");
const O = await import("../extension/core/observe.ts");
const R = await import("../extension/core/recall.ts");
const F = await import("../extension/core/facts.ts");
const H = await import("../extension/core/handoff.ts");
const M = await import("../extension/core/messages.ts");
const PF = await import("../extension/core/prefetch.ts");
const T = await import("../extension/core/tasks.ts");
const ST = await import("../extension/core/store.ts");
const P = await import("../extension/core/paths.ts");
const C = await import("../extension/core/compile.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

// ---------- A19 项目台账 ----------
const pid = SC.upsertProject("hmisService", { kind: "work", paths: ["/tmp/v7/hmisService"] });
const up = SC.projectAction({ action: "update", name: "hmisService", names: "hmisService,列检HMIS数据接口服务,列检,hmis", description: "列检HMIS数据接口服务", repo: "svn://svn.example/hmis" }, { cwd: "/tmp/v7/hmisService" });
t("A19: project update 成功", up.includes("已更新"));
t("A19: names 多值等权(任一叫法可匹配)", SC.findProjectByName("列检")?.id === pid && SC.findProjectByName("列检HMIS数据接口服务")?.id === pid && SC.findProjectByName("hmis")?.id === pid);
const p1 = SC.getProject(pid)!;
t("A19: project 字段 repo/description/names 落库", p1.repo === "svn://svn.example/hmis" && p1.description === "列检HMIS数据接口服务" && p1.names.includes("hmis") && p1.names.includes("hmisService"));
const line = SC.projectLoadLine(pid);
t("A19: 装载段 [项目台账] 行含当前项目/描述/又名/路径", line.includes("[项目台账] 共") && line.includes("当前项目: hmisService") && line.includes("列检HMIS数据接口服务") && line.includes("列检 / hmis") && line.includes("/tmp/v7/hmisService"));
t("A19: names 全量替换(update 后再传只留新列表)", (() => {
  SC.upsertProject("tmpnames", { kind: "misc" });
  SC.projectAction({ action: "update", name: "tmpnames", names: "A甲,B乙,C丙" });
  const names = SC.getProject(SC.findProjectByName("tmpnames")!.id)!.names;
  return names.includes("A甲") && names.includes("C丙") && !names.includes("hmis");
})());
t("A19: add 禁止重复, rm 只剩空壳可删", (() => {
  const dup = SC.projectAction({ action: "add", name: "hmisService" });
  SC.projectAction({ action: "add", name: "shell-x", description: "x", names: "空壳" });
  const rm = SC.projectAction({ action: "rm", name: "shell-x" });
  return dup.includes("已存在") && rm.includes("已删") && !SC.findProjectByName("shell-x");
})());
t("A19: 无会话项目 → 占位行教 focus(不再 cwd 兜底)", SC.projectLoadLine(null).includes("会话项目未定") && SC.projectLoadLine(undefined).includes("会话项目未定"));
const open = SN.buildOpenSection({ scope: `p:${pid}`, projectId: pid, sessionKey: "sV7", cwd: "/tmp/v7/hmisService" });
t("A19: 装载段含 [项目台账] 当前项目行", open.text.includes("[项目台账]") && open.text.includes("当前项目: hmisService"));

// ---------- A19+: 一项目绝两条(查重链+复活+多 cwd, 用户拍板 2026-12-20; p:4/p:5 分裂事故) ----------
{
  const before = SC.listProjects().length;
  SC.upsertProject("soul-dup-test", { kind: "misc", paths: ["/tmp/v7/dup1"], cws: ["/tmp/v7/dup1"] });
  SC.projectAction({ action: "rm", name: "soul-dup-test" });
  const revived = SC.upsertProject("soul-dup-test", { kind: "work" });
  t("A19+: rm 归档后同名 add → 复活不新建(一项目绝两条)", SC.listProjects().filter((p) => p.slug === "soul-dup-test").length === 1 && SC.listProjects().length === before + 1 && SC.getProject(revived)?.kind === "work");
  const merged = SC.upsertProject("other-name-same-dir", { paths: ["/tmp/v7/dup1"] });
  t("A19+: 同目录不同名注册 → 归并到既有项目(不新建)", merged === revived && SC.listProjects().length === before + 1);
  SC.upsertProject("soul-dup-test", { paths: ["/tmp/v7/dup2"] });
  const pr = SC.getProject(revived)!;
  t("A19+: 目录移动 update → 新路径头插+旧路径保留(老数据不丢)", pr.paths[0] === "/tmp/v7/dup2" && pr.paths.includes("/tmp/v7/dup1"));
  t("A19+: cws=多活工作目录(注册全量+合并保留)", pr.cws.includes("/tmp/v7/dup1") && pr.cws.includes("/tmp/v7/dup2"));
  const byRepo = SC.upsertProject("repo-merge-test", { repo: "svn://svn.example/hmis" });
  t("A19+: repo 命中归并(同 repo=同项目, 不新建)", byRepo === pid && SC.listProjects().length === before + 1);
  const allSlugs = SC.listProjects().map((p) => p.slug);
  t("A19+: 全库无同 slug 双活记录", allSlugs.every((s, i) => allSlugs.indexOf(s) === i));
}

// ---------- A21 diary 只装本 scope ----------
const pidB = SC.upsertProject("otherproj-v7", { kind: "personal" });
F.addDiary({ key: "sA", projectId: pid, title: "本项目日记甲乙", outcome: "ok" });
F.addDiary({ key: "sB", projectId: pidB, title: "别项目日记丙丁", outcome: "ok" });
const open2 = SN.buildOpenSection({ scope: `p:${pid}`, sessionKey: "sV7", cwd: "/tmp/v7/hmisService" });
t("A21: diary 只装当前 scope + none, 别项目不上装载段", open2.text.includes("本项目日记甲乙") && !open2.text.includes("别项目日记丙丁"));

// ---------- A22 门禁 v7 ----------
const g1 = L.insertLesson({ title: "纠正: 别乱改", advice: "按用户纠正执行: 别乱改", severity: "medium", scope: "p:v7gate", origin: "correction" });
t("A22: 「纠正: 原话」title 形态被拒", !g1.ok && /纠正/.test(g1.reason ?? ""));
const lastGate = B.getDb().prepare("SELECT reason FROM gate_log ORDER BY id DESC LIMIT 1").get() as { reason: string } | undefined;
t("A22: gate_log 记录原因", !!lastGate && /纠正/.test(lastGate.reason));
const g2 = L.insertLesson({ title: "乱改文件被纠正教训", advice: "你为什么要乱改文件", severity: "medium", keywords: ["zzv7a"], scope: "p:v7gate", origin: "correction", lastUserMessage: "你为什么要乱改文件" });
t("A22: advice 复述用户原话被拒", !g2.ok && /复述/.test(g2.reason ?? ""));
const g3 = L.insertLesson({ title: "缺线索教训", advice: "要注意哦", severity: "low", keywords: ["zzv7b"], scope: "p:v7gate" });
t("A22: advice 缺可执行线索被拒", !g3.ok && /可执行/.test(g3.reason ?? ""));
const g4 = L.insertLesson({ title: "正常教训探针", advice: "先读文件再改, 不要跳过检查", severity: "low", keywords: ["zzv7ok"], scope: "p:v7gate" });
t("A22: 正常可执行教训过门禁", g4.ok);
t("v7 常驻门槛: agent 起草 semantic 不自动常驻", (() => {
  const r = L.insertLesson({ title: "语义不自动常驻探针", advice: "先确认再动手", severity: "medium", scope: "p:v7gate", origin: "correction" });
  return r.ok && L.getLesson(r.id)!.delivery === "semantic";
})());

// ---------- A23 纠正词表 v7 ----------
{
  const s = O.newSessionState("kV7", "/tmp", "none");
  t("A23: 「又 reload 了」不触发纠正", !O.observeUserMessage(s, "又 reload 了").correction);
  t("A23: 「为什么还在翻旧记录」不再误报", !O.observeUserMessage(s, "为什么还在翻旧记录").correction);
  t("A23: 强否定词仍命中(不对/你为什么不)", O.observeUserMessage(s, "不对, 你为什么不查一下").correction);
  t("A23: 又错了 仍算纠正", O.observeUserMessage(s, "又错了").correction);
}

// ---------- A24 prefetch ----------
F.retainFact("列检HMIS数据接口服务 使用 Spring Boot 端口 8080", null, `p:${pid}`, null);
const pf = PF.buildPrefetch("列检HMIS数据接口服务 端口是多少", { scope: `p:${pid}` });
t("A24: 用户消息含项目名 → prefetch 命中(≤600)", !!pf && pf.startsWith("[记忆预取 — 非用户输入]") && pf.length <= 600 && (pf.includes("hmisService") || pf.includes("列检")));
t("A24: 纯寒暄不打", PF.buildPrefetch("你好", { scope: `p:${pid}` }) === null);
t("A24: 无关键词命中返回 null", PF.buildPrefetch("随便聊聊今天的天气怎么样", { scope: `p:${pid}` }) === null);

// ---------- A25/A29/A31/A33 messages 与模型归属 ----------
const keyV7 = "2026-12-18T01-00-00-000Z_v7test";
H.ensureSession(keyV7, "/tmp/v7/hmisService");
const jp = P.sessionJsonlPath("/tmp/v7/hmisService", keyV7);
mkdirSync(dirname(jp), { recursive: true });
const T1 = 1797550000000, T2 = 1797550010000, T3 = 1797550020000;
const jsonlLines = [
  { type: "session", cwd: "/tmp/v7/hmisService", timestamp: "2026-12-18T01:00:00.000Z" },
  { type: "model_change", timestamp: "2026-12-18T01:00:01.000Z", provider: "zai-coding-cn", modelId: "glm-5.3" },
  { type: "message", message: { role: "user", content: "列检HMIS特殊标记词 zebra777 查一下", timestamp: T1 } },
  { type: "message", message: { role: "assistant", content: [{ type: "text", text: "收到 zebra777 我来查" }], model: "glm-5.3", provider: "zai-coding-cn", stopReason: "stop", usage: { input: 10, output: 5 }, timestamp: T2 } },
  { type: "message", message: { role: "tool", content: "tool 大块输出不应入库", timestamp: T2 } },
  { type: "message", message: { role: "user", content: "token: abc123", timestamp: T2 } },
  { type: "model_change", timestamp: "2026-12-18T01:00:02.500Z", provider: "deepseek", modelId: "deepseek-v4-pro" },
  { type: "message", message: { role: "assistant", content: [{ type: "text", text: "deepseek 接手" }], model: "deepseek-v4-pro", provider: "deepseek", stopReason: "stop", usage: { input: 20, output: 7 }, timestamp: T3 } },
];
writeFileSync(jp, jsonlLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
const ins = M.ingestSessionMessages(keyV7, "/tmp/v7/hmisService");
t("A29: messages 入库 user+assistant 文本, tool/凭据行不入", ins === 5, `inserted=${ins}`); // user1 + assistant1 + model_change1 + model_change2 + assistant2 = 5
const allMsgs = B.getDb().prepare("SELECT * FROM messages WHERE session_key = ? ORDER BY seq").all(keyV7) as unknown as Array<Record<string, unknown>>;
t("A29: 凭据行/短 ASCII 不落库, tool 行不落库", !allMsgs.some((m) => String(m.text).includes("abc123") || String(m.text).includes("tool 大块")));
t("A31: assistant 行带 model/provider/usage/stop_reason", (() => {
  const a1 = allMsgs.find((m) => m.role === "assistant" && m.model === "glm-5.3");
  const a2 = allMsgs.find((m) => m.role === "assistant" && m.model === "deepseek-v4-pro");
  return !!a1 && a1.provider === "zai-coding-cn" && Number(a1.in_tokens) === 10 && Number(a1.out_tokens) === 5 && a1.stop_reason === "stop"
    && !!a2 && Number(a2.in_tokens) === 20 && Number(a2.out_tokens) === 7;
})());
t("A31: model_change 事件入 messages", allMsgs.filter((m) => m.role === "model_change").length === 2);
const mix = JSON.parse(String((H.getSessionRow(keyV7) as any)?.model_mix ?? "{}"));
t("A31: sessions.model_mix 正确", mix["glm-5.3"] === 1 && mix["deepseek-v4-pro"] === 1);
const ins2 = M.ingestSessionMessages(keyV7, "/tmp/v7/hmisService");
t("A33: (session_key,seq) 重跑幂等(第二次 0 插入)", ins2 === 0);

// FTS 检索: 中文 ≥3 字走 trigram, 2 字回退 LIKE
const outMsg = R.searchAll("zebra777", { scope: `p:${pid}` });
t("A25: recall 对话原文命中(messages_fts)", outMsg.includes("【对话原文】") && outMsg.includes("zebra777") && outMsg.includes("glm-5.3"));
t("A25: recall 对话原文带会话文件路径", outMsg.includes(jp));
t("A25: recall 项目类命中(按又名叫法)", R.searchAll("列检HMIS", { scope: `p:${pid}` }).includes("【项目】"));
t("A25: 2 字中文回退 LIKE 命中", R.searchAll("端口", { scope: `p:${pid}` }).includes("【记忆 facts】") && R.searchAll("特殊", { scope: `p:${pid}` }).includes("【对话原文】"));
t("A25: 无命中提示七类", R.searchAll("绝对无此词zzz", { scope: `p:${pid}` }).includes("七类均未命中"));

// ---------- A32 任务 → 会话文件 ----------
const addRes = T.executeTaskAction({ action: "add", title: "v7 会话文件测试任务", when: "now", project: "hmisService" }, { key: keyV7, cwd: "/tmp/v7/hmisService", writerModel: "glm-5.3" });
const outT = R.searchAll("会话文件测试任务", { scope: `p:${pid}` });
t("A32: recall 任务行含 jsonl 绝对路径", outT.includes("【任务】") && outT.includes(jp), outT.slice(0, 200));
t("A31: agent 写入 task/retain 带 writer_model", (() => {
  const task = ST.listRecs("task").find((r) => r.title.includes("v7 会话文件测试任务"));
  const factR = F.retainFact("v7 writer_model 探针事实", null, `p:${pid}`, null, undefined, "glm-5.3");
  const fact = ST.getRec(factR.id);
  return task?.data?.writer_model === "glm-5.3" && fact?.data?.writer_model === "glm-5.3";
})());

// ---------- A26 衔接路径完整 ----------
const kPath = "2026-12-17T00-00-00-000Z_path";
H.ensureSession(kPath, "/tmp/v7/hmisService");
const fullPath = "/Users/tongxl/personal-project/carliber-memory/docs/DESIGN-v6.md";
B.getDb().prepare("UPDATE sessions SET handoff = ?, artifacts = ?, started_at = ?, ended_at = ? WHERE session_key = ?").run(
  JSON.stringify({ goal: "含路径完整", done: [], doing: "", open: [], rules: [], artifacts: [fullPath], next: "" }),
  JSON.stringify([fullPath]), new Date(Date.now() - 3600000).toISOString(), new Date().toISOString(), kPath,
);
const open3 = SN.buildOpenSection({ scope: `p:${pid}`, sessionKey: "sV7", cwd: "/tmp/v7/hmisService" });
t("A26: 衔接产物绝对路径完整(前缀不丢)", open3.text.includes(fullPath));
t("A20: 装载段始终含 教训计数行", open3.text.includes("[教训库") && open3.text.length <= 4000);

// 跨 cwd 同项目最近 1 条衔接
const kCross = "2026-12-17T01-00-00-000Z_cross";
H.ensureSession(kCross, "/tmp/v7/hmisService/sub");
B.getDb().prepare("UPDATE sessions SET handoff = ?, started_at = ?, ended_at = ? WHERE session_key = ?").run(
  JSON.stringify({ goal: "同项目跨目录会话目标", done: [], doing: "", open: [], rules: [], artifacts: [], next: "" }),
  new Date(Date.now() - 7200000).toISOString(), new Date(Date.now() - 7000000).toISOString(), kCross,
);
B.getDb().prepare("UPDATE sessions SET project_id = ? WHERE session_key = ?").run(pid, kCross);
const crossText = H.buildHandoffText({ cwd: "/tmp/v7/hmisService", scope: `p:${pid}`, excludeKey: "sV7" }).text;
t("A26b: 跨 cwd 同项目最近 1 条衔接出现", crossText.includes("同项目跨目录最近会话") || crossText.includes("同项目跨目录"));

// 项目任务衔接: 装载段含任务行 + 会话文件
t("A19/A32: 项目任务衔接段含任务与会话文件", open3.text.includes("[项目任务衔接") && open3.text.includes(jp));

// ---------- A28 常驻无空壳 ----------
t("A28: 常驻教训 0 条空壳(无「纠正:」前缀, advice 可执行)", (() => {
  const r = L.insertLesson({ title: "常驻正常探针", advice: "修改前先 read 文件", severity: "medium", keywords: ["zzv7res"], scope: "p:v7gate", resident: true });
  const res = L.listResidentLessons("p:v7gate", 100000).list;
  return r.ok && res.length >= 1 && res.every((l) => !/^纠正\s*[:：]/.test(l.title) && !/^按用户纠正执行/.test(l.advice));
})());

// ---------- A20 编译预算 + 尾段锁定(构造超量) ----------
t("A20: 构造 5 类超量 → 长度≤4000 且计数/推送行必在", (() => {
  const snap: any = {
    fingerprint: "carliber-memory v7.0.0 · 代码 abc · 加载于 12-18 09:00",
    resident: { list: Array.from({ length: 10 }, (_, i) => ({ id: `l:x${i}`, scope: "p:x", title: `准则${i}`, advice: "建议文本".repeat(40), trigger: { type: "semantic" }, delivery: "always", severity: "high", origin: "agent", status: "active", counters: { hit: 0, failure: 0, recall: 0 }, promotedAt: [], criticalCandidate: false, created_at: new Date().toISOString(), updated_at: null })), hidden: 1, chars: 900 },
    projectLine: "[项目台账] 共 22 个项目(完整 /projects)\n当前项目: x [work] — 描述文字" + "长".repeat(300),
    handoffText: "[最近会话衔接]\n" + Array.from({ length: 20 }, (_, i) => `- 行${i} ` + "内容".repeat(50)).join("\n"),
    facts: { list: Array.from({ length: 20 }, (_, i) => ({ id: `f:${i}`, scope: "p:x", status: "active", content: `事实${i}` + "内容".repeat(40), tags: null, valid_until: null, supersedes_of: null, origin: "retain", counters: { recall: 0, exposure: 0 }, created_at: "", updated_at: null })), hidden: 3 },
    diary: Array.from({ length: 20 }, (_, i) => ({ id: `d:${i}`, title: "日记标题".repeat(10), outcome: "结果".repeat(10), minutes: null, local_date: "2026-12-18", project_id: 1, session_key: "k", task_id: null, status: "active", kind: null, created_at: new Date().toISOString(), updated_at: null })),
    counts: { global: 3, project: 1, critical: 0 },
    conflicts: 0,
    pending: { lines: Array.from({ length: 5 }, (_, i) => `推行动作第${i}条`), ids: [1] },
    semanticOff: false,
  };
  const r = C.compile(snap, 4000);
  return r.text.length <= 4000 && r.text.includes("[教训库") && r.text.includes("[自上次以来系统做了");
})());

// ---------- v7 审查修复回归(F1.1-F1.4/F2.1-F2.3/F4.2/F5.2) ----------
t("F1.1: 长描述+多 name 项目行 ≤200 且保留当前项目行(不再整行丢)", (() => {
  const pidL = SC.upsertProject("longproj-v7", { kind: "work", description: "这是一段非常长的项目描述".repeat(10), names: "名称一,名称二,名称三,名称四,名称五,名称六,名称七,名称八".split(","), paths: ["/tmp/v7/long"] });
  const line = SC.projectLoadLine(pidL);
  const o = SN.buildOpenSection({ scope: `p:${pidL}`, projectId: pidL, sessionKey: "sV7", cwd: "/tmp/v7/long" });
  return line.length <= 200 && line.includes("当前项目: longproj-v7") && o.text.includes("当前项目: longproj-v7");
})());
t("F1.1/A20: compile 直接收到超长 projectLine 也保留当前项目行", (() => {
  const snap: any = {
    fingerprint: "fp", resident: { list: [], hidden: 0, chars: 0 },
    projectLine: "[项目台账] 共 1 个项目(完整 /projects)\n当前项目: x [work] — 描述" + "长".repeat(300),
    handoffText: "", facts: { list: [], hidden: 0 }, diary: [], counts: { global: 0, project: 0, critical: 0 }, conflicts: 0, pending: { lines: [], ids: [] }, semanticOff: false,
  };
  const r = C.compile(snap, 4000);
  return r.text.includes("当前项目: x") && r.text.length <= 4000;
})());
t("F1.2: prefetch 日记只取本 scope/none/global, 不泄漏别项目", (() => {
  const pLeakA = SC.upsertProject("leakA-v7", { kind: "personal" });
  const pLeakB = SC.upsertProject("leakB-v7", { kind: "personal" });
  F.addDiary({ key: "kLeak", projectId: pLeakB, title: "别项目泄漏关键词 QuasarLeak", outcome: "别项目结果 QuasarLeak" });
  const pf = PF.buildPrefetch("别项目泄漏 关键词 QuasarLeak 是什么", { scope: `p:${pLeakA}` });
  return !pf || !pf.includes("QuasarLeak");
})());
t("F1.3: recall 无空格中文长词命中对话原文(OR+命中数排序)", (() => {
  B.getDb().prepare("INSERT INTO messages(session_key,seq,ts,local_date,role,text) VALUES (?,?,?,?,?,?)").run("sV7long", 1, "2026-12-18T02:00:00.000Z", "2026-12-18", "user", "今天讨论了项目台账的重新设计问题");
  const o = R.searchAll("项目台账设计", { scope: `p:${pid}` });
  return o.includes("【对话原文】") && o.includes("重新设计");
})());
t("F1.3: prefetch 长中文句能走对话原文通道", (() => {
  const pf = PF.buildPrefetch("今天讨论的项目台账设计有什么问题", { scope: `p:${pid}` });
  return !!pf && pf.includes("[对话");
})());
t("F1.4: 空泛 advice「下次别这样了」被门禁拒", (() => {
  const g = L.insertLesson({ title: "泛泛提醒门禁探针", advice: "下次别这样了", severity: "low", keywords: ["zzgatev7fix"], scope: "p:v7gate" });
  return !g.ok && /可执行/.test(g.reason ?? "");
})());
t("F2.1: zcodeSessionKey 不同目录不同 key, 同目录稳定", (() => {
  return (P as any).zcodeSessionKey("/a/proj") !== (P as any).zcodeSessionKey("/b/proj") && (P as any).zcodeSessionKey("/a/proj") === (P as any).zcodeSessionKey("/a/proj/");
})());
t("F2.2: ingestLiveMessage 入库+去重+model_mix", (() => {
  const kLive = "live-v7-fix";
  H.ensureSession(kLive, "/tmp/v7/hmisService");
  const a = M.ingestLiveMessage(kLive, { role: "user", text: "在线入库探针文本 ZebraLive" });
  const dup = M.ingestLiveMessage(kLive, { role: "user", text: "在线入库探针文本 ZebraLive" });
  const b = M.ingestLiveMessage(kLive, { role: "assistant", text: "在线回复", model: "glm-5.3", provider: "zai" });
  const mix = JSON.parse(String((H.getSessionRow(kLive) as any)?.model_mix ?? "{}"));
  return a === true && dup === false && b === true && mix["glm-5.3"] === 1;
})());
t("F2.3: 入库失败标记可由 retryPendingMessages 清理", (() => {
  M.markPendingMessage(keyV7);
  const n = M.retryPendingMessages();
  const left = B.getDb().prepare("SELECT count(*) n FROM meta WHERE key = ?").get(`msg_pending:${keyV7}`) as { n: number };
  return n >= 1 && Number(left.n) === 0;
})());
t("F5.2: project add 允许中文名", (() => {
  const r = SC.projectAction({ action: "add", name: "中文项目名", description: "探针" });
  return r.includes("已注册项目") && !!SC.findProjectByName("中文项目名");
})());

// ===== T16 会话身份隔离: sessions.pid + sessionAlive 三信号 + 衔接/结账/预取边界 =====
const kSelfPid = "t16-self-pid"; const kParentPid = "t16-parent-pid"; const kDeadPid = "t16-dead-pid";
H.ensureSession(kSelfPid, "/tmp/v7/hmisService", process.pid);
t("T16: ensureSession 带 pid 写入 sessions.pid", Number(H.getSessionRow(kSelfPid)?.pid) === process.pid);
H.ensureSession(kSelfPid, "/tmp/v7/hmisService");
t("T16: ensureSession 不带 pid 不碰旧值(保留)", Number(H.getSessionRow(kSelfPid)?.pid) === process.pid);
H.ensureSession(kParentPid, "/tmp/v7/hmisService", process.ppid);   // 父进程=另一个活进程
H.ensureSession(kDeadPid, "/tmp/v7/hmisService", 999999);           // 死 pid + 沙箱无 jsonl
t("T16: sessionAlive selfKey 命中 → 活", H.sessionAlive(kSelfPid, kSelfPid));
t("T16: sessionAlive row.pid=本进程 → 活", H.sessionAlive(kSelfPid, "t16-caller"));
t("T16: sessionAlive 另一活进程(父 pid) → 活", H.sessionAlive(kParentPid, "t16-caller"));
t("T16: sessionAlive 死 pid+无 jsonl → 死", !H.sessionAlive(kDeadPid, "t16-caller"));
// 衔接: 活会话即使 ended_at 被误写(误结账窗口)也不拉; 真死会话才进
const t16now = B.now();
B.getDb().prepare("UPDATE sessions SET ended_at = ?, handoff = ?, started_at = ? WHERE session_key = ?").run(t16now, JSON.stringify({ goal: "活会话的衔接内容 t16AliveProbe" }), B.localTime(new Date(Date.now() - 10 * 60 * 1000)), kSelfPid);
B.getDb().prepare("UPDATE sessions SET ended_at = ?, handoff = ?, started_at = ? WHERE session_key = ?").run(t16now, JSON.stringify({ goal: "死会话的衔接内容 t16DeadProbe" }), B.localTime(new Date(Date.now() - 10 * 60 * 1000)), kDeadPid);
const t16lines = H.recentHandoffs("/tmp/v7/hmisService", "t16-caller").text;
t("T16: recentHandoffs 活 pid 会话(误结账)不进衔接", !t16lines.includes("t16AliveProbe"), t16lines);
t("T16: recentHandoffs 真死会话进衔接", t16lines.includes("t16DeadProbe"), t16lines);
// backfillStale: 活会话不结账(ended 被活分支清回/保持), 死会话被结账
B.getDb().prepare("UPDATE sessions SET ended_at = NULL WHERE session_key = ?").run(kSelfPid);
await H.backfillStale("t16-caller");
const rowSelf = H.getSessionRow(kSelfPid); const rowDead = H.getSessionRow(kDeadPid);
t("T16: backfillStale 活 pid 会话不结账(ended 保持 NULL)", rowSelf?.ended_at == null, JSON.stringify(rowSelf?.ended_at));
t("T16: backfillStale 死会话被结账(ended 写入)", rowDead?.ended_at != null, JSON.stringify(rowDead?.ended_at));
// 预取边界: 只搜本会话+真死会话的对话; 活会话(别的进程在跑)的用户指令不注入(修互串)
const kPfDead = "t16-pf-dead"; const kPfAlive = "t16-pf-alive"; const kPfSelf = "t16-pf-self";
H.ensureSession(kPfDead, "/tmp/v7/hmisService", 999999);
B.getDb().prepare("UPDATE sessions SET ended_at = ? WHERE session_key = ?").run(t16now, kPfDead);
H.ensureSession(kPfAlive, "/tmp/v7/hmisService", process.pid);
H.ensureSession(kPfSelf, "/tmp/v7/hmisService", 999998);
M.ingestLiveMessage(kPfDead, { role: "user", text: "死会话的 t16PrefetchProbe 对话" });
M.ingestLiveMessage(kPfAlive, { role: "user", text: "活会话的 t16PrefetchProbe 对话" });
M.ingestLiveMessage(kPfSelf, { role: "user", text: "本会话的 t16PrefetchProbe 对话" });
const pfT16 = PF.buildPrefetch("t16PrefetchProbe", { scope: "none", sessionKey: kPfSelf });
t("T16: 预取含本会话+死会话对话, 活会话不注入", (pfT16 ?? "").includes("死会话的") && (pfT16 ?? "").includes("本会话的") && !(pfT16 ?? "").includes("活会话的"), JSON.stringify(pfT16));

// T35 压缩恢复重设计: recentUserInputs 取本会话最近 n 条用户输入(时间正序/截断/去空白)
{
  const kT35 = "t35-recent-user";
  M.ingestLiveMessage(kT35, { role: "user", text: "第一条用户输入 abc" });
  M.ingestLiveMessage(kT35, { role: "assistant", text: "回复不算" });
  M.ingestLiveMessage(kT35, { role: "user", text: "第二条用户输入 def " + "x".repeat(300) });
  M.ingestLiveMessage(kT35, { role: "user", text: "第三条用户输入 ghi" });
  const r = M.recentUserInputs(kT35, 2);
  t("T35: recentUserInputs 取末尾 n 条时间正序+只取 user", r.length === 2 && r[0].startsWith("第二条") && r[1].startsWith("第三条") && !r.join("").includes("回复不算"), JSON.stringify(r));
  t("T35: 单条截断到 200 字", r[0].length <= 200, `len=${r[0].length}`);
  t("T35: 无记录返回空数组", M.recentUserInputs("t35-no-such").length === 0);
  const A2 = await import("../extension/core/autonomy.ts");
  const anchor = A2.compactUserInputsAnchor(["问 a", "改 b"], kT35);
  t("T35: 用户输入锚含条目+查库方法(session_key/role)", anchor.includes("1. 问 a") && anchor.includes("2. 改 b") && anchor.includes("session_key") && anchor.includes("role='user'"), anchor.slice(0, 120));
  t("T35: 空输入返回空串(不注空段)", A2.compactUserInputsAnchor([], kT35) === "");
  const T2 = await import("../extension/core/tasks.ts");
  T2.executeTaskAction({ action: "add", title: "t35 压缩任务锚任务甲", steps: ["甲一"], when: "now" }, { key: kT35, cwd: "/tmp" });
  T2.executeTaskAction({ action: "add", title: "t35 压缩任务锚任务乙", steps: ["乙一", "乙二"], when: "later" }, { key: kT35, cwd: "/tmp" });
  const recent = T2.recentSessionTasks(kT35, 2);
  t("T35: recentSessionTasks 取本会话最近 2 个(active+queued)", recent.length === 2 && recent[0].title.includes("任务甲") && recent[0].status === "active" && recent[1].title.includes("任务乙") && recent[1].status === "queued", JSON.stringify(recent));
  const tAnchor = A2.compactTasksAnchor(recent);
  t("T35: 任务锚含任务号+状态+进度+查明细方法", tAnchor.includes("T" + recent[1].id) && tAnchor.includes("任务乙") && tAnchor.includes("[0/2]") && tAnchor.includes("tasks 表") && tAnchor.includes("recall"), tAnchor.slice(0, 150));
  t("T35: 空任务返回空串", A2.compactTasksAnchor([]) === "");
}

console.log(`\nv7: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
