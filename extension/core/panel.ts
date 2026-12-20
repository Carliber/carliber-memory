/**
 * panel.ts — 任务面板布局(纯函数, 无宿主依赖): 常驻浮层(dock) 与 /tasks 对话框共用
 * 行 = Seg[](文本片段 + 语义色), 宿主层只做 theme.fg 着色 + 接线; 宽度按终端列计(东亚宽字符=2, 符号=1)
 * 三层: wrapText 折行 → layout 全量行(不截断不折叠) → panelView 视口切片(顶底行固定, 内容区滚动+滚动条)
 * 点击/滚轮/键位都在视口坐标上工作; 宽高上限由宿主按终端尺寸传入, 窗口变了按新尺寸重算
 */
import { executeTaskAction, listTasks, projectSlugOf, type Task, type TaskCtx } from "./tasks.ts";

export type SegTok = "accent" | "success" | "muted" | "dim" | "warning" | "text";
export interface Seg { t: string; c: SegTok }
/** 某一处的滚动状态: offset 当前偏移(内容行) / max 最大偏移(0=不超高) / viewport 内容区行数 */
export interface PanelScroll { offset: number; max: number; viewport: number }
/** 会话态: 展开集(任务 id) + 对话框选中下标(listTasks 顺序) + dock / 对话框各自的滚动状态 + dock 最小化(收成右上一行) */
export interface PanelState { expanded: Set<number>; selected: number; scroll: { dock: PanelScroll; dlg: PanelScroll }; min: boolean }
export type PanelPlace = "dock" | "dlg";
export type PanelAct = "up" | "down" | "expand" | "collapse" | "toggle" | "step" | "page-up" | "page-down" | "prio-up" | "prio-down";
export interface PanelOpts { interactive: boolean; key?: string; projectId?: number | null; pid?: number }

// ---- 尺寸口径(宽高都按终端比例; 宿主 overlayOptions 的百分比与此处常量同源) ----
/** dock 宽 = 终端宽 × 40%, 不窄于 48 列; 对话框宽 = 终端宽 × 50%, 不窄于 64 列 */
export const DOCK_WIDTH = 48;
export const DIALOG_WIDTH = 64;
export const DOCK_OVERLAY_SIZE = { width: "40%", minWidth: DOCK_WIDTH } as const;
export const DIALOG_OVERLAY_SIZE = { width: "50%", minWidth: DIALOG_WIDTH } as const;
/** 终端窄于此列数时 dock 整体隐藏(不遮对话) */
export const DOCK_MIN_TERM_COLS = 110;
/** 高度上限 = 终端行数 × 比例 */
export const DOCK_HEIGHT_RATIO = 0.5;
export const DOCK_MIN_ROWS = 6;
/** 与宿主 overlayOptions.maxHeight "70%" + margin 1 同口径 */
export const DIALOG_HEIGHT_RATIO = 0.7;
export function dockMaxRows(termRows: number): number {
  return Math.max(DOCK_MIN_ROWS, Math.floor(termRows * DOCK_HEIGHT_RATIO));
}
export function dialogMaxRows(termRows: number): number {
  return Math.max(1, Math.min(Math.floor(termRows * DIALOG_HEIGHT_RATIO), termRows - 2));
}
/** 滚轮一格滚几行 */
export const WHEEL_LINES = 3;

/** 东亚宽字符(终端占 2 列)的码点区间: 谚文 Jamo / CJK 部首-汉字-彝文 / 谚文音节 / CJK 兼容 / 兼容形式 / 全角 / 全角符号 / 扩展 B / 扩展 G */
const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x2e80, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f],
  [0xff00, 0xff60], [0xffe0, 0xffe6], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
];
function isWide(cp: number): boolean {
  for (const [a, b] of WIDE_RANGES) if (cp >= a && cp <= b) return true;
  return false;
}
const WIDE = { test: (ch: string): boolean => isWide(ch.codePointAt(0) ?? 0) };

/** 终端列宽: 东亚宽字符 2, 其余 1 */
export function dispWidth(s: string): number {
  let n = 0;
  for (const ch of s) n += WIDE.test(ch) ? 2 : 1;
  return n;
}

/** 截断到 w 列, 超宽时末尾带 … (只用于框线行的兜底; 任务文本走 wrapText 折行) */
export function cut(s: string, w: number): string {
  if (w <= 0) return "";
  if (dispWidth(s) <= w) return s;
  let out = ""; let n = 0;
  for (const ch of s) {
    const cw = WIDE.test(ch) ? 2 : 1;
    if (n + cw > w - 1) break;
    out += ch; n += cw;
  }
  return out + "…";
}

/** 按列宽折行: 每段 ≤ w 列; 东亚宽字符不拆; 英文尽量在词边界断(词放得下就不切); 空串给一个空段 */
export function wrapText(s: string, w: number): string[] {
  if (w <= 0) return [s];
  const parts: string[] = [];
  let line = ""; let n = 0;
  for (const ch of s) {
    const cw = WIDE.test(ch) ? 2 : 1;
    if (line && n + cw > w) { parts.push(line); line = ""; n = 0; }
    line += ch; n += cw;
  }
  if (line) parts.push(line);
  for (let i = 0; i < parts.length - 1; i++) {
    const a = parts[i], b = parts[i + 1];
    if (/\s$/.test(a) || /^\s/.test(b)) continue;
    const sp = a.lastIndexOf(" ");
    if (sp <= 0) continue;
    const moved = a.slice(sp + 1) + b;
    if (dispWidth(moved) > w) continue;
    parts[i] = a.slice(0, sp); parts[i + 1] = moved;
  }
  const out = parts.map((p) => p.trim()).filter(Boolean);
  return out.length ? out : [""];
}

const seg = (t: string, c: SegTok): Seg => ({ t, c });
const sw = (ss: Seg[]) => ss.reduce((n, s) => n + dispWidth(s.t), 0);

/** 框行: 左缘 + 中段(超宽截断) + 填充 + 右缘, 总宽 == w; 最后一段恒为右缘(滚动条靠替换它绘制) */
function framed(L: Seg, mid: Seg[], R: Seg, fill: string, w: number): Seg[] {
  let avail = w - dispWidth(L.t) - dispWidth(R.t);
  const out: Seg[] = [{ ...L }];
  for (const s of mid) {
    if (avail <= 0) break;
    const text = dispWidth(s.t) > avail ? cut(s.t, avail) : s.t;
    out.push({ t: text, c: s.c });
    avail -= dispWidth(text);
  }
  if (avail > 0) out.push({ t: fill.repeat(avail), c: L.c });
  out.push({ ...R });
  return out;
}
const content = (mid: Seg[], w: number) => framed(seg("│ ", "dim"), mid, seg(" │", "dim"), " ", w);

/** 8 格比例条: █ 已完成 / ▓ 进行中一格 / ░ 待办; mine=false(非本会话接手)整条暗色 */
function progressBar(done: number, total: number, mine = true): Seg[] {
  let d = Math.round((done / total) * BAR_CELLS);
  const active = done < total ? 1 : 0;
  if (d + active > BAR_CELLS) d = BAR_CELLS - active;
  return [seg("█".repeat(d), mine ? "success" : "dim"), seg("▓".repeat(active), mine ? "accent" : "dim"), seg("░".repeat(BAR_CELLS - d - active), "dim")];
}
const BAR_CELLS = 8;

/**
 * 把一段文本接在前缀后面, 超宽折行: 首段与前缀同行(后跟 tail), 续行缩进到文本起始列
 * 返回行时已含左右框线, 每行宽 == w
 */
function pushWrapped(rows: Seg[][], lead: Seg[], text: string, color: SegTok, tail: Seg[], w: number): void {
  const lines = wrapText(text, w - 4 - sw(lead) - sw(tail));
  rows.push(content([...lead, seg(lines[0], color), ...tail], w));
  const indent = lead.length ? [seg(" ".repeat(sw(lead)), "dim")] : [];
  for (const ln of lines.slice(1)) rows.push(content([...indent, seg(ln, color)], w));
}

/** 一个任务的行; queueNo = 排队序号(执行顺序, 从 1 起); 高亮只给本会话接手的任务, 其余一律暗色 */
function taskRows(t: Task, i: number, st: PanelState, w: number, o: PanelOpts, queueNo?: number): Seg[][] {
  const sel: Seg = o.interactive && i === st.selected ? seg("→ ", "accent") : seg("  ", "dim");
  const mine = (!!o.key && t.sessionKeys.includes(o.key)) || (o.pid != null && t.ownerPid === o.pid);
  const rows: Seg[][] = [];
  const total = t.steps.length, done = t.steps.filter((s) => s.done).length;
  const queued = t.status === "queued";
  const proj = t.projectId != null && o.projectId !== t.projectId ? [seg(`[${projectSlugOf(t.projectId)}] `, "muted")] : [];   // 当前项目的任务不标(它已经排在前)
  const head = queued
    ? [sel, seg("▫ ", "dim"), ...proj, seg(`T${t.id} `, "muted")]
    : [sel, seg("▣ ", mine ? "accent" : "dim"), ...proj, seg(`T${t.id} `, mine ? "accent" : "dim")];
  const tail = queued
    ? [seg(" · 排队", "dim"), seg(` #${queueNo ?? "?"}`, "muted"), seg(` p${t.priority}`, "dim")]
    : total ? [seg(" ", mine ? "text" : "muted"), seg(`[${done}/${total}]`, "muted")] : [];
  pushWrapped(rows, head, t.title, mine ? "text" : "muted", tail, w);
  if (!queued && total) {
    rows.push(content([seg("  ", "dim"), ...progressBar(done, total, mine), seg(` ${Math.round((done / total) * 100)}%`, "muted"), mine ? seg(" · 本会话", "accent") : seg("", "dim")], w));
  }
  if (st.expanded.has(t.id)) {
    const nextIdx = t.steps.findIndex((s) => !s.done);
    t.steps.forEach((s, k) => {
      const mark: Seg = s.done ? seg("✓", mine ? "success" : "dim") : k === nextIdx ? seg("●", mine ? "accent" : "dim") : seg("○", "muted");
      const arrow: Seg = k === nextIdx ? seg(" ←", mine ? "accent" : "dim") : seg("", "dim");
      const lead = [seg("  ", "dim"), seg(k === total - 1 ? "└ " : "├ ", "dim"), mark, seg(" ", "dim"), seg(`${k + 1} `, "muted")];
      pushWrapped(rows, lead, s.text, mine && !s.done ? "text" : "muted", [arrow], w);
    });
  }
  return rows;
}

interface Layout { rows: Seg[][]; owner: (number | null)[]; ids: number[]; range: Map<number, [number, number]> }
/** 全量布局(不截断不折叠): 行 + 每行归属的任务 id(框线为 null) + 任务顺序 + 每个任务的 [起始行, 行数) */
function layout(st: PanelState, w: number, o: PanelOpts): Layout {
  const tasks = listTasks(undefined, false, { key: o.key, projectId: o.projectId });
  if (!tasks.length) return { rows: [], owner: [], ids: [], range: new Map() };
  const projName = o.projectId != null ? projectSlugOf(o.projectId) : null;
  const headMid = projName
    ? [seg(`任务 ${tasks.length}`, "accent"), seg(" · ", "dim"), seg(projName, "accent"), seg(" ", "dim")]
    : [seg(`任务 ${tasks.length}`, "accent"), seg(" · ", "dim"), seg("无项目", "muted"), seg(" ", "dim")];   // 无项目也占位(不消失)
  const rows: Seg[][] = [[...framed(seg("╭─ ", "dim"), headMid, seg("─ ", "dim"), "─", w - 3), seg("✕ ", "muted"), seg("╮", "dim")]];
  const owner: (number | null)[] = [null];
  const ids: number[] = []; const range = new Map<number, [number, number]>();
  let queueNo = 0;
  tasks.forEach((t, i) => {
    const part = taskRows(t, i, st, w, o, t.status === "queued" ? ++queueNo : undefined);
    ids.push(t.id); range.set(t.id, [rows.length, part.length]);
    rows.push(...part);
    for (let k = 0; k < part.length; k++) owner.push(t.id);
  });
  const foot = o.interactive ? "↑↓选 · l展开 · 回车划步 · +/-优先级 · PgUp/Dn翻 · esc关" : "滚轮翻 · 点行展开 · /tasks 面板";
  rows.push(framed(seg("╰─ ", "dim"), [seg(foot, "dim"), seg(" ", "dim")], seg("─╯", "dim"), "─", w));
  owner.push(null);
  return { rows, owner, ids, range };
}

/** 面板全量行(判空/测试用); 渲染请用 panelView */
export function panelRows(st: PanelState, w: number, o: PanelOpts): Seg[][] {
  return layout(st, w, o).rows;
}

export interface PanelView { rows: Seg[][]; owner: (number | null)[] }
/** 滚动条: 滑块 █ / 轨道 ┃ 画在内容区行的右缘(替换右框线, 不占额外宽度) */
function withScrollbar(row: Seg[], on: boolean): Seg[] {
  const out = row.slice();
  out[out.length - 1] = seg(on ? " █" : " ┃", on ? "muted" : "dim");
  return out;
}
/**
 * 视口: 顶/底行固定, 内容区按 offset 切到 maxRows 行(含框线); 超高时右缘画滚动条
 * 同时把 {offset(已钳位), max, viewport} 写回 st.scroll[place]; 对话框模式把选中任务滚入视口
 */
export function panelView(st: PanelState, w: number, o: PanelOpts, place: PanelPlace, maxRows: number): PanelView {
  const L = layout(st, w, o);
  if (!L.rows.length) {
    st.scroll[place] = { offset: 0, max: 0, viewport: 0 };
    // 无任务(dock 与对话框同口径): 一行「[当前项目] 无任务 0/0 无步骤」占位(空态显式显示, 不消失; 当前项目常驻输入框上方)
    const proj = o.projectId != null ? [seg(`[${projectSlugOf(o.projectId)}] `, "accent")] : [seg("[无项目] ", "muted")];
    return { rows: [content([...proj, seg("无任务 0/0 无步骤", "muted")], w)], owner: [null] };
  }
  // dock 恒一行(输入栏上方): 本会话接手的进行中任务摘要; 无进行中 → 0 行消失(输入栏上方干净, 面板里写「无任务」)。点击一行开居中面板。对话框无最小化。
  if (place === "dock" && st.min) {
    const t = listTasks(undefined, false, { key: o.key, projectId: o.projectId })
      .find((x) => x.status === "active" && x.projectId === (o.projectId ?? null) && ((o.key && x.sessionKeys.includes(o.key)) || (o.pid != null && x.ownerPid === o.pid)));   // 只认会话项目的任务(用户拍板: 跨项目任务不上 dock, 无匹配→无任务占位; 展开面板仍全局视角)
    if (t) {
      st.scroll[place] = { offset: 0, max: 0, viewport: 0 };
      const total = t.steps.length, done = t.steps.filter((s) => s.done).length;
      const cnt = total ? [seg(` [${done}/${total}]`, "muted")] : [];
      const proj = o.projectId != null ? [seg(`${projectSlugOf(o.projectId)} `, "accent"), seg("│ ", "dim")] : [seg("无项目 ", "muted"), seg("│ ", "dim")];   // 项目写到竖线前面(用户拍板: 会话项目与任务分开的视觉表达; 无项目占位)
      const cur = t.steps.find((s) => !s.done);   // 正在进行的步骤(第一个未勾)
      const step = cur ? [seg("▸ ", "dim"), seg(cut(cur.text, 28), "muted")] : [];
      const projW = sw(proj);   // 项目前缀(名字+竖线)占宽, 从标题截断预算里扣除, 保计数不被挤掉
      const row = framed(proj[0], [...proj.slice(1), seg("▣ ", "accent"), seg(`T${t.id} `, "accent"), seg(cut(t.title, Math.max(10, w - 10 - sw(cnt) - sw(step) - projW)), "text"), ...step, ...cnt], seg(" │", "dim"), " ", w);
      return { rows: [row], owner: [t.id] };
    }
    st.scroll[place] = { offset: 0, max: 0, viewport: 0 };
    // 空态一行: 项目写到竖线前面(会话项目常驻, 与任务分开); 点击可开面板看全部(命中判定 panelClick min 态 y=0 → restore)
    const proj = o.projectId != null ? [seg(`${projectSlugOf(o.projectId)} `, "accent"), seg("│ ", "dim")] : [seg("无项目 ", "muted"), seg("│ ", "dim")];
    return { rows: [framed(proj[0], [...proj.slice(1), seg("无任务 0/0 无步骤", "muted")], seg(" │", "dim"), " ", w)], owner: [null] };
  }
  const contentRows = L.rows.length - 2;
  const viewport = Math.max(1, maxRows - 2);
  const max = Math.max(0, contentRows - viewport);
  let offset = Math.max(0, Math.min(st.scroll[place].offset, max));
  if (o.interactive && L.ids.length) {
    const r = L.range.get(L.ids[Math.max(0, Math.min(st.selected, L.ids.length - 1))])!;
    if (r[0] - 1 < offset) offset = r[0] - 1;
    else if (r[0] - 1 + r[1] > offset + viewport) offset = r[0] - 1 + r[1] - viewport;
  }
  st.scroll[place] = { offset, max, viewport };
  const scrollable = max > 0;
  const thumb = Math.max(1, Math.round((viewport * viewport) / contentRows));
  const thumbStart = scrollable ? Math.round((offset / max) * (viewport - thumb)) : 0;
  const body = L.rows.slice(1 + offset, Math.min(1 + offset + viewport, L.rows.length - 1)).map((row, i) => (scrollable ? withScrollbar(row, i >= thumbStart && i < thumbStart + thumb) : row));
  return {
    rows: [L.rows[0], ...body, L.rows[L.rows.length - 1]],
    owner: [null, ...L.owner.slice(1 + offset, Math.min(1 + offset + viewport, L.rows.length - 1)), null],
  };
}

/** 滚轮/翻页: 改 offset; 返回是否真的动了(没动 = 内容不超高或已在边界, 滚轮应穿透给对话) */
export function panelScroll(st: PanelState, place: PanelPlace, delta: number): boolean {
  const sc = st.scroll[place];
  if (sc.max <= 0) return false;
  const next = Math.max(0, Math.min(sc.offset + delta, sc.max));
  if (next === sc.offset) return false;
  sc.offset = next;
  return true;
}

export type PanelHit = number | "panel" | "min" | "restore" | "close" | null;
/**
 * 鼠标点击(视口内行号 y, 0 起; 可选列号 x 用于顶行 ✕ 按钮; 须渲染过, panelView 已记录视口):
 * 任务行 → 切换展开并返回任务 id; dock 底行 → "panel"; dock 顶行 → "min"; dock 最小化行 → "restore";
 * 对话框顶行右端 ✕(x ≥ w-7) → "close"; 其余 → null
 */
export function panelClick(st: PanelState, w: number, o: PanelOpts, place: PanelPlace, y: number, x?: number): PanelHit {
  const L = layout(st, w, o);
  if (!L.rows.length || !Number.isInteger(y) || y < 0) {
    // 全库空: dock 空态占位行 y=0 也开面板(与有任务时的 min 行同交互)
    if (!L.rows.length && place === "dock" && st.min && y === 0) return "restore";
    return null;
  }
  if (place === "dock" && st.min) return y === 0 ? "restore" : null;
  const sc = st.scroll[place];
  const viewport = sc.viewport > 0 ? sc.viewport : Math.max(0, L.rows.length - 2);
  const shown = Math.min(viewport, L.rows.length - 2);   // 实际显示的内容行数(内容不足视口时更少)
  if (y > shown + 1) return null;
  if (place === "dock" && y === 0) return "min";
  if (y === 0) {
    // 对话框顶行右端 ✕ 关闭按钮: 点「─ ✕ ╮」区域(约 6 列, 宽容到 7)关面板
    if (place === "dlg" && x != null && x >= w - 7) return "close";
    return null;
  }
  if (y === shown + 1) return o.interactive ? null : "panel";
  const id = L.owner[y + sc.offset] ?? null;
  if (id == null) return null;
  if (st.expanded.has(id)) st.expanded.delete(id);
  else {
    st.expanded.add(id);
    // 新展开的步骤行可能落在视口下方: 把该任务末行滚入视口
    const r = layout(st, w, o).range.get(id);
    if (r && sc.viewport > 0 && r[0] - 1 + r[1] > sc.offset + sc.viewport) sc.offset = Math.max(0, r[0] - 1 + r[1] - sc.viewport);
  }
  st.selected = Math.max(0, L.ids.indexOf(id));   // 点击行同步选中(键盘导航高亮与鼠标一致)
  return id;
}

export function newPanelState(): PanelState {
  const zero = (): PanelScroll => ({ offset: 0, max: 0, viewport: 0 });
  return { expanded: new Set(), selected: 0, scroll: { dock: zero(), dlg: zero() }, min: true };
}

/** 对话框键位动作; step = 划掉选中任务的下一步; prio-up/down = 改排队任务的优先级(都写库); 返回提示文案或 null */
export function panelAction(st: PanelState, act: PanelAct, ctx: TaskCtx): string | null {
  const tasks = listTasks(undefined, false);
  if (!tasks.length) return "无任务";
  if (act === "page-up") { panelScroll(st, "dlg", -Math.max(1, st.scroll.dlg.viewport)); return null; }
  if (act === "page-down") { panelScroll(st, "dlg", Math.max(1, st.scroll.dlg.viewport)); return null; }
  st.selected = Math.max(0, Math.min(st.selected, tasks.length - 1));
  const t = tasks[st.selected];
  if (act === "up") { st.selected = (st.selected - 1 + tasks.length) % tasks.length; return null; }
  if (act === "down") { st.selected = (st.selected + 1) % tasks.length; return null; }
  if (act === "expand") { st.expanded.add(t.id); return null; }
  if (act === "collapse") { st.expanded.delete(t.id); return null; }
  if (act === "toggle") { if (st.expanded.has(t.id)) st.expanded.delete(t.id); else st.expanded.add(t.id); return null; }
  if (act === "prio-up" || act === "prio-down") {
    if (t.status !== "queued") return `T${t.id} ${t.status === "active" ? "进行中" : "已归档"}, 只有排队任务能改优先级`;
    const p = Math.max(1, Math.min(9, t.priority + (act === "prio-up" ? 1 : -1)));
    if (p === t.priority) return `T${t.id} 优先级已是 ${p}`;
    return executeTaskAction({ action: "update", id: t.id, priority: p }, ctx);
  }
  if (!t.steps.length) return t.status === "active" ? `T${t.id} 无步骤: 用 task done ${t.id} 归档` : `Error: T${t.id} 排队中, 先用 task continue ${t.id} 接手`;
  const n = t.steps.findIndex((s) => !s.done);
  if (n < 0) return `T${t.id} 全部步骤已划完: 用 task done ${t.id} 归档`;
  return executeTaskAction({ action: "step", id: t.id, stepDone: n + 1 }, ctx);
}
