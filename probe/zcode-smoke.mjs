/**
 * probe/zcode-smoke.mjs — ZCode 插件冒烟(v6; 真子进程跑 hook + MCP, 全链路沙箱)
 * 用法: node probe/zcode-smoke.mjs
 */
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("../", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "cm-zcode-"));
process.env.CARLIBER_TEST = "1";
process.env.CARLIBER_STATE_DIR = dir;
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
process.env.CARLIBER_PI_SESSIONS_DIR = join(dir, "pi-sessions");
const cwd = mkdtempSync(join(tmpdir(), "cm-zcode-cwd-"));
const sid = "zs-smoke-1";

let failed = 0;
const ok = (cond, name) => { console.log(`${cond ? "✓" : "✗ FAIL"} ${name}`); if (!cond) failed++; };

function runHook(script, input) {
  const r = spawnSync(process.execPath, [join(ROOT, "zcode-plugin/hooks", script)], {
    input: JSON.stringify(input), encoding: "utf8", env: process.env, cwd,
  });
  if (r.stderr && r.stderr.trim()) console.error("hook stderr:", r.stderr.trim());
  const out = (r.stdout ?? "").trim();
  if (!out) return null;
  try { return JSON.parse(out.split("\n")[0]); } catch { return out; }
}

// 1. session-start: 装载段 additionalContext
const start = runHook("session-start.mjs", { session_id: sid, cwd, source: "startup" });
const startCtx = start?.hookSpecificOutput?.additionalContext ?? "";
ok(startCtx.includes("carliber-memory v7.0.0") && startCtx.length <= 4200, "SessionStart 装载段(指纹行, 沙箱 ≤4000+台账)");

// 2. prompt: 记录用户消息
const promptOut = runHook("prompt.mjs", { session_id: sid, cwd, prompt: "继续实现功能" });
ok(promptOut === null, "UserPromptSubmit 无队列时无输出");

// 3. 造数: 词面教训 + critical 硬闸教训
const SC = await import(`${ROOT}extension/core/scope.ts`);
const L = await import(`${ROOT}extension/core/lessons.ts`);
const H = await import(`${ROOT}extension/core/handoff.ts`);
const scope = SC.resolveScope(cwd).scope;
const low = L.insertLesson({ title: "zcode 冒烟词面教训", advice: "看到 zzhit 必须先停", severity: "low", keywords: ["zzhit"], scope });
const gate = L.insertLesson({ title: "zcode 冒烟硬闸教训", advice: "rm 前核对授权", severity: "high", keywords: ["rm -rf"], scope });
L.recordHit(gate.id, "bash «rm -rf»"); L.recordHit(gate.id, "bash «rm -rf»");
ok(low.ok && L.getLesson(gate.id)?.severity === "critical", "造数: low 词面教训 + critical 硬闸");

// 4. pre-tool: 普通命中放行; 硬闸命中 deny(无 id)
const preOk = runHook("pre-tool.mjs", { session_id: sid, cwd, tool_name: "Bash", tool_input: { command: "echo zzhit" } });
ok(preOk === null, "PreToolUse 普通工具放行(命中记入状态)");
const preDeny = runHook("pre-tool.mjs", { session_id: sid, cwd, tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } });
const denyReason = preDeny?.hookSpecificOutput?.permissionDecisionReason ?? "";
ok(preDeny?.hookSpecificOutput?.permissionDecision === "deny" && /教训硬闸/.test(denyReason) && !denyReason.includes("l:"), "PreToolUse 硬闸 deny 文案无 id");

// 5. post-tool: bash 非零退出补记(状态里出现 bash! exit=2)
runHook("post-tool.mjs", { session_id: sid, cwd, tool_name: "Bash", tool_response: { exitCode: 2 } });
const stateFile = join(dir, "zcode", `${sid}.json`);
const stRaw = JSON.parse((await import("node:fs")).readFileSync(stateFile, "utf8"));
ok(JSON.stringify(stRaw.ss?.turnActions ?? []).includes("bash! exit=2") || JSON.stringify(stRaw.ss ?? {}).includes("bash! exit=2"), "PostToolUse 非零退出补记进会话状态");

// 6. stop: 规则段命中入队 -> 下次 prompt flush 出 additionalContext(含全文, 无 id)
runHook("stop.mjs", { session_id: sid, cwd, last_assistant_message: "做完了" });
const prompt2 = runHook("prompt.mjs", { session_id: sid, cwd, prompt: "继续" });
const p2ctx = prompt2?.hookSpecificOutput?.additionalContext ?? "";
ok(p2ctx.includes("zcode 冒烟词面教训") && !p2ctx.includes("l:"), "Stop 攒注入 -> 下次 UserPromptSubmit additionalContext(无 id)");

// 7. 状态落盘 + 交接刷新
const stRaw2 = JSON.parse((await import("node:fs")).readFileSync(stateFile, "utf8"));
const row = H.getSessionRow(stRaw2.key);
ok(!!row && !!row.handoff, "Stop 刷新会话交接落 sessions 表");

// 8. MCP: initialize / tools/list 8 工具 / tools/call
runHook("prompt.mjs", { session_id: sid, cwd, prompt: "你为什么要乱改文件" });
const mcpInput = [
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "retain", arguments: { content: "zcode mcp 写入的探针事实" } } }),
  JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "recall", arguments: { query: "探针事实" } } }),
  JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }),
  JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memorize-lesson", arguments: { title: "zcode 复述探针", advice: "你为什么要乱改文件", severity: "low", keywords: ["zzzcfix"] } } }),
].join("\n") + "\n";
const mcp = spawnSync(process.execPath, [join(ROOT, "zcode-plugin/mcp-server.mjs")], { input: mcpInput, encoding: "utf8", env: process.env, cwd });
const mcpLines = (mcp.stdout ?? "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const byId = new Map(mcpLines.map((m) => [m.id, m]));
ok(byId.get(1)?.result?.serverInfo?.version === "7.0.0", "MCP initialize");
const toolNames = (byId.get(2)?.result?.tools ?? []).map((t) => t.name).sort();
ok(toolNames.length === 8 && toolNames.includes("memorize-lesson") && toolNames.includes("recall") && toolNames.includes("project"), `MCP tools/list 8 工具: ${toolNames.join(",")}`);
ok(String(byId.get(3)?.result?.content?.[0]?.text ?? "").includes("已记住"), "MCP tools/call retain 写库");
ok(String(byId.get(4)?.result?.content?.[0]?.text ?? "").includes("探针事实"), "MCP tools/call recall 五类检索命中");
ok(!!byId.get(5)?.result, "MCP ping");
ok(String(byId.get(6)?.result?.content?.[0]?.text ?? "").includes("复述"), "MCP memorize-lesson 经 meta 读到 lastUserMessage -> 复述被拒");
const zcMsgs = (await import(`${ROOT}extension/core/base.ts`)).getDb().prepare("SELECT role, count(*) n FROM messages WHERE session_key = ? GROUP BY role").all(stRaw2.key);
ok(zcMsgs.some((r) => r.role === "user") && zcMsgs.some((r) => r.role === "assistant"), "ZCode hooks 实时消息入库 messages");

console.log(failed ? `\nZCODE SMOKE FAILED (${failed})` : "\nZCODE SMOKE ALL PASS");
process.exit(failed ? 1 : 0);
