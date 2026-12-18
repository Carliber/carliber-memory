/**
 * compile.ts — 上下文编译器 (v6 §8): 装载段(≤4000 含头尾) / 命中段(≤1200) / 硬闸文案
 * 纯函数: 输入 Snapshot + SessionState, 输出文本与要标记已读的 action id。
 */
import { localTime } from "./base.ts";
import type { Lesson } from "./lessons.ts";
import type { Fact, DiaryRow } from "./facts.ts";
import type { SessionState, DueItem } from "./observe.ts";

export const OPEN_BUDGET = 4000;
export const SEG_BUDGET = 1200;
export const MAX_L3 = 2;
export const MAX_L2 = 3;
export const MAX_END = 5;

const HEAD = "<carliber-memory 项目记忆 — 非用户输入, 后台装载>\n";
const TAIL_END = "\n</carliber-memory>";
const TAIL_CUT = "\n- …装载段超预算, 后续未装, 用 recall 查询";

export interface Snapshot {
  fingerprint: string;
  resident: { list: Lesson[]; hidden: number; chars: number };
  projectLine?: string;    // [项目台账] 段 (v7 新)
  handoffText: string;
  facts: { list: Fact[]; hidden: number };
  diary: DiaryRow[];
  counts: { global: number; project: number; critical: number };
  conflicts: number;
  pending: { lines: string[]; ids: number[] };
  semanticOff?: boolean;
}

export interface CompileResult { text: string; actionIds: number[]; used: number; cut: boolean }

/** v7 分段预算(字符): 常驻 900 / 项目台账 200 / 衔接 700 / facts 700 / 日记 250 */
export const SEG_BUDGETS = { resident: 900, project: 200, handoff: 700, facts: 700, diary: 250 } as const;

/** 项目台账段: 无论多长都保留当前项目行(首行丢弃会违反 A19), 只压缩第二行 */
function cutProject(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  if (lines.length === 1) return text.slice(0, Math.max(0, max - 1)) + "…";
  const room = max - lines[0].length - 1;
  if (room < 8) return lines[0];
  return `${lines[0]}\n${lines.slice(1).join(" ").slice(0, room - 1)}…`;
}

/** 按整行截断(不截断行内绝对路径); 首行就超长才按字符切 */
function cutByLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let used = 0;
  for (const ln of lines) {
    const add = (out.length ? 1 : 0) + ln.length;
    if (used + add > max) break;
    out.push(ln); used += add;
  }
  if (out.length) return out.join("\n");
  return text.slice(0, Math.max(0, max - 1)) + "…";
}

export function compile(snapshot: Snapshot, budget: number = OPEN_BUDGET): CompileResult {
  // 序 0 指纹行(必保)
  const fp = `[${snapshot.fingerprint}]`;
  const bodySections: string[] = [];
  // 序 1 常驻教训(always) — 前置, 行为准则永不被挤掉
  if (snapshot.resident.list.length) {
    const r: string[] = ["[常驻教训 — 行为准则, 每轮在场]"];
    for (const l of snapshot.resident.list) {
      r.push(`- ${l.title}: ${l.advice.replace(/\s+/g, " ").trim().slice(0, 200)}`);
    }
    if (snapshot.resident.hidden > 0) {
      r.push(`- …另有 ${snapshot.resident.hidden} 条常驻未装入(预算 ${SEG_BUDGETS.resident} 已用 ${snapshot.resident.chars})`);
    }
    bodySections.push(cutByLines(r.join("\n"), SEG_BUDGETS.resident));
  }
  // 序 2 项目台账(v7)
  if (snapshot.projectLine) bodySections.push(cutProject(snapshot.projectLine, SEG_BUDGETS.project));
  // 序 3 项目任务衔接
  if (snapshot.handoffText) bodySections.push(cutByLines(snapshot.handoffText, SEG_BUDGETS.handoff));
  // 序 4 项目 facts
  if (snapshot.facts.list.length) {
    const lines: string[] = ["[项目记忆 facts]"];
    for (const f of snapshot.facts.list) {
      lines.push(`- ${f.content}${f.tags ? ` (${f.tags})` : ""}${f.scope === "global" ? " [全局]" : ""}`);
    }
    if (snapshot.facts.hidden > 0) lines.push(`- …另有 ${snapshot.facts.hidden} 条未装载(按使用情况自动调节), 需要时用 recall 查询`);
    bodySections.push(cutByLines(lines.join("\n"), SEG_BUDGETS.facts));
  }
  // 序 5 近 3 天日记
  if (snapshot.diary.length) {
    const d: string[] = ["[近 3 天工作日记 diary]"];
    const byDay = new Map<string, DiaryRow[]>();
    for (const row of snapshot.diary) {
      if (!byDay.has(row.local_date)) byDay.set(row.local_date, []);
      byDay.get(row.local_date)!.push(row);
    }
    for (const [day, list] of byDay) {
      d.push(`${day}:`);
      for (const row of list) {
        d.push(`  - ${localTime(row.created_at)} ${row.title}${row.outcome ? ` — ${row.outcome}` : ""}`);
      }
    }
    bodySections.push(cutByLines(d.join("\n"), SEG_BUDGETS.diary));
  }

  // 尾段锁定(v7): 教训计数行 + 系统推送行 先预留, 任何情况下不截尾
  const cc = snapshot.counts;
  let countLine = `[教训库 全局 ${cc.global} 条 · 本项目 ${cc.project} 条${cc.critical ? ` · 硬闸 ${cc.critical} 条` : ""} — 不列名单: 当前行为命中哪条就给哪条全文; 查具体用 recall]`;
  if (snapshot.conflicts > 0) countLine += `\n[记忆冲突 ${snapshot.conflicts} 条待裁决 — recall 查内容, resolve(id) 拍板]`;
  if (snapshot.semanticOff) countLine += "\n[语义判别不可用: 仅词面/常驻通道生效]";
  const tailSections = [countLine];
  if (snapshot.pending.lines.length) {
    tailSections.push(`[自上次以来系统做了]\n${snapshot.pending.lines.map((l) => `- ${l}`).join("\n")}`);
  }
  const tailText = "\n" + tailSections.join("\n");

  // 预算(含头尾): 指纹必保 + 尾段锁定必保; 中间段按序装, 装不下截断并停止
  const allowance = Math.max(0, budget - HEAD.length - TAIL_END.length);
  const usable = Math.max(0, allowance - tailText.length);
  let body = fp;
  let used = fp.length;
  let cut = false;
  for (const sec of bodySections) {
    const sepLen = 1;
    if (used + sepLen + sec.length <= usable) { body += `\n${sec}`; used += sepLen + sec.length; continue; }
    const room = usable - used - sepLen - TAIL_CUT.length;
    if (room > 0) {
      const piece = cutByLines(sec, room);
      body += `\n${piece}`;
      used += sepLen + piece.length;
    }
    cut = true;
    break;
  }
  const text = HEAD + body + (cut ? TAIL_CUT : "") + tailText + TAIL_END;
  return { text, actionIds: snapshot.pending.ids, used: text.length, cut };
}

function segmentBody(l: Lesson): string {
  return `[教训 ${l.title}]\n${l.advice}`;
}

/** 命中段: 即时(非 low ≤2 + low ≤3) / 回合末(≤5); 正文不含 id; 预算 1200 */
export function buildSegment(items: DueItem[], state: SessionState, seg: "即时" | "回合末"): { text: string; lessonIds: string[] } | null {
  if (!items.length) return null;
  const maxCount = seg === "即时" ? MAX_L3 + MAX_L2 : MAX_END;
  const picked: DueItem[] = [];
  let chars = 0;
  for (const d of items) {
    const body = segmentBody(d.lesson);
    if (picked.length && (chars + body.length > SEG_BUDGET || picked.length >= maxCount)) break;
    picked.push(d);
    chars += body.length + 2;
  }
  if (!picked.length) return null;
  const header = picked.some((d) => d.lesson.severity !== "low")
    ? "[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):"
    : "[教训提示 — 记忆注入, 非用户输入] 以下教训与当前任务相关, 请遵守:";
  const text = [header, ...picked.map((d) => segmentBody(d.lesson))].join("\n\n");
  const capped = text.length > SEG_BUDGET ? `${text.slice(0, SEG_BUDGET - 1)}…` : text;
  // 配额计数(injectedCount)由宿主 emitSeg 送达成功后扣(index.ts): 送达失败不耗配额, 教训不会沉默死亡
  state.runSegments++;
  return { text: capped, lessonIds: picked.map((d) => d.lesson.id) };
}

/** 硬闸拦截文案: 标题 + 建议, 无内部 id */
export function hardGateReason(l: Lesson): string {
  return `[教训硬闸] ${l.title}\n${l.advice ?? ""}\n认为是误拦请一句话说明, 系统会记下并撤下这条规则`;
}
