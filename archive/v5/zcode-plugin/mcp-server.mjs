#!/usr/bin/env node
/**
 * mcp-server.mjs — carliber-memory 通用 MCP server(裸 JSON-RPC stdio, 零依赖; v5)
 *
 * 任何 MCP-capable 智能体都能接: ZCode 走插件清单 mcpServers; 其他宿主在各自 MCP 配置里加同一命令。
 * 7 工具签名与 pi/DSH 同源(内核直调); 台账 key 项目级 zcode:<slug>; cwd 取启动目录。
 * stdout 只出 JSON-RPC 帧; 日志全走 stderr。
 */
import { basename } from "node:path";
import { createInterface } from "node:readline";
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import { searchAll } from "../extension/recall.ts";
import { searchLessons, rejectLesson } from "../extension/store.ts";

const cwd = process.cwd();
const slug = basename(cwd || "global");
const key = `zcode:${slug}`;
TL.openLedger(cwd, key);
TL.openSession(key);

const ID = { anyOf: [{ type: "integer" }, { type: "array", items: { type: "integer" } }], description: "任务 ID(T 后的数字); cancel 可传数组批量作废, 其余动作仅单个" };
const TOOLS = [
  {
    name: "task",
    description: "项目任务台账(跨会话持久; 项目→任务两层)。每项目进行中最多 1 个, 其余排队(按 priority 降序)。任务=checklist:建任务时步骤一次性生成,接手后逐步划掉,全部划完自动归档。action: add(title,goal,steps,when,project?,priority?) | continue(id) 本会话接手 | step(id,stepDone) | update(id,title,goal) | move(id,to) 改归属 | done(id,learned?,outcome?) | cancel(id 或数组) | list(project?,all?)",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "continue", "step", "update", "move", "done", "cancel", "list"], description: "动作" },
        title: { type: "string", description: "add/update: 任务标题" },
        goal: { type: "string", description: "add/update: 目标/完成标准" },
        steps: { type: "array", items: { type: "string" }, description: "add: 步骤清单,一次性拆到原子(不可再拆的小步)" },
        when: { type: "string", enum: ["now", "later"], description: "add 必填: now=立刻做(成为进行中, 原进行中带进度回排队) | later=排队" },
        project: { type: "string", description: "add: 显式指定项目名/别名; list: 只列该项目" },
        to: { type: "string", description: "move: 目标项目名/别名 或 none(无项目); list: all=含归档" },
        id: ID,
        stepDone: { type: "integer", description: "step: 划掉第 N 步" },
        priority: { type: "integer", description: "add: 1-9, 大的先做(默认 1)" },
        learned: { type: "string", description: "done/step 归档: 本任务学到的、以后会用到的一句话, 没有就不填" },
        outcome: { type: "string", description: "done/step 归档: 结果一句话(≤60 字)" },
      },
    },
    execute: (a) => TL.executeTaskAction(a, () => {}),
  },
  {
    name: "retain",
    description: "把一条以后会用得到的事实/偏好/决策写入记忆库(免审, 直接生效)。只记将来会被用到的(环境/口径/决策/偏好), 不记过程细节; 重复或包含关系自动去重不新建。content 一句话; tags 可选; scope 默认当前项目, 'global' 为全局。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["content"],
      properties: {
        content: { type: "string", description: "事实一句话" },
        tags: { type: "string", description: "标签, 逗号分隔: preference|env|entity|decision" },
        scope: { type: "string", description: "默认当前项目 slug; 'global' 为全局" },
        valid_until: { type: "string", description: "时效到期时间, ISO 8601; 到期自动退出装载" },
      },
    },
    execute: (a) => {
      const scope = String(a.scope ?? "").trim() || slug;
      const r = DB.retainFact(String(a.content ?? ""), a.tags ?? null, scope, a.valid_until ?? null);
      return r.status === "created" ? `已记住 (${scope})` : "已有相近记忆, 已强化, 未新建";
    },
  },
  {
    name: "recall",
    description: "找东西的唯一入口, 五类一起查: 会话(交接摘要+改过的文件, 给会话文件路径) / 任务 / 日记 / 记忆 facts / 教训。凡「上次/之前/说过/在哪/谁让你」类问题必须先调本工具, 禁止扫目录或翻会话目录。",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", description: "关键词; 多个词用空格分开" } } },
    execute: (a) => searchAll(String(a.query ?? ""), { scope: slug, cwd }),
  },
  {
    name: "forget",
    description: "撤下一条记忆或教训(用户说「这条不对」「别再提 X」时用; 归档不物理删除)。传 id(f:… 事实)或 title 关键词(匹配教训标题)。",
    inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string", description: "事实 id, 如 f:20261121..." }, title: { type: "string", description: "教训标题关键词" } } },
    execute: (a) => {
      if (a.id) return DB.archiveFact(String(a.id)) ? `已归档记忆 ${a.id}` : `Error: 无 active 事实 ${a.id}`;
      if (a.title) {
        const l = searchLessons(String(a.title)).find((x) => x.status === "active" && (x.scope === "global" || x.scope === slug));
        if (!l) return `Error: 无匹配的生效教训「${a.title}」`;
        rejectLesson(l.id, "用户一句话否决");
        return `已撤下教训「${l.title}」, 30 天内不再自动加回`;
      }
      return "Error: id 或 title 必填";
    },
  },
  {
    name: "resolve",
    description: "裁决冲突记忆: 两条事实矛盾并存时选定保留哪条; 被选条生效, 同源冲突条归档。",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "保留的事实 id" } } },
    execute: (a) => { const r = DB.resolveConflict(String(a.id)); return "error" in r ? `Error: ${r.error}` : `已裁决, 共处理 ${r.resolved} 条`; },
  },
  {
    name: "diary",
    description: "工作日记: 只要是干活了都记(含不值得登台账的简单任务)。一个工作单元一条, 同 task_id 或同会话 30min 内同项目标题相似自动合并。action: add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id, ids) | list(days?,project?)",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "update", "merge", "list"], description: "add 默认" },
        text: { type: "string", description: "add/update: 一句话概括做了什么(≤80字)" },
        outcome: { type: "string", description: "add/update: 结果/结论(≤60字)" },
        minutes: { type: "integer", description: "add/update: 工时(分钟, 可选)" },
        project: { type: "string", description: "add: 项目名/别名" },
        id: { type: "integer", description: "update/merge: 目标条目 id" },
        ids: { type: "array", items: { type: "integer" }, description: "merge: 并入 id 的条目" },
        days: { type: "integer", description: "list: 近 N 天(默认 3)" },
      },
    },
    execute: (a) => TL.diaryAction(a, slug),
  },
  {
    name: "memorize-lesson",
    description: "被用户纠正、或发现自己反复犯同一类错时, 当场起草一条教训: 过门禁即生效(无需任何人审批), 下次命中自动注入。行为准则类(没有可匹配的命令词)会自动常驻每轮提醒。keywords=能匹配 bash 命令/文件路径的 2-4 个词(给不出就不填)。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["title", "advice"],
      properties: {
        title: { type: "string", description: "教训标题(一句话, 如 'sed -i 脚本改文件')" },
        advice: { type: "string", description: "可执行指令, ≤3 行" },
        severity: { type: "string", enum: ["low", "medium", "high"], description: "low|medium|high(agent 起草上限 high)" },
        keywords: { type: "array", items: { type: "string" }, description: "触发关键词数组; 避免裸词 write/cp/ssh" },
        resident: { type: "boolean", description: "true=每轮常驻提醒(用户说「以后每次都提醒」时)" },
      },
    },
    execute: (a) => {
      const r = DB.insertLessonDraft(String(a.title).slice(0, 80), String(a.advice), String(a.severity ?? "medium"), slug, DB.buildDetectorJson(a.keywords), a.resident ? "correction" : "advisor");
      return r.ok ? `已记下并生效: ${a.title}` : `未写入: ${r.reason}`;
    },
  },
];

// ---------- 裸 JSON-RPC stdio 逐行帧 ----------
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
async function handleMessage(msg) {
  if (!msg || msg.id == null) return;
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "carliber-memory", version: "5.0.0" } } });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    } else if (method === "tools/call") {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) { send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: 未知工具 ${params?.name}` }], isError: true } }); return; }
      try {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(await tool.execute(params.arguments ?? {})) }] } });
      } catch (e) {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${(e && e.message) || e}` }], isError: true } });
      }
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (e) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: String((e && e.message) || e) } });
  }
}
const rl = createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on("line", (line) => { if (!line.trim()) return; let msg; try { msg = JSON.parse(line); } catch { return; } chain = chain.then(() => handleMessage(msg)).catch((e) => console.error(`[carliber-memory] ${e?.message ?? e}`)); });
rl.on("close", () => process.exit(0));
