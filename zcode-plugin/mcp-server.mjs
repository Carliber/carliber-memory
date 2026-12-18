#!/usr/bin/env node
/**
 * zcode-plugin/mcp-server.mjs — 通用 MCP 接入层(v7): 裸 JSON-RPC stdio, 8 工具(逻辑全在 extension/core)
 * 用法: node mcp-server.mjs (cwd 作为项目上下文; 台账 key=zcode:<cwd hash>)
 */
import { createInterface } from "node:readline";
import { resolveScope, projectAction } from "../extension/core/scope.ts";
import { zcodeSessionKey } from "../extension/core/paths.ts";
import { metaGet } from "../extension/core/store.ts";
import { ensureSession } from "../extension/core/handoff.ts";
import { searchAll } from "../extension/core/recall.ts";
import { archiveFact, diaryAction, resolveConflict, retainFact, searchFacts } from "../extension/core/facts.ts";
import { getLesson, insertLesson, rejectLesson, searchLessons } from "../extension/core/lessons.ts";
import { executeTaskAction } from "../extension/core/tasks.ts";

const cwd = process.cwd();
const sc = resolveScope(cwd);
const slug = sc.scope;
const key = zcodeSessionKey(cwd);
try { ensureSession(key, cwd); } catch { /* 忽略 */ }

const TOOLS = [
  {
    name: "task",
    description: "项目任务台账(跨会话持久; 项目→任务两层)。每项目进行中最多 1 个, 其余排队(按 priority 降序)。action: add(title,goal,steps,when,project?,priority?) | continue(id) | step(id,stepDone) | update(id,title,goal) | move(id,to) | done(id,learned?,outcome?) | cancel(id 或数组) | list(project?)",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "continue", "step", "update", "move", "done", "cancel", "list"] },
        title: { type: "string" }, goal: { type: "string" }, steps: { type: "array", items: { type: "string" } },
        when: { type: "string", enum: ["now", "later"] }, project: { type: "string" }, to: { type: "string" },
        id: { anyOf: [{ type: "integer" }, { type: "array", items: { type: "integer" } }] },
        stepDone: { type: "integer" }, priority: { type: "integer" }, learned: { type: "string" }, outcome: { type: "string" },
      },
    },
    execute: (a) => executeTaskAction(a, { key, cwd }),
  },
  {
    name: "project",
    description: "项目台账。用户告知项目名/中文名/描述/别名时立即 update。action: get(name?) | list | update(name, names?, description?, kind?, repo?, paths?) | add(...) | rm(name); names=逗号分隔的所有名称(全量替换, 等权)",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["get", "list", "update", "add", "rm"] },
        name: { type: "string" }, names: { type: "string" }, description: { type: "string" },
        kind: { type: "string", enum: ["work", "personal", "infra", "misc"] },
        paths: { type: "string" }, repo: { type: "string" },
      },
    },
    execute: (a) => projectAction(a, { cwd, scope: slug }),
  },
  {
    name: "retain",
    description: "把一条以后会用得到的事实/偏好/决策写入记忆库(免审, 直接生效)。重复或包含关系自动去重不新建。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["content"],
      properties: { content: { type: "string" }, tags: { type: "string" }, scope: { type: "string" }, valid_until: { type: "string" } },
    },
    execute: (a) => {
      const scope = String(a.scope ?? "").trim() || slug;
      const r = retainFact(String(a.content ?? ""), a.tags ?? null, scope, a.valid_until ?? null);
      return r.status === "created" ? `已记住 ${r.id} (${scope})` : `已有相近记忆 ${r.id}, 已强化, 未新建`;
    },
  },
  {
    name: "recall",
    description: "找东西的唯一入口, 七类一起查: 会话 / 任务 / 日记 / 记忆 facts / 教训 / 项目 / 对话原文(messages 全文)。凡「上次/之前/说过/在哪/谁让你」类问题必须先调本工具, 禁止扫目录或翻会话目录。architecture/设计/重写后 也先 recall。",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string" } } },
    execute: (a) => searchAll(String(a.query ?? ""), { scope: slug }),
  },
  {
    name: "forget",
    description: "撤下一条记忆或教训(归档不物理删除)。传 id(f:… 事实)、content 关键词或 title 关键词(匹配教训)。",
    inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string" }, content: { type: "string" }, title: { type: "string" } } },
    execute: (a) => {
      if (a.id) return archiveFact(String(a.id)) ? `已归档记忆 ${a.id}` : `Error: 无 active 事实 ${a.id}`;
      if (a.content) {
        const hits = searchFacts(String(a.content)).filter((f) => f.status === "active" && (f.scope === "global" || f.scope === slug));
        if (!hits.length) return `Error: 无匹配的生效事实「${a.content}」`;
        if (hits.length > 1) return `命中 ${hits.length} 条, 给精确关键词或直接传 id:\n${hits.map((f) => `- [${f.id}] ${f.content}`).join("\n")}`;
        archiveFact(hits[0].id);
        return `已归档记忆 ${hits[0].id} ${hits[0].content}`;
      }
      if (a.title) {
        const l = searchLessons(String(a.title)).find((x) => x.status === "active" && (x.scope === "global" || x.scope === slug));
        if (!l) return `Error: 无匹配的生效教训「${a.title}」`;
        rejectLesson(l.id, "用户一句话否决");
        return `已撤下教训「${l.title}」, 30 天内不再自动加回`;
      }
      return "Error: id、content 或 title 必填";
    },
  },
  {
    name: "resolve",
    description: "裁决冲突记忆: 两条事实矛盾并存时选定保留哪条; 被选条生效, 同组对立条归档。",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    execute: (a) => { const r = resolveConflict(String(a.id)); return "error" in r ? `Error: ${r.error}` : `已裁决, 共处理 ${r.resolved} 条`; },
  },
  {
    name: "diary",
    description: "工作日记(一个工作单元一条; 同会话 30min 内同项目标题相似自动合并)。action: add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id, ids) | list(days?,project?)",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "update", "merge", "list"] },
        text: { type: "string" }, outcome: { type: "string" }, minutes: { type: "integer" },
        project: { type: "string" }, id: { type: "integer" }, ids: { type: "array", items: { type: "integer" } }, days: { type: "integer" },
      },
    },
    execute: (a) => diaryAction(a, { key, projectId: sc.projectId }),
  },
  {
    name: "memorize-lesson",
    description: "被用户纠正、或发现自己反复犯同一类错时, 当场起草一条教训: 过门禁即生效(无需任何人审批), 下次命中自动注入。只有用户说了「以后每次都提醒」才传 resident=true 常驻每轮; 无命令词不是常驻理由(语义通道按相关度命中)。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["title", "advice"],
      properties: {
        title: { type: "string" }, advice: { type: "string" },
        severity: { type: "string", enum: ["low", "medium", "high"] },
        keywords: { type: "array", items: { type: "string" } }, resident: { type: "boolean" },
      },
    },
    execute: (a) => {
      const lastUser = metaGet(`zcode_lastuser:${key}`) ?? undefined;
      const corr = metaGet(`zcode_corr:${key}`) === "1";
      const r = insertLesson({
        title: String(a.title), advice: String(a.advice), severity: String(a.severity ?? "medium"),
        keywords: a.keywords, resident: a.resident === true, scope: slug,
        origin: a.resident || corr ? "correction" : "agent", lastUserMessage: lastUser,
      });
      if (!r.ok) {
        const dup = r.dupOf ? getLesson(r.dupOf) : undefined;
        return `未写入: ${r.reason}${dup ? `(已有「${dup.title}」)` : ""}`;
      }
      return `已记下并生效: ${a.title}`;
    },
  },
];

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
async function handleMessage(msg) {
  if (!msg || msg.id == null) return;
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "carliber-memory", version: "7.0.0" } } });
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
