/**
 * probe/dsh-smoke.mjs — DSH 插件冒烟(v6; mock ctx + mock agent, 全链路不出沙箱)
 * 用法: CARLIBER_STATE_DIR=<空目录> node probe/dsh-smoke.mjs
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("../", import.meta.url).pathname;
process.env.CARLIBER_TEST = "1";
process.env.CARLIBER_STATE_DIR ||= mkdtempSync(join(tmpdir(), "cm-dsh-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
const cwd = mkdtempSync(join(tmpdir(), "cm-dsh-cwd-"));

const listeners = new Map();
const registered = { tools: [], commands: [], sections: [] };
const sectionDefs = new Map();
const commandDefs = new Map();
const toolDefs = new Map();
const injectedMsgs = [];
let failed = 0;
let compactCalls = 0;
const ok = (cond, name) => { console.log(`${cond ? "✓" : "✗ FAIL"} ${name}`); if (!cond) failed++; };

const ctx = {
  on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
  effect(f) { return f(); },
  tools: { register(d) { registered.tools.push(d.name); toolDefs.set(d.name, d); } },
  commands: { register(d) { registered.commands.push(d.name); commandDefs.set(d.name, d); } },
  systemPrompt: { section(s) { registered.sections.push(s.name); sectionDefs.set(s.name, s); } },
  tokenMeter: { contextPressure: () => ({ pressureTokens: 123400, contextWindow: 1000000 }) },
  compaction: { compactNow: async () => { compactCalls++; return null; } },
};
const fire = async (name, ...args) => { for (const fn of listeners.get(name) ?? []) await fn(...args, () => {}); };

function makeAgent(id) {
  return {
    session: { id, header: { cwd } },
    ctx: { effect(f) { return f(); }, systemPrompt: { section(s) { registered.sections.push(s.name); sectionDefs.set(s.name, s); } } },
    inject: (m) => injectedMsgs.push(m),
    steer: (m) => injectedMsgs.push(m),
    runMaintenance: (task) => task(new AbortController().signal),
  };
}

const { apply: pluginApply, name: pluginName } = await import(`${ROOT}dsh-plugin/index.js`);
ok(pluginName === "carliber-memory", "插件名导出");
await pluginApply(ctx);
ok(registered.tools.sort().join(",") === "context_compact,context_note,diary,forget,memorize-lesson,project,recall,resolve,retain,task", `10 工具注册: ${registered.tools.join(",")}`);
ok(registered.commands.sort().join(",") === "context,memory,projects,tasks,worklog", `命令面 5: ${registered.commands.join(",")}`);

const agent = makeAgent("smoke-sess-1");
await fire("agent/created", { agent });
ok(registered.sections.includes("carliber-memory") && registered.sections.includes("task-ledger") && registered.sections.includes("carliber-context"), "装载段+台账段+上下文段 section 注册");
const openText = sectionDefs.get("carliber-memory").text();
ok(openText.includes("carliber-memory v7.0.0") && openText.includes("项目记忆 — 非用户输入"), "装载段生成(指纹行 + 项目记忆头)");
ok(openText.length <= 4000, `装载段 ≤4000 (len=${openText.length})`);

// v7 修复回归: 工具/守则传 lastUserMessage + writer_model(从 assistant/message 防御捕获模型)
await fire("session/event", { id: "smoke-sess-1" }, { type: "user/message", data: { message: { source: { kind: "user" }, content: [{ type: "text", text: "你为什么要乱改文件" }] } } });
await fire("session/event", { id: "smoke-sess-1" }, { type: "assistant/message", data: { message: { role: "assistant", model: "glm-smoke", provider: "zai", content: [{ type: "text", text: "好的" }] } } });
const memTool = toolDefs.get("memorize-lesson");
const memRestate = await memTool.execute({ title: "dsh 复述探针", advice: "你为什么要乱改文件", severity: "low", keywords: ["zzdshfix"] }, { agent });
ok(String(memRestate.text).includes("复述"), `DSH memorize-lesson 传 lastUserMessage: advice 复述原话被拒 (${memRestate.text})`);
const memOk = await memTool.execute({ title: "dsh 写入模型探针", advice: "先核对目标再执行", severity: "low", keywords: ["zzdshfix2"] }, { agent });
const memRow = [...(await import(`${ROOT}extension/core/store.ts`)).listRecs("lesson")].find((r) => r.title === "dsh 写入模型探针");
ok(String(memOk.text).includes("已记下") && memRow?.data?.writer_model === "glm-smoke", "DSH memorize-lesson writer_model 落库");
const dshTask = await toolDefs.get("task").execute({ action: "add", title: "dsh 冒烟写入模型任务", when: "later" }, { agent });
const dshTaskRow = [...(await import(`${ROOT}extension/core/store.ts`)).listRecs("task")].find((r) => r.title === "dsh 冒烟写入模型任务");
ok(String(dshTask.text).includes("已创建") && dshTaskRow?.data?.writer_model === "glm-smoke", "DSH task writer_model 落库");
const dshMsgs = (await import(`${ROOT}extension/core/base.ts`)).getDb().prepare("SELECT count(*) n FROM messages WHERE session_key = ?").get("smoke-sess-1");
ok(Number(dshMsgs.n) >= 2, `DSH 实时消息入库 messages (${dshMsgs.n})`);

// pre-execute: allow 路径(detector 采集)
const runPre = async (name, args) => {
  const fn = listeners.get("tools/pre-execute")[0];
  return fn({ name, arguments: args, agent }, async () => ({ kind: "allow" }));
};
let decision = await runPre("bash", { command: "echo hi" });
ok(decision?.kind === "allow", "普通工具放行");

// 规则段命中: 造 low 词面教训 -> pre-execute 命中 -> turn/end 注入
const SC = await import(`${ROOT}extension/core/scope.ts`);
const L = await import(`${ROOT}extension/core/lessons.ts`);
const scope = SC.resolveScope(cwd).scope;
const low = L.insertLesson({ title: "dsh 冒烟词面教训", advice: "看到 zzhit 就必须先停下检查", severity: "low", keywords: ["zzhit"], scope });
ok(low.ok, "造数: 词面教训");
await runPre("bash", { command: "echo zzhit" });
await fire("session/event", { id: "smoke-sess-1" }, { type: "turn/end", data: {} });
await new Promise((r) => setTimeout(r, 60));
ok(injectedMsgs.length >= 1 && injectedMsgs.some((m) => JSON.stringify(m.content).includes("dsh 冒烟词面教训")), "规则段命中 -> turn/end 注入");
ok(injectedMsgs.every((m) => !JSON.stringify(m.content).includes("l:" + low.id.split(":")[1])), "注入正文不含内部 id");

// 硬闸: 不可逆族 high 二次真实命中升 critical -> deny(无 id)
const gate = L.insertLesson({ title: "dsh 冒烟硬闸教训", advice: "rm 前逐条核对授权", severity: "high", keywords: ["rm -rf"], scope });
L.recordHit(gate.id, "bash «rm -rf»"); L.recordHit(gate.id, "bash «rm -rf»");
ok(L.getLesson(gate.id)?.severity === "critical", "不可逆族二次命中 -> 升 critical");
const deny = await runPre("bash", { command: "rm -rf /tmp/x" });
ok(deny?.kind === "deny" && /教训硬闸/.test(deny.reason) && !deny.reason.includes("l:"), "硬闸 deny 文案无 id");

// 上下文段 + context_note/context_compact
const ctxSectionText = () => sectionDefs.get("carliber-context").text();
ok(/carliber-context 预算.*123k \/ 窗口 1000k/.test(ctxSectionText()), "上下文段含预算头(来自 tokenMeter)");
const noteAdd = await toolDefs.get("context_note").execute({ action: "add", text: "重要路径 src/a.ts:12" }, { agent });
ok(/已保存重要内容/.test(noteAdd.text) && ctxSectionText().includes("重要路径 src/a.ts:12"), "context_note add -> 上下文段自动带出原文");
const compactRes = await toolDefs.get("context_compact").execute({}, { agent });
ok(/已安排轮间压缩/.test(compactRes.text), "context_compact 置 pending");
const ctxCmd = commandDefs.get("context");
const ctxCmdRes = await ctxCmd.handler({ agent, rawInput: "" });
ok(ctxCmdRes?.kind === "success" && ctxCmdRes.text.includes("重要路径"), "/context 命令列出笔记");
await fire("session/event", { id: "smoke-sess-1" }, { type: "turn/end", data: {} });
await new Promise((r) => setTimeout(r, 80));
ok(compactCalls >= 1, "turn/end -> runMaintenance + compaction.compactNow 被调用");

// 命令 handler
const tasksCmd = commandDefs.get("tasks");
const cmdRes = await tasksCmd.handler({ agent, rawInput: "" });
ok(cmdRes?.kind === "success" && typeof cmdRes.text === "string", "/tasks 命令 handler 返回 success");

// 结账: agent/disposed -> sessions.ended_at 落地
await fire("agent/disposed", { agent });
await new Promise((r) => setTimeout(r, 120));
const H = await import(`${ROOT}extension/core/handoff.ts`);
const row = H.getSessionRow("smoke-sess-1");
ok(!!row && !!row.ended_at && !!row.handoff, "agent/disposed 结账落 sessions(ended_at + handoff)");

console.log(failed ? `\nDSH SMOKE FAILED (${failed})` : "\nDSH SMOKE ALL PASS");
process.exit(failed ? 1 : 0);
