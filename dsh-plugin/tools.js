/**
 * dsh-plugin/tools.js — 10 工具 DSH 注册(v7; 参数=JSON Schema 子集, 逻辑全在 core)
 */
import { resolveScope, projectAction } from "../extension/core/scope.ts";
import { searchAll } from "../extension/core/recall.ts";
import { archiveFact, diaryAction, resolveConflict, retainFact, searchFacts } from "../extension/core/facts.ts";
import { insertLesson, getLesson, rejectLesson, searchLessons } from "../extension/core/lessons.ts";
import { executeTaskAction } from "../extension/core/tasks.ts";
import { addContextNote, listContextNotes, removeContextNote, clearContextNotes } from "../extension/core/context.ts";
import { getSt } from "./state.js";

const OUT_TEXT = {
  schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
};
const ID = { anyOf: [{ type: "integer" }, { type: "array", items: { type: "integer" } }], description: "任务 ID(T 后的数字); cancel 可传数组" };

export function registerTools(ctx) {
  ctx.tools.register({
    name: "task",
    description: "项目任务台账(跨会话持久; 项目→任务两层)。强制: 动手干活前必须先 add 注册(非问答类工作必须挂任务; 临时/无归属任务不传 project, 无项目任务合法)。每项目进行中最多 1 个, 其余排队(按 priority 降序)。任务=checklist。action: add(title,goal,steps,when,project?,priority?) | continue(id) | step(id,stepDone) | update(id,title,goal) | move(id,to) | done(id,learned?,outcome?) | cancel(id 或数组) | list(project?)",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "continue", "step", "update", "move", "done", "cancel", "list"] },
        title: { type: "string" }, goal: { type: "string" },
        steps: { type: "array", items: { type: "string" } },
        when: { type: "string", enum: ["now", "later"] },
        project: { type: "string" }, to: { type: "string" }, id: ID,
        stepDone: { type: "integer" }, priority: { type: "integer" },
        learned: { type: "string" }, outcome: { type: "string" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      const key = st?.key ?? "ephemeral";
      const cwd = st?.cwd ?? process.cwd();
      return { text: executeTaskAction(args, { key, cwd, writerModel: st?.currentModel }) };
    },
  });

  ctx.tools.register({
    name: "project",
    description: "项目台账。用户告知项目名/中文名/描述/别名时立即 update。action: get(name?) | list | update(name, names?, description?, kind?, repo?, paths?) | add(...) | rm(name); names=逗号分隔的所有名称(全量替换, 等权)",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["get", "list", "update", "add", "rm"] },
        name: { type: "string" }, names: { type: "string" }, description: { type: "string" },
        kind: { type: "string", enum: ["work", "personal", "infra", "misc"] },
        paths: { type: "string" }, repo: { type: "string" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      const cwd = st?.cwd ?? process.cwd();
      return { text: projectAction(args, { cwd, scope: st?.scope }) };
    },
  });

  ctx.tools.register({
    name: "retain",
    description: "把一条以后会用得到的事实/偏好/决策写入记忆库(免审, 直接生效)。重复或包含关系自动去重不新建。content 一句话; tags 可选; scope 默认当前项目, 'global' 为全局。两维分档: ①scope(项目/全局); ②inject: 'always'=主动注入(常驻装载段) | 默认仅召回。",
    parameters: {
      type: "object", additionalProperties: false, required: ["content"],
      properties: {
        content: { type: "string" }, tags: { type: "string" },
        scope: { type: "string" }, inject: { type: "string", enum: ["always", "recall"] },
        valid_until: { type: "string" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      const scope = String(args.scope ?? "").trim() || st?.scope || "none";
      const inject = args.inject === "always" || args.inject === "recall" ? args.inject : undefined;
      const r = retainFact(String(args.content ?? ""), args.tags ?? null, scope, args.valid_until ?? null, inject, st?.currentModel);
      return { text: r.status === "created" ? `已记住 ${r.id} (${scope}${inject === "always" ? ", 主动注入" : ""})` : `已有相近记忆 ${r.id}, 已强化, 未新建` };
    },
  });

  ctx.tools.register({
    name: "recall",
    description: "找东西的唯一入口, 七类一起查: 会话 / 任务 / 日记 / 记忆 facts / 教训 / 项目 / 对话原文(messages 全文)。凡「上次/之前/说过/在哪/谁让你」类问题必须先调本工具, 禁止扫目录或翻会话目录。architecture/设计/重写后 也先 recall。",
    parameters: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", description: "关键词; 多个词空格分开" } } },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      return { text: searchAll(String(args.query ?? ""), { scope: st?.scope ?? "none" }) };
    },
  });

  ctx.tools.register({
    name: "forget",
    description: "撤下一条记忆或教训(归档不物理删除)。传 id(f:… 事实)、content 关键词(模糊匹配事实内容)或 title 关键词(匹配教训标题)。",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { id: { type: "string" }, content: { type: "string" }, title: { type: "string" } },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      const scope = st?.scope ?? "none";
      if (args.id) return { text: archiveFact(String(args.id)) ? `已归档记忆 ${args.id}` : `Error: 无 active 事实 ${args.id}` };
      if (args.content) {
        const hits = searchFacts(String(args.content)).filter((f) => f.status === "active" && (f.scope === "global" || f.scope === scope));
        if (!hits.length) return { text: `Error: 无匹配的生效事实「${args.content}」` };
        if (hits.length > 1) return { text: `命中 ${hits.length} 条, 给精确关键词或直接传 id:\n${hits.map((f) => `- [${f.id}] ${f.content}`).join("\n")}` };
        archiveFact(hits[0].id);
        return { text: `已归档记忆 ${hits[0].id} ${hits[0].content}` };
      }
      if (args.title) {
        const l = searchLessons(String(args.title)).find((x) => x.status === "active" && (x.scope === "global" || x.scope === scope));
        if (!l) return { text: `Error: 无匹配的生效教训「${args.title}」` };
        rejectLesson(l.id, "用户一句话否决");
        return { text: `已撤下教训「${l.title}」, 30 天内不再自动加回` };
      }
      return { text: "Error: id、content 或 title 必填" };
    },
  });

  ctx.tools.register({
    name: "resolve",
    description: "裁决冲突记忆: 两条事实矛盾并存时选定保留哪条; 被选条生效, 同组对立条归档。",
    parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    output: OUT_TEXT,
    async execute(args) {
      const r = resolveConflict(String(args.id));
      return { text: "error" in r ? `Error: ${r.error}` : `已裁决, 共处理 ${r.resolved} 条` };
    },
  });

  ctx.tools.register({
    name: "diary",
    description: "工作日记(一个工作单元一条; 同会话 30min 内同项目标题相似自动合并)。action: add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id, ids) | list(days?,project?)",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "update", "merge", "list"] },
        text: { type: "string" }, outcome: { type: "string" }, minutes: { type: "integer" },
        project: { type: "string" }, id: { type: "integer" }, ids: { type: "array", items: { type: "integer" } }, days: { type: "integer" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      const cwd = st?.cwd ?? process.cwd();
      return { text: diaryAction(args, { key: st?.key ?? "ephemeral", projectId: resolveScope(cwd).projectId, writerModel: st?.currentModel }) };
    },
  });

  ctx.tools.register({
    name: "memorize-lesson",
    description: "被用户纠正、或发现自己反复犯同一类错时, 当场起草一条教训: 过门禁即生效(无需任何人审批), 下次命中自动注入。只有用户说了「以后每次都提醒」才传 resident=true 常驻每轮; 无命令词不是常驻理由(语义通道按相关度命中)。keywords=能匹配 bash 命令/文件路径的 2-4 个词(给不出就不填)。",
    parameters: {
      type: "object", additionalProperties: false, required: ["title", "advice"],
      properties: {
        title: { type: "string" }, advice: { type: "string" },
        severity: { type: "string", enum: ["low", "medium", "high"] },
        keywords: { type: "array", items: { type: "string" } },
        resident: { type: "boolean" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      if (!st) return { text: "Error: 会话未初始化" };
      const origin = args.resident || st.ss?.correctionThisRun ? "correction" : "agent";
      const r = insertLesson({
        title: String(args.title), advice: String(args.advice), severity: String(args.severity ?? "medium"),
        keywords: args.keywords, resident: args.resident === true, scope: st.scope, origin,
        lastUserMessage: st.ss?.lastUserMessage, writerModel: st?.currentModel,
      });
      if (!r.ok) {
        const dup = r.dupOf ? getLesson(r.dupOf) : undefined;
        return { text: `未写入: ${r.reason}${dup ? `(已有「${dup.title}」)` : ""}` };
      }
      return { text: `已记下并生效: ${args.title}` };
    },
  });

  ctx.tools.register({
    name: "context_note",
    description: "保存/管理当前会话「重要内容」原文, 独立外存, 上下文压缩后自动注入回模型, 不依赖摘要; 压缩后必须保留的细节都该存: 精确路径:行号、用户原话/硬约束、关键决策及理由、未完成下一步、验证基线数字、环境坐标; 随做随存, 不要等压缩前才存; action: add(text) | list | remove(id) | clear",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "list", "remove", "clear"] },
        text: { type: "string" },
        id: { type: "string" },
      },
    },
    output: OUT_TEXT,
    async execute(args, exec) {
      const st = getSt(exec?.agent);
      const key = st?.key ?? "ephemeral";
      const cwd = st?.cwd ?? process.cwd();
      const scope = st?.scope ?? "none";
      try {
        if (args.action === "add") {
          const r = addContextNote({ text: String(args.text ?? ""), sessionKey: key, cwd, scope });
          if (!r.ok) return { text: `Error: ${r.error}` };
          const n = listContextNotes(key).length;
          return { text: r.deduped ? `相同内容已存在, 未新建 (${r.note.id}), 本会话共 ${n} 条` : `已保存重要内容 (${r.note.id}), 本会话共 ${n} 条; 压缩完成后会自动注入回上下文` };
        }
        if (args.action === "list") {
          const notes = listContextNotes(key);
          return { text: notes.length ? notes.map((n, i) => `${i + 1}. (${n.id}) ${n.text}`).join("\n") : "本会话暂无已保存的重要内容。" };
        }
        if (args.action === "remove") {
          const id = String(args.id ?? "").trim();
          if (!id) return { text: "Error: 需要 id" };
          return { text: removeContextNote(id, key) ? `已删除 ${id}` : `未找到 ${id}` };
        }
        return { text: `已清空本会话重要内容 (${clearContextNotes(key)} 条)` };
      } catch (err) {
        return { text: `Error: ${err?.message ?? err}` };
      }
    },
  });

  ctx.tools.register({
    name: "context_compact",
    description: "由你自己决定何时压缩当前会话上下文; 调用后本轮结束会在轮间自动压缩(不打断当前任务, 无需用户操作); 摘要由当前宿主原生摘要完成; 压缩完成后你用 context_note 保存的重要内容会自动注入回上下文; 要保留的细节先 context_note add 再调用本工具; 三档递进(绝对 tokens, 装载段预算行会动态报档): 过 200k 开始准备(规划收口点, 关键细节先存档), 过 350k 软上限(最好不超过, 找自然断点压缩), 超 500k 硬警告(立即压缩)",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { instructions: { type: "string" } },
    },
    output: OUT_TEXT,
    async execute(_args, exec) {
      const st = getSt(exec?.agent);
      if (!st) return { text: "Error: 会话未初始化" };
      if (st.ss?.compacting) return { text: "压缩正在进行中, 无需重复调用。" };
      st.pendingCompact = true;
      return { text: "已安排轮间压缩: 本轮结束后自动执行, 不打断当前工作; 压缩完成后你保存的重要内容会自动注入回上下文。" };
    },
  });
}
