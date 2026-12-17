/**
 * tools.js — 7 个工具的 DSH 注册(pi registerTool 移植)
 * DSH 工具契约: parameters=受控 JSON Schema 子集; output.schema 校验返回值; render 产出模型可见 text
 */
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import { bind, getSt, settleTaskFacts } from "./state.js";

const OUT_TEXT = {
  schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
};

export function registerTools(ctx) {
  // ---- task 台账(M7: 单一进行中 + 排队分诊 + 显式接手) ----
  ctx.tools.register({
    name: "task",
    description:
      "项目任务台账(跨会话持久; 任务属于项目, 不随会话绑定)。每项目进行中最多 1 个, 其余排队。任务=checklist:建任务时步骤一次性生成,接手后逐步划掉,全部划完自动归档。action: add(title,goal,steps,when) 新建并分诊, when 必填: now=立刻做(成为进行中并由本会话接手, 原进行中任务带进度回排队) | later=排队; 分诊口径: 用户要求插队/紧急/先做这个→now, 其余→later, 拿不准→later 并说明 | continue(id) 本会话接手(进行中任务直接接手; 排队任务仅在项目无进行中时接手并启动) — 未接手不能划步 | step(id,stepDone) 划掉第 n 步 | update(id,title,goal) | done(id) 完成归档(须进行中且步骤全划完) | cancel(id 或 id 数组) 作废未归档任务(留档, 可批量清陈账) | list",
    parameters: {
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
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      const text = TL.executeTaskAction(args, () => {}, (t) => settleTaskFacts(st, t));
      return { text };
    },
  });

  // ---- retain / recall / forget / resolve / diary / memorize-lesson ----
  ctx.tools.register({
    name: "retain",
    description: "把事实/偏好/决策写入记忆库(免审, 直接生效)。content 一句话; tags 可选(preference|env|entity|decision); scope 默认当前项目, 填 'global' 为全局; valid_until 可选(ISO 时间, 到期自动退出装载)。重复/包含关系的内容自动去重(recall++)不新建。",
    parameters: {
      type: "object", additionalProperties: false, required: ["content"],
      properties: {
        content: { type: "string", description: "事实一句话" },
        tags: { type: "string", description: "标签, 逗号分隔" },
        scope: { type: "string", description: "默认当前项目 slug; 'global' 为全局" },
        valid_until: { type: "string", description: "时效到期时间, ISO 8601" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      const scope = args.scope?.trim() || st?.slug;
      if (!scope) return { text: "Error: 会话未初始化, 无 scope" };
      const r = DB.retainFact(args.content, args.tags ?? null, scope, args.valid_until ?? null);
      return { text: r.status === "created" ? `已记住 [${r.id}] (${scope})` : `已有相近事实 [${r.id}], 已强化(recall++), 未新建` };
    },
  });

  ctx.tools.register({
    name: "recall",
    description: "按关键词查记忆库事实(子串匹配, 当前项目+全局, 含已归档)。",
    parameters: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", description: "关键词" } } },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      const list = DB.searchFacts(args.query).filter((f) => f.scope === "global" || f.scope === st?.slug);
      const text = list.length
        ? list.map((f) => `[${f.id}] ${f.scope === "global" ? "(全局) " : ""}${f.content}${f.status !== "active" ? ` {${f.status}}` : ""}`).join("\n")
        : `无匹配事实(${args.query})`;
      return { text };
    },
  });

  ctx.tools.register({
    name: "forget",
    description: "归档一条事实(退出装载, 不物理删除, 可查)。",
    parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "事实 id, 如 f:20261121..." } } },
    output: OUT_TEXT,
    async execute(args) {
      const ok = DB.archiveFact(args.id);
      return { text: ok ? `已归档 ${args.id}` : `Error: 无 active 事实 ${args.id}` };
    },
  });

  ctx.tools.register({
    name: "resolve",
    description: "裁决冲突事实: 两条 facts 矛盾并存(conflict 状态)时, 用本工具选定保留哪条; 被选条→active, 其余同源冲突条→archived。先 /memory resolve 看冲突清单。",
    parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "保留的 conflict 事实 id" } } },
    output: OUT_TEXT,
    async execute(args) {
      const r = DB.resolveConflict(args.id);
      return { text: "error" in r ? `Error: ${r.error}` : `已裁决: ${args.id} 生效, 共处理 ${r.resolved} 条` };
    },
  });

  ctx.tools.register({
    name: "diary",
    description: "非任务类工作收尾时记一行流水(排查/咨询/演示/分析等无台账场景); 装载段会展示近 3 天流水供后续会话恢复上下文。任务类工作用 task 台账自动记, 勿用本工具。",
    parameters: {
      type: "object", additionalProperties: false, required: ["text"],
      properties: { text: { type: "string", description: "一句话概括做了什么(≤60字)" }, outcome: { type: "string", description: "可选: 结果/结论(≤40字)" } },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      if (!st?.slug) return { text: "Error: 会话未初始化" };
      DB.writeDiary(null, st.slug, args.text.slice(0, 80), args.outcome?.slice(0, 60) ?? null, "manual");
      return { text: `已记流水: ${args.text.slice(0, 60)}` };
    },
  });

  ctx.tools.register({
    name: "memorize-lesson",
    description: "起草教训入库(lessons-v5)。user_initiated=true(用户当场令写)→免门禁直接 active;默认 false(agent 自纠)→过门禁(正则可编译/非裸泛词/advice≤3 行/查重, 拒则不落库并返回原因)→分流: high 或无 keywords→pending 人审, 其余直接 active。keywords=2-4 个触发关键词(词面匹配 bash 命令/文件路径, 避免裸词 write/cp/ssh)。",
    parameters: {
      type: "object", additionalProperties: false, required: ["title", "advice"],
      properties: {
        title: { type: "string", description: "教训标题(一句话, 如 'sed -i 脚本改文件')" },
        advice: { type: "string", description: "可执行指令, ≤3 行" },
        severity: { type: "string", enum: ["low", "medium", "high"], description: "low|medium|high(agent 起草上限 high)" },
        keywords: { type: "array", items: { type: "string" }, description: "触发关键词数组, 如 ['svn delete','生产库']" },
        user_initiated: { type: "boolean", description: "用户当场明示令写教训时 true,直接 active" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      if (!st?.slug) return { text: "Error: 会话未初始化" };
      const r = DB.insertLessonDraft(args.title.slice(0, 80), args.advice, args.severity ?? "medium", st.slug, DB.buildDetectorJson(args.keywords), args.user_initiated ? "user" : "advisor");
      if (!r.ok) return { text: `起草被门禁拒绝(未落库): ${r.reason}\n请修正后重试(精确化 keywords / advice ≤3 行 / 检查重复)` };
      return { text: r.status === "active"
        ? `已写入教训 ${r.id}(active, 直接生效): ${args.title}`
        : `已起草教训 ${r.id}(pending 待审批): ${args.title}\n审批: /memory lessons --pending 查看, /memory approve ${r.id}` };
    },
  });
}
