/**
 * probe/zcode-smoke.mjs — ZCode 插件移植冒烟(hook 脚本真实子进程 + MCP 真协议)
 * 用法: CARLIBER_STATE_DIR=<临时副本> node probe/zcode-smoke.mjs
 *       缺省自动: 拷真实三库 → 清空数据(留 schema)→ 造数, 全程沙箱
 * 验证: session-start 装载段 additionalContext / pre-tool L6 硬闸 deny + 规则段命中 /
 *       post-tool 退出码补记 / prompt 队列 flush / stop 软注入入队(advisor 真实拨号) /
 *       mcp-server initialize + tools/list(7) + tools/call(recall/task/diary/retain)
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const TMP = `${ROOT}.tmp-state`;
if (!process.env.CARLIBER_STATE_DIR) {
  rmSync(TMP, { recursive: true, force: true }); // 清残留(上次失败中途退出时会留)
  // v5: 内核自建 schema, 空目录即沙箱(不再拷真实库)
  process.env.CARLIBER_STATE_DIR = TMP;
}

// ---- 沙箱隔离: 清空拷贝数据(留 schema), 只留本脚本造数 ----
const DB = await import(`${ROOT}extension/db.ts`);
const TL0 = await import(`${ROOT}extension/task.ts`);
DB.getLessonsDb().exec("DELETE FROM lessons; DELETE FROM reminder_log; DELETE FROM call_log");
DB.getFactsDb().exec("DELETE FROM facts; DELETE FROM diary");
const tdb0 = TL0.getTasksDb();
tdb0.exec("DELETE FROM task_sessions; DELETE FROM tasks; DELETE FROM sessions; DELETE FROM projects");

// ---- 造数(scope=冒烟项目 slug, 与台账 key 对齐) ----
const SLUG = ".tmp-zproj";
const gate = DB.insertLessonDraft("rm -rf 危险命令", "rm -rf 一律人工执行, agent 只给命令", "high", SLUG,
  JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: "rm\\s+-rf" }), "user").id;
DB.recordLessonHit(gate, "bash «rm -rf»"); DB.recordLessonHit(gate, "bash «rm -rf»"); // v5: 不可逆族按实际命中文本判, 二次命中自动升 critical
const eb = DB.insertLessonDraft("先读后改", "改文件前先 Read 全文", "high", SLUG, JSON.stringify({ type: "builtin", name: "edit-before-read" }), "user").id;
const sem = DB.insertLessonDraft("回答结论先行", "先给结论再给理由", "medium", SLUG, null, "user").id; // 语义层: 触发通道④拨号
DB.retainFact("冒烟事实: 端口1521", "env", SLUG, null);

let failed = 0;
const ok = (cond, name) => { console.log(`${cond ? "✓" : "✗ FAIL"} ${name}`); if (!cond) failed++; };

const HOOKS = join(ROOT, "zcode-plugin", "hooks");
const SESSION = "zsmoke-sess-1";
const PROJ = `${ROOT}.tmp-zproj`; // 独立项目目录, 台账 key=zcode:.tmp-zproj
mkdirSync(PROJ, { recursive: true });
const base = () => ({ session_id: SESSION, cwd: PROJ });

function hook(script, input) {
  const r = spawnSync("node", [join(HOOKS, script)], {
    input: JSON.stringify(input), encoding: "utf8", timeout: 60000, env: process.env,
  });
  return { code: r.status, out: (r.stdout || "").trim(), err: r.stderr || "" };
}
const stateFile = () => JSON.parse(readFileSync(join(process.env.CARLIBER_STATE_DIR, "zcode", `${SESSION}.json`), "utf8"));

// 1. session-start: 装载段 + 台账段
let r = hook("session-start.mjs", base());
let ss = JSON.parse(r.out || "null");
ok(r.code === 0 && ss?.hookSpecificOutput?.hookEventName === "SessionStart" && /carliber-memory 项目记忆/.test(ss.hookSpecificOutput.additionalContext ?? ""), "session-start: 装载段 additionalContext");
ok(/<task-ledger/.test(ss?.hookSpecificOutput?.additionalContext ?? ""), "session-start: 台账段随装载注入");
ok(/冒烟事实/.test(ss?.hookSpecificOutput?.additionalContext ?? ""), "session-start: 装载段含本项目 fact");

// 2. pre-tool: 普通放行(无输出) + 3. L6 硬闸 deny
r = hook("pre-tool.mjs", { ...base(), tool_name: "Bash", tool_input: { command: "echo hi" } });
ok(r.code === 0 && r.out === "", "pre-tool: 普通命令放行(无输出)");
r = hook("pre-tool.mjs", { ...base(), tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } });
const deny = JSON.parse(r.out || "null");
ok(deny?.hookSpecificOutput?.permissionDecision === "deny" && /教训硬闸/.test(deny.hookSpecificOutput.permissionDecisionReason ?? ""), "pre-tool: critical 命中 → permissionDecision deny");
ok(DB.getLessonsDb().prepare("SELECT id FROM reminder_log WHERE lesson_id=? AND level='L6' LIMIT 1").get(gate) != null, "硬闸流水落 reminder_log(L6)");

// 4. pre-tool: 高危非 critical 走软注入路径(file_path 入参归一)
r = hook("pre-tool.mjs", { ...base(), tool_name: "Edit", tool_input: { file_path: "/tmp/zsmoke-neverseen.ts" } });
ok(r.code === 0 && r.out === "", "pre-tool: 高危教训非 critical 不拦(留软注入)");
ok(stateFile().detector.turnHits.includes(eb), "detector 快照跨进程: edit-before-read 命中经状态文件传递");

// 5. post-tool: bash 非零退出补记
hook("post-tool.mjs", { ...base(), tool_name: "Bash", tool_response: { stdout: "boom", exitCode: 1 } });
ok(stateFile().turnActions.some((s) => s === "bash! exit=1"), "post-tool: 非零退出码补记 turnActions");

// 6. prompt: 空队列无输出; lastPrompt 喂入
r = hook("prompt.mjs", { ...base(), prompt: "为什么这个函数报错?" });
ok(r.code === 0 && r.out === "", "prompt: 空队列无注入输出");

// 7. stop: 软注入入队 + advisor 真实拨号 + 摘要落 sessions
r = hook("stop.mjs", { ...base(), last_assistant_message: "冒烟轮回复" });
ok(r.code === 0 && r.out === "", "stop: 跑通且无输出(注入走队列不走 Stop)");
const st1 = stateFile();
console.log("  stop 后队列:", JSON.stringify(st1.pendingQueue.map((q) => q.text.slice(0, 70))));
ok(st1.pendingQueue.some((q) => q.text.includes(`[教训 ${eb}]`)), "stop: edit-before-read 教训软注入入队");
ok(st1.injected.includes(eb), "去重集已记(pendingQueue+injected 持久化)");
const call = DB.getLessonsDb().prepare("SELECT ok FROM call_log WHERE kind='semantic' ORDER BY id DESC LIMIT 1").get();
ok(call != null, `通道④ 语义层判别已拨号并落 call_log(67/本地 bge 可用则 ok=1, 实测 ok=${call?.ok})`);
const srow = TL0.getTasksDb().prepare("SELECT summary FROM sessions WHERE session_key=?").get(`zcode:${SLUG}`);
ok(/冒烟轮回复/.test(srow?.summary ?? ""), `stop: 会话交接降级版落 sessions 行(${JSON.stringify(srow?.summary)?.slice(0, 40)})`);

// 8. prompt: flush 注入队列 → additionalContext
r = hook("prompt.mjs", { ...base(), prompt: "继续" });
const flush = JSON.parse(r.out || "null");
ok(/\[(教训提示|苗头警示)/.test(flush?.hookSpecificOutput?.additionalContext ?? ""), "prompt: 注入队列 flush → additionalContext");

// 9. compaction: source=compact 清注入去重
hook("session-start.mjs", { ...base(), source: "compact" });
ok(stateFile().injected.length === 0, "compact: 清注入去重(允许重注入)");

// 9.5 M11 装载段预算: 长 facts 溢出 → 尾行提示 + 最旧条被截
for (let i = 0; i < 3; i++) DB.retainFact(`预算探针 ${i}: ${"戊".repeat(700)}`, null, SLUG, null);
r = hook("session-start.mjs", base());
ss = JSON.parse(r.out || "null");
ok(/另有 \d+ 条未装载/.test(ss?.hookSpecificOutput?.additionalContext ?? "") && /carliber-memory v5/.test(ss?.hookSpecificOutput?.additionalContext ?? ""), "装载段: 预算尾行 + 指纹行");
ok(!/冒烟事实/.test(ss?.hookSpecificOutput?.additionalContext ?? ""), "M11 预算: 旧条被截出装载段(排序在长探针之后)");

// 9.6 M11 自动梳理(真实拨号): 造闸门条件 → maybeAutoConsolidate → consolidation_log 新行 + L0 流水
{
  const ADV = await import(`${ROOT}extension/advisor.ts`);
  const fdb = DB.getFactsDb();
  fdb.prepare("INSERT INTO consolidation_log(ts, scope, ops_json, model, stats_json) VALUES (?,?,?,?,?)")
    .run(new Date(Date.now() - 2 * 86400_000).toISOString(), SLUG, "[]", "seed", "{}");
  for (let i = 0; i < 8; i++) DB.retainFact(`梳理探针 ${i}: ${"己".repeat(30)}`, null, SLUG, null);
  const logsBefore = fdb.prepare("SELECT COUNT(*) n FROM consolidation_log WHERE scope=?").get(SLUG).n;
  // 确定性包含合并零拨号(SQL 造两条包含关系; retain/settle 入口会自动判 dup 故直插)
  const ins = (id, c) => fdb.prepare("INSERT INTO facts(id,content,tags,valid_until,scope,status,origin,counters_json,created_at,updated_at) VALUES (?,?,NULL,NULL,?,'active','seed','{\"recall\":0}',?,?)").run(id, c, SLUG, new Date().toISOString(), new Date().toISOString());
  ins("f:smoke-long", "梳理探针包含关系之长句版本甲乙丙"); ins("f:smoke-short", "包含关系之长句版本");
  ok(DB.consolidateDue(SLUG) === true, "facts 梳理闸门到期");
  await ADV.maybeConsolidateFacts(SLUG); // 67 死端口: 成对判别失败静默, 但确定性合并照常应用
  const logsAfter = fdb.prepare("SELECT COUNT(*) n FROM consolidation_log WHERE scope=?").get(SLUG).n;
  ok(logsAfter === logsBefore + 1 && fdb.prepare("SELECT status FROM facts WHERE id='f:smoke-short'").get()?.status === "archived", `facts 梳理: 确定性包含合并落 log(${logsBefore}→${logsAfter}), 拨号失败不阻断`);
}

// ---- 10. mcp-server: 真 JSON-RPC over stdio ----
const proc = spawn("node", [join(ROOT, "zcode-plugin", "mcp-server.mjs")], { cwd: PROJ, env: process.env });
const replies = [];
let buf = "";
proc.stdout.on("data", (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) { try { replies.push(JSON.parse(line)); } catch { /* 非 JSON 行忽略 */ } }
  }
});
proc.stderr.on("data", (d) => console.error(`  (mcp stderr) ${d}`.trimEnd()));
const waitReply = (id, ms = 20000) => new Promise((res, rej) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    const hit = replies.find((m) => m.id === id);
    if (hit) { clearInterval(iv); res(hit); }
    else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error(`mcp reply timeout id=${id}`)); }
  }, 20);
});
const sendm = (obj) => proc.stdin.write(JSON.stringify(obj) + "\n");
try {
  sendm({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
  const init = await waitReply(1);
  ok(init?.result?.serverInfo?.name === "carliber-memory", "mcp: initialize 握手");
  sendm({ jsonrpc: "2.0", method: "notifications/initialized" });
  sendm({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const list = await waitReply(2);
  const names = (list?.result?.tools ?? []).map((t) => t.name).sort().join(",");
  ok(names === "diary,forget,memorize-lesson,recall,resolve,retain,task", `mcp: tools/list 7 工具(${names})`);
  sendm({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "recall", arguments: { query: "端口" } } });
  const rec = await waitReply(3);
  ok(/冒烟事实/.test(rec?.result?.content?.[0]?.text ?? ""), "mcp: recall 返回造数事实");
  sendm({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "task", arguments: { action: "add", title: "冒烟任务", steps: ["s1"], when: "later" } } });
  const add = await waitReply(4);
  ok(/已创建 T\d+/.test(add?.result?.content?.[0]?.text ?? ""), "mcp: task add 分诊排队");
  sendm({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "task", arguments: { action: "list" } } });
  const tl = await waitReply(5);
  ok(/▦ T\d+ 冒烟任务/.test(tl?.result?.content?.[0]?.text ?? ""), "mcp: task list 展示排队任务(T213 跨项目分组格式)");
  sendm({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "diary", arguments: { action: "add", text: "冒烟流水一行" } } });
  const di = await waitReply(6);
  ok(/已记日记/.test(di?.result?.content?.[0]?.text ?? "") || /action/.test(di?.result?.content?.[0]?.text ?? ""), `mcp: diary 记流水(${String(di?.result?.content?.[0]?.text).slice(0, 30)})`);
  sendm({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "retain", arguments: { content: "冒烟事实: 端口1522" } } });
  const rt = await waitReply(7);
  ok(/已记住/.test(rt?.result?.content?.[0]?.text ?? ""), "mcp: retain 免审写入");
} finally {
  proc.kill();
}

// ---- 清理(临时项目目录; 临时库留给现场排查, 同 dsh-smoke 惯例) ----
rmSync(PROJ, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
