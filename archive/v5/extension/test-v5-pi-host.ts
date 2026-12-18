/**
 * pi 宿主层加载测试(carliber-memory v5 §11): 用 pi 自己的包把 index.ts 原生加载, 假 ExtensionAPI 真触发事件
 * 目的: 抓「只在加载/事件回调里才暴露」的错(2026-12-17 真机实测: recentHandoffs 未定义 — pi 吞异常照常跑工具, 只有这样才测得出)
 * 前置: 本机装有 pi(~/.pi/agent/install/releases/<ver>); 无则 SKIP 退出 0
 * 注: node 原生 strip-types 对嵌套泛型 '>>>' 有歧义, 类型一律走别名
 */
import { register } from "node:module";
register("./test-pi-hooks.mjs", import.meta.url);
const hooks = await import("./test-pi-hooks.mjs");
const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
type AnyObj = Record<string, any>;
type Handler = (e: any, ctx: any) => Promise<any>;

if (!hooks.PI_AVAILABLE) {
  console.log("SKIP test-v5-pi-host: 本机未找到 pi 安装(~/.pi/agent/install/releases/*)");
  process.exit(0);
}
let ext: ((pi: unknown) => void) | null = null;
try { ext = (await import("./index.ts")).default as (pi: unknown) => void; t("index.ts 原生加载", true); }
catch (e) { t(`index.ts 原生加载: ${String(e && e.message || e).slice(0, 160)}`, false); }

if (ext) {
  const ST = await import("./store.ts");
  const cmds: Record<string, AnyObj> = {};
  const tools: Record<string, AnyObj> = {};
  const handlers: Record<string, Handler[]> = {};
  const pi = {
    registerCommand: (n: string, d: AnyObj) => { cmds[n] = d; },
    registerTool: (d: AnyObj) => { tools[d.name] = d; },
    on: (ev: string, h: Handler) => { (handlers[ev] ??= []).push(h); },
    sendMessage: () => {},
    sendUserMessage: () => {},
  };
  const CWD = "/x/v5pi";
  const ctx = { cwd: CWD, hasUI: true, ui: { notify: () => {}, setWidget: () => {} }, sessionManager: { getSessionFile: () => null, getBranch: () => [] } };
  try {
    ext(pi);
    t("注册: 4 命令 + 7 工具 + 事件接线",
      Object.keys(cmds).sort().join(",") === "memory,projects,tasks,worklog"
      && Object.keys(tools).sort().join(",") === "diary,forget,memorize-lesson,recall,resolve,retain,task"
      && ["session_start", "before_agent_start", "tool_call", "tool_execution_start", "tool_execution_end", "agent_end", "session_shutdown"].every((k) => (handlers[k]?.length ?? 0) >= 1)
      && (handlers.turn_end?.length ?? 0) === 2,
      `${Object.keys(cmds).length} 命令 ${Object.keys(tools).length} 工具`);
  } catch (e) { t(`注册: ${String(e && e.message || e).slice(0, 160)}`, false); }

  const fire = async (ev: string, e: unknown): Promise<unknown> => {
    let last: unknown = null;
    for (const h of handlers[ev] ?? []) last = await h(e, ctx);
    return last;
  };
  const safe = async (name: string, fn: () => Promise<unknown>): Promise<unknown> => {
    try { return await fn(); } catch (e) { t(name, false, String(e && e.message || e).slice(0, 160)); return undefined; }
  };
  await safe("session_start 不抛", () => fire("session_start", {}));
  // 造一个同目录的已结束旧会话, 验证衔接段
  (await import("./task.ts")).getTasksDb().prepare("INSERT INTO sessions(session_key, started_at, ended_at, cwd, handoff, artifacts, dirty) VALUES ('v5pi-old', ?, ?, ?, ?, '[]', 1)")
    .run(new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() - 1800_000).toISOString(), CWD, JSON.stringify({ goal: "旧会话在做演示", done: [], doing: "最后回复: 写到一半", open: [], rules: [], artifacts: ["/x/v5pi/DESIGN-v5.md"], next: "全做" }));
  const ev = { messageType: "user", prompt: "分析检查记忆系统的设计文档", systemPromptOptions: { sections: {} as Record<string, string> } };
  let err: unknown = null;
  await safe("before_agent_start 不抛", async () => { try { await fire("before_agent_start", ev); } catch (e) { err = e; throw e; } });
  const sec = ev.systemPromptOptions.sections["carliber-memory"] ?? "";
  t("装载段含指纹/衔接段(目标+产物)/计数行(ephemeral 会话无台账段属设计)", err === null && /carliber-memory v5/.test(sec) && sec.includes("教训库 全局") && sec.includes("[最近会话衔接") && sec.includes("旧会话在做演示") && sec.includes("DESIGN-v5.md") && sec.includes("最新指令: 全做"), sec.split("\n").slice(0, 4).join(" | ").slice(0, 200));

  const crit = ST.insertLessonDraft("pi 宿主硬闸探针", "拦", "high", "v5pi", JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: "rm\\s+-rf" }), "user");
  ST.recordLessonHit(crit.id, "bash «rm -rf»"); ST.recordLessonHit(crit.id, "bash «rm -rf»");
  let gate: unknown;
  await safe("tool_call(硬闸) 不抛", async () => { gate = await fire("tool_call", { toolName: "bash", input: { command: "rm -rf /tmp/x" } }); });
  const g = gate as { block: boolean; reason: string } | null | undefined;
  t("硬闸返回 block + 标题(无 id)", g?.block === true && /\[教训硬闸\] pi 宿主硬闸探针/.test(g.reason) && !/l:draft/.test(g.reason), g?.reason?.split("\n")[0]);

  await safe("行为采集/非零退出/turn_end×2/agent_end 全链不抛", async () => {
    await fire("tool_execution_start", { toolName: "bash", args: { command: "echo hi" } });
    await fire("tool_execution_end", { toolName: "bash", result: { exitCode: 1 } });
    await fire("turn_end", {});
    await fire("agent_end", {});
  });
  await new Promise((r) => setTimeout(r, 300));

  const tool = async (name: string, params: AnyObj): Promise<string> => {
    const r = await tools[name].execute("t", params, undefined, undefined, ctx) as { content: Array<{ text: string }> };
    return r.content[0].text;
  };
  await safe("工具 memorize-lesson/recall/forget/task 可调", async () => {
    const ml = await tool("memorize-lesson", { title: "pi 宿主起草探针", advice: "先核对再写" });
    t("memorize-lesson 工具: 直接生效", /已记下并生效/.test(ml), ml.slice(0, 50));
    const rc = await tool("recall", { query: "探针" });
    t("recall 工具: 五类检索文本", /【教训】|【会话】|【任务】/.test(rc), rc.slice(0, 60));
    const fg = await tool("forget", { title: "pi 宿主起草探针" });
    t("forget 工具: 一句话撤下教训", /已撤下教训/.test(fg), fg.slice(0, 50));
    const tk = await tool("task", { action: "list" });
    t("task 工具(ephemeral 会话): 明确报错不静默", /台账未初始化|任务/.test(tk), tk.slice(0, 40));
    await cmds.memory.handler("", ctx);
    await cmds.tasks.handler("", ctx);
    await cmds.projects.handler("list", ctx);
    await cmds.worklog.handler("--since 1", ctx);
    t("4 个命令 handler 可调", true);
  });
  await safe("session_shutdown(ephemeral) 不抛", () => fire("session_shutdown", {}));
}
for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
