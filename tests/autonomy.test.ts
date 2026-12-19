/**
 * tests/autonomy.test.ts — 自主模式内核: 「是否继续」问句判定(正/反例) + 开关持久化 round-trip + 上限/前缀常量
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-autonomy-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";

const A = await import("../extension/core/autonomy.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

// ---- autoContinueDecision: ask(问继续) ----
t("ask: 是否继续", A.autoContinueDecision("步骤 3 需要改数据库, 是否继续?", false) === "ask");
t("ask: 继续吗(零工具)", A.autoContinueDecision("前两步完了, 继续吗", true) === "ask");

// ---- autoContinueDecision: idle(零工具光说不练) ----
t("idle: 列完计划不问也不干", A.autoContinueDecision("我的计划: 1.读文件 2.改代码 3.验证", true) === "idle");
t("stop: 同句但有工具(干完活收尾陈述)", A.autoContinueDecision("我的计划: 1.读文件 2.改代码 3.验证", false) === "stop");
t("idle: 中途陈述停下", A.autoContinueDecision("我先说明一下思路: 分三层改。", true) === "idle");

// ---- autoContinueDecision: stop(完成/无活/等拍板) ----
t("stop: 完成汇报", A.autoContinueDecision("全部改完, 测试 12/12 通过。", true) === "stop");
t("stop: 收尾总结(零工具)", A.autoContinueDecision("交付完毕, 以上是全部内容。", true) === "stop");
t("stop: 自述无待办", A.autoContinueDecision("无待办, 我没有需要做的事。", true) === "stop");
t("stop: 等拍板问句(零工具)", A.autoContinueDecision("方案A改库快但有风险, 方案B稳但慢, 你选哪个?", true) === "stop");
t("stop: 拍板问句无问号(末尾吗)", A.autoContinueDecision("两处入口都能改, 要保留哪处吗", true) === "stop");
t("stop: 咨询问句", A.autoContinueDecision("你希望目录叫什么名字?", true) === "stop");
t("stop: 空", A.autoContinueDecision("", true) === "stop");
t("stop: 带工具但非问句陈述", A.autoContinueDecision("已按步骤执行完毕。", false) === "stop");

// ---- 注入 prompt ----
t("注入前缀存在且非空", typeof A.AUTONOMY_TAG === "string" && A.AUTONOMY_TAG.length > 0);
t("ask 注入消息带前缀含继续", A.autonomyPrompt("ask").startsWith(A.AUTONOMY_TAG) && A.autonomyPrompt("ask").includes("继续"));
t("idle 注入消息带动手指令", A.autonomyPrompt("idle").includes("动手"));

// ---- 旧接口: isContinueAsk(被 autoContinueDecision 内部使用) ----
const YES = [
  "步骤 3 需要改数据库, 是否继续?",
  "前两步已完成, 要不要继续第三步?",
  "是否需要继续执行?",
  "继续吗",
  "还接着做吗",
  "要不要接着往下做?",
  "需不需要我继续?",
  "配置改完了, 继续下去吗?",
];
for (const s of YES) t(`isContinueAsk 正例: ${s.slice(0, 18)}`, A.isContinueAsk(s));
const NO = [
  "",
  "已完成全部 5 步, 测试通过。",
  "正在继续执行第 3 步, 共 5 步。",
  "要不要我先把文件读出来?",
  "是否需要我看一下日志?",
  "用户要求继续时我会继续。",
];
for (const s of NO) t(`isContinueAsk 反例: ${s.slice(0, 18) || "(空)"}`, !A.isContinueAsk(s));

// ---- 常量 ----
t("连续上限为 20", A.AUTONOMY_MAX_CHAIN === 20);

// ---- 思考语言守护 ----
t("THINK_ZH_RULE 逐字保留原 APPEND_SYSTEM.md", A.THINK_ZH_RULE === "思考过程必须全程使用简体中文,技术名词/代码/命令可保留原文。");
const EN = [
  "I need to check the task ledger first, then find out which session owns T14 and why the display shows it as active.",
  "The user wants me to merge the plugin into the memory system and detect English thinking to inject a reminder.",
];
for (const s of EN) t(`isMostlyEnglish 正例(英文思考): ${s.slice(0, 20)}...`, A.isMostlyEnglish(s));
const ZH = [
  "",
  "我先查任务台账, 看看 T14 的 owner 是哪个会话。",
  "改 core/autonomy.ts 后接线 index.ts, 共 5 处。Let me check the file ownership first.",
  "Error: no such column: extra. 查 PRAGMA table_info 再取 payload。",
  "Done.",
];
for (const s of ZH) t(`isMostlyEnglish 反例: ${s.slice(0, 20) || "(空)"}`, !A.isMostlyEnglish(s));
t("提醒段=规则+追加", A.buildThinkLangSection(true) === A.THINK_ZH_RULE + "\n检测到上轮思考为英文: 思考请全程使用简体中文,技术名词/代码/命令可保留原文。");
t("常态段=纯规则", A.buildThinkLangSection(false) === A.THINK_ZH_RULE);

// ---- 压缩恢复(T18) ----
t("compactResumePrompt: 含任务号/标题/进度/当前步骤", A.compactResumePrompt({ id: 15, title: "合并中文思考", steps: [{ text: "甲", done: true }, { text: "乙", done: false }, { text: "丙", done: false }] }).includes("T15 合并中文思考 [1/3]") && A.compactResumePrompt({ id: 15, title: "合并中文思考", steps: [{ text: "甲", done: true }, { text: "乙", done: false }, { text: "丙", done: false }] }).includes("当前步骤: 乙"));
t("compactResumePrompt: 全部步骤完成时无当前步骤段", !A.compactResumePrompt({ id: 3, title: "X", steps: [{ text: "a", done: true }] }).includes("当前步骤"));

// ---- 开关持久化 round-trip ----
t("默认关", A.getAutonomy() === false);
A.setAutonomy(true);
t("开后读到开", A.getAutonomy() === true);
A.setAutonomy(false);
t("关后读到关", A.getAutonomy() === false);

console.log(`=== autonomy: ${pass} pass, ${fail} fail ===`);
if (fail > 0) process.exit(1);
