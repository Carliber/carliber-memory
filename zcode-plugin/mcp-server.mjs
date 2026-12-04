#!/usr/bin/env node
/**
 * mcp-server.mjs — carliber-memory 通用 MCP server(裸 JSON-RPC stdio, 零依赖)
 *
 * 任何 MCP-capable 智能体都能接: ZCode 走插件清单 mcpServers; 其他宿主在各自 MCP 配置里
 * 加同一命令即可(通用接入见 docs/DETAIL.md)。7 工具签名与 pi/DSH 同源(内核直调),
 * 台账 key 项目级 zcode:<slug>; cwd 取启动目录(ZCode 配置 cwd=${ZCODE_PROJECT_DIR})。
 * stdout 只出 JSON-RPC 帧; 日志全走 stderr。
 */
import { basename } from "node:path";
import { createInterface } from "node:readline";
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import { callSettleTask, maybeAutoConsolidate } from "../extension/advisor.ts";

const cwd = process.cwd();
const slug = basename(cwd || "global");
const key = `zcode:${slug}`;
TL.openLedger(cwd, key);
TL.openSession(key);

// ---------- 任务归档沉淀拨号(pi/dsh onArchived 同款, 异步不阻断) ----------
function onArchived(t) {
  void (async () => {
    try {
      let steps = [];
      try { steps = JSON.parse(t.steps ?? "[]").map((s) => s.text); } catch { /* 空步骤 */ }
      const r = await callSettleTask({
        taskTitle: t.title, taskGoal: t.goal, taskSteps: steps, scope: slug,
        activeFacts: DB.factsForLoad(slug).map((f) => ({ id: f.id, content: f.content })),
      });
      for (const c of r.facts.slice(0, 5)) DB.settleFact(c.content, c.tags ?? null, slug, c.action, c.supersedes);
      if (r.outcome) DB.updateDiaryOutcome(`T${t.id}`, r.outcome);
      await maybeAutoConsolidate(slug); // M11: 归档沉淀后顺手检查梳理闸门
    } catch { /* 沉淀失败不阻断归档 */ }
  })();
}

// ---------- 7 工具(inputSchema = pi/DSH parameters 同源) ----------
const TOOLS = [
  {
    name: "task",
    description: "项目任务台账(跨会话持久; 任务属于项目, 不随会话绑定)。每项目进行中最多 1 个, 其余排队。任务=checklist:建任务时步骤一次性生成,接手后逐步划掉,全部划完自动归档。action: add(title,goal,steps,when) 新建并分诊, when 必填: now=立刻做(成为进行中并由本会话接手, 原进行中任务带进度回排队) | later=排队; 分诊口径: 用户要求插队/紧急/先做这个→now, 其余→later, 拿不准→later 并说明 | continue(id) 本会话接手(进行中任务直接接手; 排队任务仅在项目无进行中时接手并启动) — 未接手不能划步 | step(id,stepDone) 划掉第 n 步 | update(id,title,goal) | done(id) 完成归档(须进行中且步骤全划完) | cancel(id 或 id 数组) 作废未归档任务(留档, 可批量清陈账) | list",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "continue", "step", "update", "done", "cancel", "list"], description: "动作" },
        title: { type: "string", description: "add/update: 任务标题" },
        goal: { type: "string", description: "add/update: 目标/完成标准" },
        steps: { type: "array", items: { type: "string" }, description: "add: 步骤清单,一次性拆到原子(不可再拆的小步)" },
        when: { type: "string", enum: ["now", "later"], description: "add 必填: now=立刻做(成为进行中, 原进行中带进度回排队) | later=排队" },
        id: { anyOf: [{ type: "integer" }, { type: "array", items: { type: "integer" } }], description: "任务 ID(T 后的数字); cancel 可传数组批量作废, 其余动作仅单个" },
        stepDone: { type: "integer", description: "step: 划掉第 N 步" },
      },
    },
    execute: (a) => TL.executeTaskAction(a, () => {}, onArchived),
  },
  {
    name: "retain",
    description: "把事实/偏好/决策写入记忆库(免审, 直接生效)。content 一句话; tags 可选(preference|env|entity|decision); scope 默认当前项目, 填 'global' 为全局; valid_until 可选(ISO 时间, 到期自动退出装载)。重复/包含关系的内容自动去重(recall++)不新建。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["content"],
      properties: {
        content: { type: "string", description: "事实一句话" },
        tags: { type: "string", description: "标签, 逗号分隔" },
        scope: { type: "string", description: "默认当前项目 slug; 'global' 为全局" },
        valid_until: { type: "string", description: "时效到期时间, ISO 8601" },
      },
    },
    execute: (a) => {
      const scope = String(a.scope ?? "").trim() || slug;
      const r = DB.retainFact(a.content, a.tags ?? null, scope, a.valid_until ?? null);
      return r.status === "created" ? `已记住 [${r.id}] (${scope})` : `已有相近事实 [${r.id}], 已强化(recall++), 未新建`;
    },
  },
  {
    name: "recall",
    description: "按关键词查记忆库事实(子串匹配, 当前项目+全局, 含已归档)。",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", description: "关键词" } } },
    execute: (a) => {
      const list = DB.searchFacts(a.query).filter((f) => f.scope === "global" || f.scope === slug);
      return list.length
        ? list.map((f) => `[${f.id}] ${f.scope === "global" ? "(全局) " : ""}${f.content}${f.status !== "active" ? ` {${f.status}}` : ""}`).join("\n")
        : `无匹配事实(${a.query})`;
    },
  },
  {
    name: "forget",
    description: "归档一条事实(退出装载, 不物理删除, 可查)。",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "事实 id, 如 f:20261121..." } } },
    execute: (a) => (DB.archiveFact(a.id) ? `已归档 ${a.id}` : `Error: 无 active 事实 ${a.id}`),
  },
  {
    name: "resolve",
    description: "裁决冲突事实: 两条 facts 矛盾并存(conflict 状态)时, 用本工具选定保留哪条; 被选条→active, 其余同源冲突条→archived。冲突清单先 recall 或在 pi/DSH 侧 /memory resolve 查看。",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "保留的 conflict 事实 id" } } },
    execute: (a) => {
      const r = DB.resolveConflict(a.id);
      return "error" in r ? `Error: ${r.error}` : `已裁决: ${a.id} 生效, 共处理 ${r.resolved} 条`;
    },
  },
  {
    name: "diary",
    description: "非任务类工作收尾时记一行流水(排查/咨询/演示/分析等无台账场景); 装载段会展示近 3 天流水供后续会话恢复上下文。任务类工作用 task 台账自动记, 勿用本工具。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["text"],
      properties: { text: { type: "string", description: "一句话概括做了什么(≤60字)" }, outcome: { type: "string", description: "可选: 结果/结论(≤40字)" } },
    },
    execute: (a) => {
      DB.writeDiary(null, slug, String(a.text).slice(0, 80), a.outcome ? String(a.outcome).slice(0, 60) : null, "manual");
      return `已记流水: ${String(a.text).slice(0, 60)}`;
    },
  },
  {
    name: "memorize-lesson",
    description: "被用户纠正/发现自身反复犯错模式时, 当场起草一条教训(→pending 待人工审批)。这是教训库的主动写入口; keywords=2-4 个触发关键词(词面匹配 bash 命令/文件路径)供规则层本地命中。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["title", "advice"],
      properties: {
        title: { type: "string", description: "教训标题(一句话, 如 'sed -i 脚本改文件')" },
        advice: { type: "string", description: "可执行指令, ≤3 行" },
        severity: { type: "string", enum: ["low", "medium", "high"], description: "low|medium|high(agent 起草上限 high)" },
        keywords: { type: "array", items: { type: "string" }, description: "触发关键词数组, 如 ['svn delete','生产库']" },
      },
    },
    execute: (a) => {
      const id = DB.insertLessonDraft(String(a.title).slice(0, 80), a.advice, a.severity ?? "medium", slug, DB.buildDetectorJson(a.keywords));
      return `已起草教训 ${id}(pending 待审批): ${a.title}\n审批: pi/DSH 宿主 /memory lessons --pending 查看, /memory approve ${id}`;
    },
  },
];

// ---------- 裸 JSON-RPC stdio 逐行帧 ----------
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

async function handleMessage(msg) {
  if (!msg || msg.id == null) return; // notification(initialized 等)无响应
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "carliber-memory", version: "1.0.0" },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    } else if (method === "tools/call") {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: 未知工具 ${params?.name}` }], isError: true } });
        return;
      }
      try {
        const text = await tool.execute(params.arguments ?? {});
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(text) }] } });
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
let chain = Promise.resolve(); // 串行处理: 保证响应顺序与 DB 单线程语义
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  chain = chain.then(() => handleMessage(msg)).catch((e) => console.error(`[carliber-memory] ${e?.message ?? e}`));
});
rl.on("close", () => process.exit(0));
