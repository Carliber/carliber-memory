/**
 * tools.js — 7 个工具的 DSH 注册(pi registerTool 同源签名; 设计 v5 §10.1)
 * DSH 工具契约: parameters=受控 JSON Schema 子集; output.schema 校验返回值; render 产出模型可见 text
 */
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import { searchAll } from "../extension/recall.ts";
import { searchLessons, rejectLesson } from "../extension/store.ts";
import { bind } from "./state.js";

const OUT_TEXT = {
  schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
};
const ID = { anyOf: [{ type: "integer" }, { type: "array", items: { type: "integer" } }], description: "任务 ID(T 后的数字); cancel 可传数组批量作废, 其余动作仅单个" };

export function registerTools(ctx) {
  ctx.tools.register({
    name: "task",
    description:
      "项目任务台账(跨会话持久; 项目→任务两层, 任务记哪些会话做过)。每项目进行中最多 1 个, 其余排队(按 priority 降序)。任务=checklist:建任务时步骤一次性生成,接手后逐步划掉,全部划完自动归档。action: add(title,goal,steps,when,project?,priority?) | continue(id) 本会话接手 | step(id,stepDone) | update(id,title,goal) | move(id,to) 改归属 | done(id,learned?,outcome?) learned=本任务学到的可长期记住的一句话 | cancel(id 或数组) | list(project?,all?)",
    parameters: {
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
    output: OUT_TEXT,
    async execute(args, exec) {
      bind(exec.agent);
      return { text: TL.executeTaskAction(args, () => {}) };
    },
  });

  ctx.tools.register({
    name: "retain",
    description: "把一条以后会用得到的事实/偏好/决策写入记忆库(免审, 直接生效)。只记将来会被用到的(环境/口径/决策/偏好), 不记过程细节; 重复或包含关系自动去重不新建。content 一句话; tags 可选; scope 默认当前项目, 'global' 为全局。",
    parameters: {
      type: "object", additionalProperties: false, required: ["content"],
      properties: {
        content: { type: "string", description: "事实一句话" },
        tags: { type: "string", description: "标签, 逗号分隔: preference|env|entity|decision" },
        scope: { type: "string", description: "默认当前项目 slug; 'global' 为全局" },
        valid_until: { type: "string", description: "时效到期时间, ISO 8601; 到期自动退出装载" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      const scope = args.scope?.trim() || st?.slug;
      if (!scope) return { text: "Error: 会话未初始化, 无 scope" };
      const r = DB.retainFact(args.content, args.tags ?? null, scope, args.valid_until ?? null);
      return { text: r.status === "created" ? `已记住 (${scope})` : "已有相近记忆, 已强化, 未新建" };
    },
  });

  ctx.tools.register({
    name: "recall",
    description: "找东西的唯一入口, 五类一起查: 会话(交接摘要+改过的文件, 给会话文件路径) / 任务 / 日记 / 记忆 facts / 教训。凡「上次/之前/说过/在哪/谁让你」类问题必须先调本工具, 禁止扫目录或翻会话目录。",
    parameters: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", description: "关键词; 多个词用空格分开" } } },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      return { text: searchAll(String(args.query ?? ""), { scope: st?.slug ?? "", cwd: st?.cwd ?? "" }) };
    },
  });

  ctx.tools.register({
    name: "forget",
    description: "撤下一条记忆或教训(用户说「这条不对」「别再提 X」时用; 归档不物理删除)。传 id(f:… 事实)或 title 关键词(匹配教训标题)。",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { id: { type: "string", description: "事实 id, 如 f:20261121..." }, title: { type: "string", description: "教训标题关键词" } },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      if (args.id) return { text: DB.archiveFact(String(args.id)) ? `已归档记忆 ${args.id}` : `Error: 无 active 事实 ${args.id}` };
      if (args.title) {
        const l = searchLessons(String(args.title)).find((x) => x.status === "active" && (x.scope === "global" || x.scope === st?.slug));
        if (!l) return { text: `Error: 无匹配的生效教训「${args.title}」` };
        rejectLesson(l.id, "用户一句话否决");
        return { text: `已撤下教训「${l.title}」, 30 天内不再自动加回` };
      }
      return { text: "Error: id 或 title 必填" };
    },
  });

  ctx.tools.register({
    name: "resolve",
    description: "裁决冲突记忆: 两条事实矛盾并存时选定保留哪条; 被选条生效, 同源冲突条归档。用户一句话说了留哪个就调它。",
    parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "保留的事实 id" } } },
    output: OUT_TEXT,
    async execute(args) {
      const r = DB.resolveConflict(String(args.id));
      return { text: "error" in r ? `Error: ${r.error}` : `已裁决, 共处理 ${r.resolved} 条` };
    },
  });

  ctx.tools.register({
    name: "diary",
    description: "工作日记: 只要是干活了都记(含不值得登台账的简单任务)。一个工作单元一条, 同 task_id 或同会话 30min 内同项目标题相似自动合并, 不要每轮对话记一条。action: add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id, ids) 并条 | list(days?,project?)",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "update", "merge", "list"], description: "add 默认" },
        text: { type: "string", description: "add/update: 一句话概括做了什么(≤80字)" },
        outcome: { type: "string", description: "add/update: 结果/结论(≤60字)" },
        minutes: { type: "integer", description: "add/update: 工时(分钟, 可选)" },
        project: { type: "string", description: "add: 项目名/别名; 不填按 cwd 默认项目, 无则无项目" },
        id: { type: "integer", description: "update/merge: 目标条目 id" },
        ids: { type: "array", items: { type: "integer" }, description: "merge: 并入 id 的条目" },
        days: { type: "integer", description: "list: 近 N 天(默认 3)" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      return { text: TL.diaryAction(args, st?.slug ?? "") };
    },
  });

  ctx.tools.register({
    name: "memorize-lesson",
    description: "被用户纠正、或发现自己反复犯同一类错时, 当场起草一条教训: 过门禁即生效(无需任何人审批), 下次命中自动注入; 新生效的教训会在用户下次开口时被告知。行为准则类(没有可匹配的命令词)会自动常驻每轮提醒。keywords=能匹配 bash 命令/文件路径的 2-4 个词(给不出就不填)。",
    parameters: {
      type: "object", additionalProperties: false, required: ["title", "advice"],
      properties: {
        title: { type: "string", description: "教训标题(一句话, 如 'sed -i 脚本改文件')" },
        advice: { type: "string", description: "可执行指令, ≤3 行" },
        severity: { type: "string", enum: ["low", "medium", "high"], description: "low|medium|high(agent 起草上限 high)" },
        keywords: { type: "array", items: { type: "string" }, description: "触发关键词数组, 如 ['svn delete','生产库']; 避免裸词 write/cp/ssh" },
        resident: { type: "boolean", description: "true=每轮常驻提醒(用户说「以后每次都提醒」时)" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = bind(exec.agent);
      if (!st?.slug) return { text: "Error: 会话未初始化" };
      const r = DB.insertLessonDraft(String(args.title).slice(0, 80), String(args.advice), String(args.severity ?? "medium"), st.slug, DB.buildDetectorJson(args.keywords), args.resident ? "correction" : "advisor");
      if (!r.ok) return { text: `未写入: ${r.reason}` };
      st.lastDraftAt = Date.now();
      return { text: `已记下并生效: ${args.title}` };
    },
  });
}
