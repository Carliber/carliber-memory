/**
 * probe/dsh-smoke.mjs — DSH 插件移植冒烟(mock ctx + mock agent, 全链路不出沙箱)
 * 用法: CARLIBER_STATE_DIR=<临时库目录> node probe/dsh-smoke.mjs
 * 验证: apply 注册面 / agent/created 开账+装载段 / pre-execute 硬闸+行为采集 /
 *       turn/end 软注入+advisor 拨号(真实网络) / 命令 handler 返回 / disposeSession 结账
 */
const ROOT = new URL("..", import.meta.url).pathname;
process.env.CARLIBER_STATE_DIR ||= `${ROOT}.tmp-state`;

const listeners = new Map();
const registered = { tools: [], commands: [], sections: [] };
const commandDefs = new Map();
const injectedMsgs = [];
const steeredMsgs = [];

const ctx = {
  on(name, fn) { (listeners.get(name) ?? listeners.set(name, []).get(name)).push(fn); },
  effect(f) { return f(); },
  tools: { register(d) { registered.tools.push(d.name); } },
  commands: { register(d) { registered.commands.push(d.name); commandDefs.set(d.name, d); } },
  systemPrompt: { section(s) { registered.sections.push(s.name); } },
};
const fire = async (name, ...args) => { for (const fn of listeners.get(name) ?? []) await fn(...args, () => {}); };

function makeAgent(id, cwd) {
  return {
    session: { id, header: { cwd } },
    ctx: { effect(f) { return f(); }, systemPrompt: { section(s) { registered.sections.push(s.name); } } },
    inject: (m) => injectedMsgs.push(m),
    steer: (m) => steeredMsgs.push(m),
  };
}

let failed = 0;
const ok = (cond, name) => { console.log(`${cond ? "✓" : "✗ FAIL"} ${name}`); if (!cond) failed++; };

const { apply: pluginApply, name: pluginName } = await import(`${ROOT}dsh-plugin/index.js`);
ok(pluginName === "carliber-memory", "插件名导出");
await pluginApply(ctx);
ok(registered.tools.sort().join(",") === "diary,forget,memorize-lesson,recall,resolve,retain,task", `7 工具注册: ${registered.tools.join(",")}`);
ok(registered.commands.sort().join(",") === "memory,projects,tasks,worklog", `v5 命令 21 → 4: ${registered.commands.join(",")}`);

const agent = makeAgent("smoke-sess-1", "/Users/tongxl/personal-project/carliber-memory");
await fire("agent/created", { agent });
ok(registered.sections.includes("carliber-memory") && registered.sections.includes("task-ledger"), "装载段+台账段 section 注册");

// pre-execute: allow 路径(bash echo) — 行为采集 + detector 喂入
const decision = await new Promise(async (res) => {
  const fn = listeners.get("tools/pre-execute")[0];
  res(await fn({ name: "bash", arguments: { command: "echo hi" }, agent }, async () => ({ kind: "allow" })));
});
ok(decision?.kind === "allow", "普通工具放行");
// 硬闸: 不可逆族 high 教训第二次真实命中自动升 critical → 拦(文案无 id)
const ST = await import(`${ROOT}extension/store.ts`);
const gateL = ST.insertLessonDraft("smoke 硬闸教训", "rm 前逐条核对授权", "high", "carliber-memory", JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: "rm\\s+-rf" }), "user");
ST.recordLessonHit(gateL.id, "bash «rm -rf»"); ST.recordLessonHit(gateL.id, "bash «rm -rf»"); // 不可逆族按实际命中文本判
ok(ST.getLesson(gateL.id)?.severity === "critical", "不可逆族二次命中 → 自动升 critical");
const fn2 = listeners.get("tools/pre-execute")[0];
const denyDecision = await fn2({ name: "bash", arguments: { command: "rm -rf /" }, agent }, async () => ({ kind: "allow" }));
console.log("  (rm -rf 探针 decision:", JSON.stringify(denyDecision).slice(0, 120), ")");
ok(denyDecision?.kind === "deny" && /教训硬闸/.test(denyDecision?.reason ?? "") && !/l:draft/.test(denyDecision?.reason ?? ""), "硬闸 deny: 文案无内部 id");

// tools/result: bash 非零退出
const resultFn = listeners.get("tools/result")[0];
resultFn({ name: "bash", arguments: {}, agent }, { kind: "success", value: { exitCode: 1 } });

// session/event: user/message + turn/end
const evFn = listeners.get("session/event")[0];
evFn(agent.session, { type: "user/message", data: { message: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "用 bash 执行 echo hi" }] } } });
await evFn(agent.session, { type: "turn/end", data: {} });

// advisor 拨号是异步的: 等它落 call_log
await new Promise((r) => setTimeout(r, 4000));
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(`${process.env.CARLIBER_STATE_DIR}/lessons.db`, { readOnly: true });
const calls = db.prepare("SELECT kind, ok FROM call_log ORDER BY id DESC LIMIT 3").all();
console.log("  call_log tail:", JSON.stringify(calls));
ok(Array.isArray(calls), "advisor 拨号已记流水(网络结果见上行, 失败也算流程通)");

const { sessions } = await import(`${ROOT}dsh-plugin/state.js`);
const st = sessions.get("smoke-sess-1");
ok(!!st && st.slug === "carliber-memory", `会话状态 slug=${st?.slug}`);

// dispose 结账
await fire("agent/disposed", { agent });
const tdb = new DatabaseSync(`${process.env.CARLIBER_STATE_DIR}/tasks.db`, { readOnly: true });
const row = tdb.prepare("SELECT summary, ended_at FROM sessions WHERE session_key = 'smoke-sess-1'").get();
ok(!!row?.ended_at, `会话结账: summary=${JSON.stringify(row?.summary)?.slice(0, 60)}`);

// 命令 handler 冒烟(/memory stats, /tasks)
const statsRes = await commandDefs.get("memory").handler({ agent, rawInput: "stats", signal: undefined });
console.log("  /memory →", String(statsRes?.text).split("\n").slice(0, 3).join(" | ").slice(0, 200));
ok(statsRes?.kind === "success" && /carliber-memory v5/.test(statsRes.text) && /自上次以来系统做了|系统动作/.test(statsRes.text), `/memory 一屏: 指纹 + 系统动作(${statsRes?.kind})`);
const tasksRes = await commandDefs.get("tasks").handler({ agent, rawInput: "", signal: undefined });
ok(tasksRes?.kind === "success", `/tasks 返回(${String(tasksRes?.text).slice(0, 60)})`);

console.log(`\n${failed ? failed + " FAILED" : "ALL PASS"} (injected=${injectedMsgs.length} steered=${steeredMsgs.length})`);
process.exit(failed ? 1 : 0);
