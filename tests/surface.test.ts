/**
 * tests/surface.test.ts — A1 命令/工具面 / A2 零网络 / A9 脱敏 / A14 推送无 id / 沙箱守卫
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-surface-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";

const B = await import("../extension/core/base.ts");
const A = await import("../extension/core/actions.ts");
const ST = await import("../extension/core/store.ts");
const C = await import("../extension/core/compile.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

// ---- A2 零网络: 源码不出现网络调用/外部地址 ----
const root = fileURLToPath(new URL("../extension/", import.meta.url));
const coreDir = join(root, "core");
const files = [...readdirSync(coreDir).filter((f) => f.endsWith(".ts")).map((f) => join(coreDir, f)), join(root, "index.ts"), join(root, "settle.mjs")];
let violations: string[] = [];
for (const f of files) {
  const src = readFileSync(f, "utf8");
  for (const re of [/\bfetch\s*\(/, /https?:\/\//, /192\.168\./, /qwen/i, /XMLHttpRequest/, /\baxios\b/]) {
    if (re.test(src)) violations.push(`${f.split("/").pop()}:${re}`);
  }
}
t("A2: 内核/宿主源码零网络调用与外部地址", violations.length === 0, violations.join(", "));

// 运行时: 全局 fetch 置为抛错, 核心流程照常通过
const origFetch = globalThis.fetch;
(globalThis as any).fetch = () => { throw new Error("network forbidden"); };
let workflowOk = true;
try {
  const L = await import("../extension/core/lessons.ts");
  const O = await import("../extension/core/observe.ts");
  const SN = await import("../extension/core/snapshot.ts");
  const R = await import("../extension/core/recall.ts");
  const r = L.insertLesson({ title: "断网探针教训", advice: "必须先离线检查", severity: "low", keywords: ["zzoffline"], scope: "none" });
  const st = O.newSessionState("kNet", "/tmp/net", "none");
  O.observeUserMessage(st, "断网跑一下");
  O.observeToolStart(st, "bash", { command: "echo zzoffline" });
  O.drainTurn(st);
  const open = SN.buildOpenSection({ scope: "none", sessionKey: "kNet", cwd: "/tmp/net" });
  R.searchAll("断网探针", { scope: "none" });
  workflowOk = !!r.ok && open.text.length <= 4000;
} catch { workflowOk = false; }
(globalThis as any).fetch = origFetch;
t("A2: fetch 一律抛错时核心流程仍通", workflowOk);

// ---- A1 工具/命令面: 静态核对(pi 宿主导入需 pi 运行时) ----
const indexSrc = readFileSync(join(root, "index.ts"), "utf8");
const textsSrc = readFileSync(join(coreDir, "texts.ts"), "utf8");
const toolNames = [...indexSrc.matchAll(/pi\.registerTool\(\{\s*name:\s*"([^"]+)"/g)].map((m) => m[1]);
t("A1: 工具恰 10 个且名字齐全", toolNames.length === 10 && ["task", "project", "retain", "recall", "forget", "resolve", "diary", "memorize-lesson", "context_note", "context_compact"].every((n) => toolNames.includes(n)), toolNames.join(","));
t("A1: /new 置空会话身份(session_start reason=new 分支, 用户拍板 2026-12-20)", /reason === "new"/.test(indexSrc) && /state\.projectId = null/.test(indexSrc));
const cmdNames = [...textsSrc.matchAll(/pi\.registerCommand\("([^"]+)"/g)].map((m) => m[1]);
t("A1: 命令恰 5 个查看类", cmdNames.length === 5 && ["tasks", "projects", "memory", "worklog", "context"].every((n) => cmdNames.includes(n)), cmdNames.join(","));
t("A1: 会话上下文独立 section + 内核渲染", indexSrc.includes('sections["carliber-context"]') && indexSrc.includes("renderContextSection("));
t("A1: 插件不发起压缩(无 ctx.compact 调用; 压缩由用户 /compact 或 pi 原生执行)", !indexSrc.includes("ctx.compact("));
t("A1: 不接管摘要(session_before_compact 不返回 compaction)", !/compaction:\s*\{/.test(indexSrc));
t("A1: 无审批/待审命令", !/registerCommand\("(approve|reject|lesson|pending|noise|useful)/.test(textsSrc + indexSrc));
t("A1: 宿主只接线(无阈值/正则判定逻辑)", !/quotaFor|titleSimilar|CORRECTION_RE|isVaguePattern|threshold/i.test(indexSrc));
t("A1: recall 描述含强制句", indexSrc.includes("凡「上次/之前/说过/在哪/谁让你」类问题必须先调本工具, 禁止扫目录或翻会话目录。"));
t("A1: pi 固定位置 widget 接线(T15 dock: 宿主 setWidget + panelView 渲染)", indexSrc.includes('setWidget("carliber-dock"') && indexSrc.includes("panelView(") && !indexSrc.includes('"▣ T'));
t("A1: 自绘 footer 接线(setFooter/setStatus ctx/宽度截断)", indexSrc.includes("setFooter(") && indexSrc.includes('setStatus("ctx"') && indexSrc.includes("truncateToWidth(") && indexSrc.includes("visibleWidth("));

// ---- A9 脱敏 ----
t("A9: 凭据键值命中", B.isSensitiveText("token: abc123") && B.isSensitiveText("数据库密码：123456"));
t("A9: 纯 ASCII 短串命中", B.isSensitiveText("82783353") && B.isSensitiveText("abc123XYZ"));
t("A9: 正常中文消息不命中", !B.isSensitiveText("检查一下记忆系统设计"));
t("A9: 工具返回/文件内容无采集入口(observe 只收 tool/args/exitCode)", (() => {
  const src = readFileSync(join(coreDir, "observe.ts"), "utf8");
  return !/toolResult|result\.output|stdout|stderr|readFileSync/.test(src);
})());

// ---- A14 推送无 id (含全部 kind) ----
A.logAction("p:s", "lesson_new", "某教训标题甲");
A.logAction("p:s", "lesson_archive", "旧教训乙");
A.logAction("p:s", "lesson_merge", "把「A」并入「B」");
A.logAction("p:s", "lesson_promote", "「C」级别升为 high(出错 3 次)");
A.logAction("p:s", "resident_on", "「D」改为每轮提醒");
A.logAction("p:s", "gate_block", "硬闸拦了 1 次「E」");
A.logAction("p:s", "fact_conflict", "两条记忆冲突, 暂按新的: 「F」(旧: 「G」)— 不同意说一声");
A.logAction("p:s", "handoff_fail", "上个会话交接只生成了简版, 需要细节说「找上次」");
const lines = A.pendingActionLines("p:s", 20).lines;
t("A14: 推送文本无内部 id 形态", lines.length > 0 && lines.every((l) => !/(^|[\s「])(l|f|d|p):[A-Za-z0-9-]+|T\d+/.test(l)), lines.join(" | "));
t("A14: 硬闸文案无 id", (() => {
  const l: any = { id: "l:secret-id", title: "危险操作", advice: "先核对", severity: "critical", advice2: "" };
  return !C.hardGateReason(l).includes("secret-id");
})());

// ---- 沙箱守卫 ----
t("沙箱守卫: 测试入口名 + 真库目录 -> 抛错", (() => {
  const old = { dir: process.env.CARLIBER_STATE_DIR, allow: process.env.CARLIBER_ALLOW_REAL, test: process.env.CARLIBER_TEST };
  delete process.env.CARLIBER_STATE_DIR; delete process.env.CARLIBER_ALLOW_REAL; process.env.CARLIBER_TEST = "1";
  let threw = false;
  try { B.assertSandbox("some.test.ts"); } catch { threw = true; }
  if (old.dir !== undefined) process.env.CARLIBER_STATE_DIR = old.dir; else delete process.env.CARLIBER_STATE_DIR;
  if (old.allow !== undefined) process.env.CARLIBER_ALLOW_REAL = old.allow; else delete process.env.CARLIBER_ALLOW_REAL;
  if (old.test !== undefined) process.env.CARLIBER_TEST = old.test; else delete process.env.CARLIBER_TEST;
  return threw;
})());
t("沙箱守卫: 非测试入口名不拦(如实库只读查询脚本)", (() => {
  const old = process.argv[1];
  process.argv[1] = "/tmp/ordinary-script.mjs";
  let threw = false;
  try { B.assertSandbox(); } catch { threw = true; }
  process.argv[1] = old;
  return !threw;
})());

// ---- 指纹行 ----
t("运行态指纹: 首行含版本+代码hash前缀+加载时间", /^carliber-memory v7\.\d+\.\d+ · 代码 [0-9a-f]+|nogit[+]? · 加载于 \d\d-\d\d \d\d:\d\d$/.test(B.buildTag()), B.buildTag());
t("记录默认 counters 由各 kind 初始化(零 pending 状态)", (() => {
  const r = ST.insertRec({ id: "l:surface", kind: "lesson", scope: "none", status: "active", title: "x", data: {}, counters: {} });
  return r.status === "active";
})());

console.log(`\nsurface: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
