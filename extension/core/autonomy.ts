/**
 * core/autonomy.ts — 自主模式内核: 开关持久化(meta kv) + 「是否继续」问句判定 + 连续链上限
 * 宿主层(index.ts)只接线: 右下角浮层切换、agent_settled 时检测最后一条 assistant 文本注入「继续」。
 * 判定是中文模式匹配近似(误触发代价=一次多余 run), 连续上限兜底防失控。
 * 另含思考语言守护(原 APPEND_SYSTEM.md 合并): 中文思考规则注入 + 英文思考检测。
 */
import { metaGet, metaSet } from "./store.ts";

/** 连续自动继续上限: 达到后不再自动继续, 等用户人工输入(真实输入即清零计数) */
export const AUTONOMY_MAX_CHAIN = 20;

/** 自主注入消息固定前缀: 宿主层以此区分「用户真实输入」与「自主注入」(前者清零计数) */
export const AUTONOMY_TAG = "[自主模式]";

/** 最后一条 assistant 文本是否在问「是否继续」类确认 */
export function isContinueAsk(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (/(是否|要不要|需不需要)\s*(我\s*)?(需要\s*)?(再\s*)?(继续|接着|往下)/.test(t)) return true;
  return /(继续|接着)(下去|做|执行|干|推进)?\s*(吗|么)/.test(t);
}

/** 完成汇报/收尾总结(末尾窗口宽匹配: 宁可 stop 也不让干完活的模型空转) */
function isDoneReport(t: string): boolean {
  return /(完成|改完|办完|做完|收工|交付|全绿|通过|搞定|结束|以上是全部|就到这里)/.test(t.slice(-64));
}

/** 模型自述无活可干(注入后的自觉回复, 防无限推) */
function isIdleDecline(t: string): boolean {
  return /(没有(要做的|待办|别的)工作?|无待办|没有(更多|其他)(要做的|事)|没有需要我做的|无事可做)/.test(t);
}

/** 问句(非继续类): 等拍板/咨询, 留给用户不管 */
function isQuestion(t: string): boolean {
  return /[??]/.test(t) || /(吗|么|呢)[。!??\s]*$/.test(t);
}

export type AutoDecision = "ask" | "idle" | "stop";
/**
 * 空闲 run 的自主决策:
 * ask  = 模型在问「是否继续」→ 注入继续
 * idle = 零工具且非问句非完成汇报(光说不练/陈述性停下) → 注入开始干活
 * stop = 完成汇报 / 自述无活 / 等拍板问题 / 有工具干完活收尾 → 留给用户
 */
export function autoContinueDecision(text: string, zeroTools: boolean): AutoDecision {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return "stop";
  if (isContinueAsk(t)) return "ask";
  if (isDoneReport(t) || isIdleDecline(t)) return "stop";
  if (isQuestion(t)) return "stop";
  if (zeroTools) return "idle";
  return "stop";
}

/** 自主注入的消息文本: 明确告知无需再确认, 防模型再次停下反问 */
export function autonomyPrompt(kind: "ask" | "idle"): string {
  const tail = "如果你确实没有待办工作了, 如实回复即可, 不要编造工作; 真正需要用户拍板的问题照常提出。";
  return kind === "ask"
    ? `${AUTONOMY_TAG} 继续, 无需再询问确认。${tail}`
    : `${AUTONOMY_TAG} 继续: 直接动手执行上述内容(需要就用工具做), 不要停下等确认。${tail}`;
}

/** 中文思考规则(原 ~/.pi/agent/APPEND_SYSTEM.md 合并入本扩展) */
export const THINK_ZH_RULE = "思考过程必须全程使用简体中文,技术名词/代码/命令可保留原文。";

/** 注入段: 规则常驻; remindEnglish=上轮检测到英文思考, 追加一次性提醒 */
export function buildThinkLangSection(remindEnglish: boolean): string {
  return remindEnglish ? `${THINK_ZH_RULE}\n检测到上轮思考为英文: 思考请全程使用简体中文,技术名词/代码/命令可保留原文。` : THINK_ZH_RULE;
}

/** assistant 思考文本是否基本是英文: 几乎无中文(cjk<8)且英文叙述够长(≥80 字母); 短片段不判(思考里代码/名词引用是常态) */
export function isMostlyEnglish(text: string): boolean {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return cjk < 8 && latin >= 80;
}

/** 压缩恢复注入文案: 有进行中任务时给模型续跑锚(任务号/标题/进度/当前步骤), 防压缩完停在摘要上罢工 */
export function compactResumePrompt(t: { id: number; title: string; steps: Array<{ text: string; done: boolean }> }): string {
  const total = t.steps.length;
  const done = t.steps.filter((s) => s.done).length;
  const cur = t.steps.find((s) => !s.done);
  return `[压缩恢复] 上下文已压缩, 压缩前的工作未完成, 继续执行: T${t.id} ${t.title} [${done}/${total}]${cur ? ` — 当前步骤: ${cur.text}` : ""}。用 recall/任务台账取上下文细节, 不要停在摘要上, 也不要重新已完成的工作。`;
}

/** 压缩后用户输入锚: 本会话最近 20 条用户输入(压缩挤掉的历史回注) + 查库方法(用户拍板: 告诉模型怎么查会话记录数据库) */
export function compactUserInputsAnchor(userInputs: string[], selfKey: string): string {
  if (!userInputs.length) return "";
  const lines = userInputs.map((t, i) => `${i + 1}. ${t}`).join("\n");
  return `\n[本会话最近 ${userInputs.length} 条用户输入 — 压缩挤掉的历史, 依此对齐用户意图]\n${lines}\n[查更多历史: recall 工具查对话原文; 或 sqlite 查 ~/.local/state/carliber-memory/memory.db 的 messages 表(WHERE session_key='${selfKey}' AND role='user' ORDER BY seq, 全量在库)]`;
}

/** 压缩后任务锚: 本会话最近 n 个任务名(任意状态含归档) + 查任务明细方法 */
export function compactTasksAnchor(tasks: Array<{ id: number; title: string; status: string; done: number; total: number }>): string {
  if (!tasks.length) return "";
  const mark = (s: string) => s === "active" ? "▣" : s === "queued" ? "▦" : s === "done" ? "✓" : s === "cancelled" ? "✗" : "·";
  const lines = tasks.map((t) => `${mark(t.status)} T${t.id} ${t.status === "done" ? "已完成" : t.status === "cancelled" ? "已作废" : t.status === "queued" ? "排队中" : "进行中"} · ${t.title} [${t.done}/${t.total}]`).join("\n");
  return `\n[本会话最近 ${tasks.length} 个任务]\n${lines}\n[任务明细: recall 查任务台账 / task 工具 list(接手后 step 逐步划) / sqlite 查 tasks 表(id='T<n>', steps/进度在 data JSON, 状态 status 列)]`;
}

export function getAutonomy(): boolean {
  try { return metaGet("autonomy:on") === "1"; } catch { return false; }
}

export function setAutonomy(on: boolean): void {
  try { metaSet("autonomy:on", on ? "1" : "0"); } catch { /* 持久化失败仅影响下次会话默认值 */ }
}
