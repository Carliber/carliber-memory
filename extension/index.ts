/**
 * carliber-memory v7 — pi 宿主层入口(只做六件事: 事件接线 · 段投递 · 工具注册(10) · 命令注册(5) · 任务浮层+面板接线 · 会话键+cwd)
 * 所有判定/门禁/配额/编译/交接在 core/ 共享内核; 本文件仅存少量投递层阈值(HANDOFF_IDLE_MS)与送达成功记账。
 * 设计 docs/DESIGN-v7.md
 */
import { basename } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { matchesKey, truncateToWidth, visibleWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import { resolveScope, projectAction, findProjectByName } from "./core/scope.ts";
import { logAction } from "./core/actions.ts";
import {
  newSessionState, observeUserMessage, observeToolStart, observeToolEnd,
  drainTurn, collectEnd, enqueueDue, hardGateCheck, riskSignalOf, riskMessage,
  type SessionState, type DueItem,
} from "./core/observe.ts";
import { buildSegment, hardGateReason } from "./core/compile.ts";
import { buildOpenSection, applyShown, type OpenSectionResult } from "./core/snapshot.ts";
import { judgeSemantic } from "./core/judge.ts";
import { buildPrefetch } from "./core/prefetch.ts";
import {
  insertLesson, recordFailure, recordHit, rejectLesson, getLesson,
  lessonSweep, lessonSweepDue, applySemanticOutcome, searchLessons,
} from "./core/lessons.ts";
import { activeFacts, archiveFact, diaryAction, resolveConflict, retainFact, searchFacts } from "./core/facts.ts";
import { executeTaskAction, reclaimDeadOwners, recentSessionTasks, sessionCurrentTasks, sessionTaskSnap, taskCountsText, taskStaleMessage, taskUnregisteredMessage, type TaskSnap } from "./core/tasks.ts";
import { getDb } from "./core/base.ts";
import {
  DOCK_MIN_TERM_COLS, DOCK_OVERLAY_SIZE, DOCK_WIDTH, DIALOG_OVERLAY_SIZE, dockMaxRows, dialogMaxRows, WHEEL_LINES,
  newPanelState, panelAction, panelClick, panelRows, panelScroll, panelView,
  type PanelAct, type PanelState, type Seg,
} from "./core/panel.ts";
import { searchAllAsync } from "./core/recall.ts";
import { ensureSession, recordMaterial, settleSession, backfillStale } from "./core/handoff.ts";
import { recentUserInputs } from "./core/messages.ts";
import { registerMemoryCommands } from "./core/texts.ts";
import {
  addContextNote, listContextNotes, removeContextNote, clearContextNotes, renderContextSection,
} from "./core/context.ts";
import {
  AUTONOMY_MAX_CHAIN, AUTONOMY_TAG, autoContinueDecision, autonomyPrompt, buildThinkLangSection, compactResumePrompt, compactUserInputsAnchor, compactTasksAnchor, getAutonomy, isMostlyEnglish, setAutonomy,
} from "./core/autonomy.ts";

const SETTLE_SCRIPT = fileURLToPath(new URL("./settle.mjs", import.meta.url));
const HANDOFF_IDLE_MS = 10 * 60 * 1000;

// 任务浮层/面板会话态(行结构在 core/panel.ts)
let panel: PanelState = newPanelState();
let dockKey = "";
let dockHandle: OverlayHandleLike | undefined;
let dockTui: { requestRender: () => void; terminal?: { rows: number } } | undefined;
let dockComp: CompLike | undefined;
let panelOpen = false;
// 任务未收口提醒: run 开始时的任务快照 + 本 run 工具调用数 + 已提醒过的任务(每任务每会话一次)
let runStartSnap: TaskSnap[] | undefined;
let runToolCalls = 0;
// 强制任务注册: 本 run 用过的工具名(判定写/执行类) + 本会话已提醒次数(封顶 3)
let runToolNames = new Set<string>();
let unregRemindCount = 0;
const remindedTasks = new Set<number>();
// 终端行数: 由 dock 的 visible(tw, th) 回调每帧更新(宿主每个渲染周期都调); 40 = 未知时的常见值
let termRows = 40;
// 压缩看门狗: 任意压缩路径超 60s 未完成(网络/429 重试长尾)时提前告知 Esc 自救
let compactWatchdog: ReturnType<typeof setTimeout> | undefined;
// 自主模式(判定在 core/autonomy.ts): 右下角浮层开关 + 空闲时检测「是否继续」自动注入
let autonomyOn = false;         // 开关态(session_start 从 meta 恢复, 点击浮层切换并持久化)
let autoChain = 0;              // 连续自动继续次数(用户真实输入清零; 达 AUTONOMY_MAX_CHAIN 停)
let autoBusy = false;           // 已注入等待新 run 开始: 同一空闲期不重复注入
let chainNotified = false;      // 达上限只提醒一次
let lastAssistantText = "";     // 最后一条 assistant 文本(message_end 持续刷新, settled 时用)
let thinkLangRemind = false;    // 英文思考检测: 上轮 thinking 为英文 → 本轮注入提醒后清零

function sessionKeyFromFile(file: string | null): string | null {
  if (!file) return null;
  const b = basename(file);
  return b.endsWith(".jsonl") ? b.slice(0, -6) : b;
}

/** pi 会用 section name 自动包 <carliber-memory> 标签; 去掉 compile 自带的外层标签避免嵌套 */
function stripOuterTag(text: string): string {
  return text.replace(/^<carliber-memory 项目记忆[^\n]*>\n?/, "").replace(/\n?<\/carliber-memory>\s*$/, "");
}

interface ThemeLike { fg: (color: string, text: string) => string }
interface FooterDataLike {
  getGitBranch?: () => string | null;
  getExtensionStatuses?: () => ReadonlyMap<string, string>;
  getAvailableProviderCount?: () => number;
  onBranchChange?: (cb: () => void) => () => void;
}
interface FooterComp { render: (width: number) => string[]; invalidate?: () => void; dispose?: () => void; handleMouse?: (e: TuiMouseEvent) => TuiMouseEventResult | undefined }
interface OverlayHandleLike { setHidden: (hidden: boolean) => void; hide?: () => void }
interface CompLike { render: (width: number) => string[]; invalidate: () => void; handleInput?: (data: string) => void; handleMouse?: (e: TuiMouseEvent) => TuiMouseEventResult | undefined }
interface CustomOptsLike {
  overlay?: boolean; overlayOptions?: Record<string, unknown>;
  onHandle?: (h: OverlayHandleLike) => void; blocked?: { kind: string; message: string };
}

interface PiCtx {
  cwd: string; hasUI?: boolean;
  ui?: {
    notify: (msg: string, level?: string) => void;
    setWidget?: (name: string, lines: string[] | undefined) => void;
    custom?: <T>(factory: (tui: { requestRender: () => void }, theme: ThemeLike, kb: { matches: (data: string, action: string) => boolean }, done: (r: T) => void) => CompLike, opts?: CustomOptsLike) => Promise<T>;
    setStatus?: (key: string, text: string | undefined) => void;
    setFooter?: (factory: ((tui: { requestRender: () => void }, theme: ThemeLike, fd: FooterDataLike) => FooterComp) | undefined) => void;
  };
  sessionManager?: {
    getSessionFile?: () => string | null;
    getBranch?: () => unknown[];
    getCwd?: () => string;
    getSessionName?: () => string | undefined;
  };
  getContextUsage?: () => { tokens?: number | null; contextWindow?: number | null; percent?: number | null } | undefined;
  model?: { contextWindow?: number; id?: string; provider?: string; reasoning?: boolean };
  thinkingLevel?: string;
}

export default function (pi: ExtensionAPI) {
  let state: SessionState | null = null;
  let lastHandoffAt = 0;
  let sessionStartMs = Date.now();
  let currentModel: string | undefined;
  const writerModel = (): string | undefined => currentModel;

  const emitSeg = (st: SessionState, seg: { text: string; lessonIds: string[] }, items: DueItem[]): void => {
    try {
      pi.sendMessage({ customType: "carliber-memory", content: seg.text, display: true, details: { lessonIds: seg.lessonIds } });
      // 送达成功才扣配额+记账: 失败不耗配额, 教训不会沉默死亡
      for (const d of items) {
        st.injectedCount[d.lesson.id] = (st.injectedCount[d.lesson.id] ?? 0) + 1;
        st.runInjected.push(d.lesson.id);
      }
    } catch (e) {
      // 投递失败可观测(记流水不阻断; 库层故障时连观测也写不进, 属无观测通道的故障面)
      try { logAction(st.scope, "inject_fail", `教训投递失败 ${items.length} 条: ${String(e).slice(0, 80)}`); } catch { /* 库层故障 */ }
    }
  };

  const fmtFooterK = (n: number): string =>
    n < 1000 ? String(n) : n < 1_000_000 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1)}M`;

  const ctxStatusText = (ctx: PiCtx): string => {
    try {
      const cu = ctx.getContextUsage?.();
      const tokens = cu?.tokens ?? null;
      const win = cu?.contextWindow ?? ctx.model?.contextWindow ?? null;
      const pct = typeof cu?.percent === "number" ? ` ${cu.percent.toFixed(1)}%` : "";
      return `ctx ${tokens == null ? "?" : fmtFooterK(tokens)}/${win == null ? "?" : fmtFooterK(win)}${pct}`;
    } catch { return "ctx ?"; }
  };

  /** footer 右上自主模式状态字(输入栏上方第一行右端): 绿=开 红=关(每帧重算, toggle 后经 toast 重染即变); 点击切换 */
  const autonomyFooterTag = (theme: ThemeLike): string => theme.fg(autonomyOn ? "success" : "error", "自主");

  const refreshStatus = (ctx: PiCtx | undefined): void => {
    try {
      if (!ctx?.hasUI || !ctx.ui?.setStatus) return;
      ctx.ui.setStatus("ctx", ctxStatusText(ctx));
    } catch { /* 状态失败不阻断 */ }
  };

  const fitLR = (left: string, right: string, width: number): string => {
    const w = Math.max(1, width);
    if (!right) return truncateToWidth(left, w);
    const rw = visibleWidth(right);
    const room = w - rw - 2;
    if (room >= 8) {
      const l = truncateToWidth(left, room);
      return l + " ".repeat(Math.max(1, w - visibleWidth(l) - rw)) + right;
    }
    return truncateToWidth(left, w);
  };

  const footerLines = (ctx: PiCtx, theme: ThemeLike, fd: FooterDataLike, width: number): { lines: string[]; tagX: number } => {
    const dim = (s: string) => (s ? theme.fg("dim", s) : "");
    const cwdRaw = String(ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? "");
    const home = process.env.HOME || process.env.USERPROFILE || "";
    let pwd = cwdRaw;
    if (home && (pwd === home || pwd.startsWith(`${home}/`))) pwd = `~${pwd.slice(home.length)}`;
    const branch = fd.getGitBranch?.() ?? null;
    const sname = ctx.sessionManager?.getSessionName?.();
    const left1 = `${pwd}${branch ? ` (${branch})` : ""}${sname ? ` • ${sname}` : ""}`;
    // line1 右端: 自主模式状态字(原任务计数已删——输入栏上方 dock 恒一行已显示任务, 不重复)
    const line1 = fitLR(dim(left1), autonomyFooterTag(theme), width);
    const statuses = fd.getExtensionStatuses?.();
    const segs: string[] = [];
    const ctxTxt = statuses?.get("ctx") ?? "";
    const usage = statuses?.get("usage") ?? "";
    const plan = statuses?.get("plan") ?? "";
    if (ctxTxt) segs.push(dim(ctxTxt));
    if (usage) segs.push(usage);
    if (plan) segs.push(plan);
    const left2 = segs.join(dim(" · "));
    const modelId = ctx.model?.id ?? "";
    let modelRight = modelId;
    if (modelId && ctx.model?.reasoning) {
      const tl = ctx.thinkingLevel ?? "off";
      modelRight = `${modelId} • ${tl === "off" ? "off" : tl}`;
    }
    if (modelId && (fd.getAvailableProviderCount?.() ?? 1) > 1 && ctx.model?.provider) {
      modelRight = `(${ctx.model.provider}) ${modelRight}`;
    }
    const right2 = modelRight;
    const line2 = fitLR(left2, right2, width);
    // 「自主」tag 在 line1 右端: 起始列 = width - tag 实测宽(点击命中判定用)
    const tagX = width - visibleWidth(autonomyFooterTag(theme));
    return { lines: [line1, line2], tagX };
  };

  const setupFooter = (ctx: PiCtx | undefined): void => {
    try {
      if (!ctx?.hasUI || !ctx.ui?.setFooter) return;
      ctx.ui.setFooter((tui, theme, fd) => {
        let unsub: (() => void) | undefined;
        try { unsub = fd.onBranchChange?.(() => tui.requestRender()); } catch { /* 忽略 */ }
        // 「自主」tag 起始列缓存(render 每帧更新, handleMouse 用): -1 = 无 tag
        let tagX = -1;
        return {
          dispose: () => { try { unsub?.(); } catch { /* 忽略 */ } },
          invalidate: () => {},
          render: (width: number) => {
            try {
              const r = footerLines(ctx, theme, fd, width);
              tagX = r.tagX;
              return r.lines;
            } catch { tagX = -1; return []; }
          },
          // 点击 line1 右端「自主」两字(宽 4 列, 容忍 ±1 列)切换; 宿主 Container 按行分发鼠标给 footer 组件
          handleMouse: (e: TuiMouseEvent): TuiMouseEventResult | undefined => {
            if (e.type !== "click" || e.button !== "left" || e.y !== 0 || tagX < 0) return undefined;
            if (e.x < tagX - 1 || e.x > tagX + 5) return undefined;
            toggleAutonomy(ctx);
            try { tui.requestRender(); } catch { /* 忽略 */ }
            return { handled: true, render: true };
          },
        };
      });
    } catch { /* footer 失败不阻断 */ }
  };

  // ---- 任务浮层(dock: 常驻右上, nonCapturing 不抢键盘) + /tasks 对话框: 行结构在 core/panel.ts, 这里只着色+接线 ----
  const paint = (rows: Seg[][], theme: ThemeLike): string[] =>
    rows.map((row) => row.map((s) => (s.t ? theme.fg(s.c, s.t) : "")).join(""));
  const dockOpts = () => ({ interactive: false as const, key: dockKey, projectId: state?.projectId ?? null, pid: process.pid });

  const openDock = (c: PiCtx): void => {
    if (dockComp || !c.ui?.setWidget) return;
    try {
      c.ui.setWidget("carliber-dock", (tui, theme) => {
        dockTui = tui;
        let cache: string[] | undefined; let cacheW = -1; let cacheRows = -1;
        dockComp = {
          // 渲染热路径(宿主每帧调 render)不读库: 缓存键 = (宽度, 高度上限), 窗口大小一变自动按新尺寸重算折行
          // 平时一行(min=true, ▣ 任务摘要+会话项目), 点击展开完整面板; 窄终端隐藏(空行); 无任务时 0 行自动消失
          render: (width: number) => {
            if (width < DOCK_MIN_TERM_COLS) return [];
            const maxRows = dockMaxRows(dockTui?.terminal?.rows ?? termRows);
            if (!cache || cacheW !== width || cacheRows !== maxRows) {
              cacheW = width; cacheRows = maxRows;
              cache = paint(panelView(panel, width, dockOpts(), "dock", maxRows).rows, theme);
            }
            return cache;
          },
          invalidate: () => { cache = undefined; },
          // 鼠标: 摘要行点击 → 中间大浮层面板(openPanel); 回落态(无本会话任务)保留就地展开/底行面板。命中判定在 core/panel.ts
          handleMouse: (e: TuiMouseEvent): TuiMouseEventResult | undefined => {
            if (e.type === "wheel") {
              if (!panelScroll(panel, "dock", (e.wheelDelta ?? 0) * WHEEL_LINES)) return undefined;
              return { handled: true, render: true };
            }
            if (e.type !== "click") return e.type === "press" && e.button === "left" ? { handled: true, render: false } : undefined;
            if (e.button !== "left") return undefined;
            const hit = panelClick(panel, cacheW > 0 ? cacheW : DOCK_WIDTH, dockOpts(), "dock", e.y);
            if (hit === "panel" || hit === "restore" || hit === "min") { void openPanel(c); return { handled: true, render: false }; }
            if (hit == null || typeof hit !== "number") return { handled: true, render: false };
            cache = undefined;
            return { handled: true, render: true };
          },
        };
        return dockComp;
      }, { placement: "aboveEditor" });
    } catch { /* widget 失败不阻断 */ }
  };

  const refreshTaskUi = (c: PiCtx | undefined): void => {
    try {
      if (!c?.hasUI || !c.ui?.setWidget) return;
      if (!dockComp) { openDock(c); return; }
      dockComp.invalidate();
      dockTui?.requestRender();
    } catch { /* widget 失败不阻断 */ }
  };

  const openPanel = async (c: PiCtx): Promise<void> => {
    if (panelOpen || !c.hasUI || !c.ui?.custom || !state) return;
    const { sessionKey, cwd } = state;
    panelOpen = true;
    // overlayHandle 须在 custom() 两个参数(factory 与 options.onHandle)共同的作用域声明: 声在 factory 体内时 options.onHandle 够不到 → ReferenceError(pi 进程崩溃)
    let overlayHandle: { getBounds?: () => { row: number; col: number; width: number; height: number } | undefined } | undefined;
    try {
      await c.ui.custom<undefined>((tui, theme, kb, done) => {
        let cache: string[] | undefined; let cacheW = -1; let cacheRows = -1;
        // 点外关闭: onTerminalInput 收原始 SGR 左键 press, 用 overlay 真实 bounds(getBounds, 含 50%/minWidth/margin 实际布局)判定落点在面板外 → 吞掉并关闭;
        // 不手算居中坐标(与 pi 实际布局错位时会永远误判在面板内, 点外关不掉)
        const unsubOutside = c.ui?.onTerminalInput?.((data: string) => {
          const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(data);
          if (!m || m[4] !== "M" || Number(m[1]) !== 0) return undefined;   // 只看左键 press
          const x = Number(m[2]) - 1, y = Number(m[3]) - 1;   // SGR 1-based → 0-based 屏幕坐标
          const b = overlayHandle?.getBounds?.();
          if (!b) return undefined;
          const inside = x >= b.col && x < b.col + b.width && y >= b.row && y < b.row + b.height;
          if (inside) return undefined;
          done(undefined);
          return { consume: true };
        });
        return {
          // 面板打开期间宿主每帧也调 render: 缓存键 = (宽度, 高度上限); 按键/翻页/改优先级后失效
          render: (width: number) => {
            const maxRows = dialogMaxRows(termRows);
            if (!cache || cacheW !== width || cacheRows !== maxRows) {
              cacheW = width; cacheRows = maxRows;
              cache = paint(panelView(panel, width, { interactive: true, key: sessionKey, projectId: state?.projectId ?? null, pid: process.pid }, "dlg", maxRows).rows, theme);
            }
            return cache;
          },
          invalidate: () => { cache = undefined; },
          // 鼠标: 点任务行 → 同步选中+切展开(panelClick); 滚轮 → 翻页(panelScroll); 空白处 → 吞掉(面板内不穿透)。点外关闭在 onTerminalInput(SGR)那层。
          handleMouse: (e: TuiMouseEvent): TuiMouseEventResult | undefined => {
            if (e.type === "wheel") {
              // 面板打开期间滚轮一律归面板: 无内容可滚也吞掉, 不透传给底下对话(否则视觉焦点在面板, 动的却是整体)
              const moved = panelScroll(panel, "dlg", (e.wheelDelta ?? 0) * WHEEL_LINES);
              cache = undefined;
              return { handled: true, render: moved };
            }
            if (e.type !== "click" || e.button !== "left") return e.type === "press" && e.button === "left" ? { handled: true, render: false } : undefined;
            const hit = panelClick(panel, cacheW > 0 ? cacheW : DIALOG_WIDTH, { interactive: true, key: sessionKey, projectId: state?.projectId ?? null, pid: process.pid }, "dlg", e.y, e.x);
            if (hit === "close") { done(undefined); return { handled: true, render: false }; }
            if (typeof hit === "number") { cache = undefined; tui.requestRender(); return { handled: true, render: true }; }
            return { handled: true, render: false };
          },
          handleInput: (data: string) => {
            if (kb.matches(data, "tui.select.cancel")) { done(undefined); return; }
            const act: PanelAct | null =
              kb.matches(data, "tui.select.up") || matchesKey(data, "k") ? "up"
              : kb.matches(data, "tui.select.down") || matchesKey(data, "j") ? "down"
              : matchesKey(data, "right") || matchesKey(data, "l") ? "expand"
              : matchesKey(data, "left") || matchesKey(data, "h") ? "collapse"
              : matchesKey(data, "space") ? "toggle"
              : matchesKey(data, "pageup") ? "page-up"
              : matchesKey(data, "pagedown") ? "page-down"
              : matchesKey(data, "=") || matchesKey(data, "+") ? "prio-up"
              : matchesKey(data, "-") ? "prio-down"
              : kb.matches(data, "tui.select.confirm") ? "step" : null;
            if (!act) return;
            const msg = panelAction(panel, act, { key: sessionKey, cwd, writerModel: writerModel(), pid: process.pid });
            if (msg) c.ui?.notify?.(msg, "info");
            cache = undefined;
            tui.requestRender();
          },
          dispose: () => { try { unsubOutside?.(); } catch { /* 卸载失败不阻断 */ } overlayHandle = undefined; },
        };
      }, {
        overlay: true,
        overlayOptions: { anchor: "center", ...DIALOG_OVERLAY_SIZE, margin: 1, maxHeight: "70%" },
        onHandle: (h) => { overlayHandle = h; },
        blocked: { kind: "question", message: "任务面板" },
      });
    } finally { panelOpen = false; }
    refreshTaskUi(c);
  };

  // ---- 自主模式(判定在 core/autonomy.ts): /autonomy 命令切换; footer 右下角红绿状态字 ----
  const toggleAutonomy = (c: PiCtx | undefined): void => {
    autonomyOn = !autonomyOn;
    setAutonomy(autonomyOn);
    try {
      c?.ui?.notify?.(
        autonomyOn
          ? `自主模式 ON: 模型停下问「是否继续」或零工具光说不练时自动继续(连续上限 ${AUTONOMY_MAX_CHAIN} 次; /autonomy 关闭)`
          : "自主模式 OFF",
        "info",
      );
    } catch { /* 忽略 */ }
  };

  pi.on("session_start", async (event, ctx) => {
    const c = ctx as unknown as PiCtx;
    const reason = (event as { reason?: string }).reason;
    const cwd = String(c.cwd ?? process.cwd());
    let key: string | null = null;
    try { key = sessionKeyFromFile(c.sessionManager?.getSessionFile?.() ?? null); } catch { key = null; }
    if (!key) key = `pi-${Date.now()}`;
    const sc = resolveScope(cwd);
    state = newSessionState(key, cwd, sc.scope);
    // 身份: /new 强制置空(用户拍板 2026-12-20「new 的时候置空项目」; 防库残留/键碰撞); 压缩不发 session_start, 同会话 state 原样保留(「压缩的时候不动")
    // resume/startup: 读 sessions 表 focus 持久值(模型判断切换时写入)——不从 cwd/任务推导
    if (reason === "new") {
      state.projectId = null;
    } else {
      const row = getDb().prepare("SELECT project_id FROM sessions WHERE session_key = ?").get(key) as { project_id: number | null } | undefined;
      state.projectId = row?.project_id ?? null;
    }
    try { c.ui?.setWidget?.("carliber-dock", undefined); } catch { /* 已被宿主 resetExtensionUI 清除 */ }
    panel = newPanelState(); dockHandle = undefined; dockTui = undefined; dockComp = undefined; dockKey = key; panelOpen = false; remindedTasks.clear(); unregRemindCount = 0;
    autonomyOn = getAutonomy(); autoChain = 0; autoBusy = false; chainNotified = false; lastAssistantText = "";
    thinkLangRemind = false;
    lastHandoffAt = 0;
    sessionStartMs = Date.now();
    currentModel = c.model?.id;
    try { reclaimDeadOwners({ key, pid: process.pid }); } catch { /* 回收失败不阻断 */ }
    try { ensureSession(key, cwd, process.pid); } catch { /* 开账失败不阻断 */ }
    setupFooter(c);
    refreshStatus(c);
    refreshTaskUi(c);
    void backfillStale(key).catch(() => { /* 下次开账再试 */ });
    try { if (lessonSweepDue(sc.scope)) lessonSweep(sc.scope); } catch { /* 梳理失败不阻断 */ }
  });

  pi.on("session_before_compact", async (_event, ctx) => {
    if (state) state.compacting = true;
    // 看门狗: 手动/自动/轮间全路径覆盖; 压缩锁会拦扩展命令提交并报 Cannot submit, 超时前告知自救口
    if (compactWatchdog) clearTimeout(compactWatchdog);
    compactWatchdog = setTimeout(() => {
      try {
        (ctx as unknown as PiCtx).ui?.notify?.("压缩超 60s 未完成(网络重试中): 普通消息会排队稍候; /命令会报 Cannot submit; 按 Esc 中止压缩立即解锁", "warning");
      } catch { /* 忽略 */ }
    }, 60_000);
  });
  // 模型切换跟踪(model_select): agent 写入记录带 writer_model
  pi.on("model_select", async (event) => {
    const e = event as { model?: { id?: string } };
    if (e.model?.id) currentModel = e.model.id;
  });
  pi.on("session_compact", async (_event, ctx) => {
    if (compactWatchdog) { clearTimeout(compactWatchdog); compactWatchdog = undefined; }
    lastAssistantText = ""; // 压缩后旧 assistant 文本作废: 防自主判定用压缩前残留误推
    if (!state) return;
    state.injectedCount = {};
    state.compacting = false;
    state.runSegments = 0;
    refreshStatus(ctx as unknown as PiCtx);
    // 压缩恢复(修「压缩完罢工」): 本会话有进行中任务 → 注入续跑锚(任务号/进度/当前步骤)+用户输入锚(最近 20 条+查库方法);
    // 自主模式 ON → 走 sendUserMessage(真用户消息, 直接驱动续跑); OFF → 素材注入(sendMessage, 打不打继续由用户说了算); 无任务也注入用户输入锚
    try {
      const anchorExtra = compactUserInputsAnchor(recentUserInputs(state.sessionKey, 20), state.sessionKey) + compactTasksAnchor(recentSessionTasks(state.sessionKey, 2));
      const mine = sessionCurrentTasks(state.sessionKey, process.pid).find((t) => t.status === "active");
      if (mine) {
        const payload = compactResumePrompt(mine) + anchorExtra;
        if (autonomyOn) {
          autoChain = 0; // 压缩=新阶段, 连续计数重置
          try {
            await pi.sendUserMessage(payload, { deliverAs: "followUp" });
            const total = mine.steps.length; const done = mine.steps.filter((s) => s.done).length;
            try { (ctx as unknown as PiCtx).ui?.notify?.(`压缩完成: 自主模式已发送继续指令 T${mine.id} [${done}/${total}]`, "info"); } catch { /* 忽略 */ }
          } catch (e) {
            // 发送失败降级素材注入, 不阻断
            pi.sendMessage({ customType: "carliber-memory", content: payload, display: true, details: { compactResume: true } });
            try { (ctx as unknown as PiCtx).ui?.notify?.(`压缩恢复: 继续指令发送失败(${String(e).slice(0, 50)}), 已改素材注入`, "warning"); } catch { /* 忽略 */ }
          }
        } else {
          pi.sendMessage({ customType: "carliber-memory", content: payload, display: true, details: { compactResume: true } });
          const total = mine.steps.length; const done = mine.steps.filter((s) => s.done).length;
          try { (ctx as unknown as PiCtx).ui?.notify?.(`压缩完成: 已注入任务恢复锚 T${mine.id} [${done}/${total}]`, "info"); } catch { /* 忽略 */ }
        }
      } else if (anchorExtra) {
        // 无任务: 用户输入锚仍注入(压缩丢的意图线索不该依赖任务存在)
        pi.sendMessage({ customType: "carliber-memory", content: anchorExtra, display: true, details: { compactResume: true } });
      }
    } catch { /* 恢复注入失败不阻断 */ }
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    if (state) state.compacting = false;
    if (compactWatchdog) { clearTimeout(compactWatchdog); compactWatchdog = undefined; }
    const e = event as { aborted?: boolean; errorMessage?: string };
    if (!e.aborted) {
      try { (ctx as unknown as PiCtx).ui?.notify?.(`carliber-memory: 压缩失败: ${e.errorMessage ?? "未知错误"}`, "error"); } catch { /* 忽略 */ }
    }
  });

  // 压缩不再由插件发起(用户拍板): 插件只保留压缩期间的状态与看门狗提示, 压缩动作由用户 /compact 或 pi 原生自动压缩执行
  // 每 run 开始: 用户消息处理 + 装载段(含衔接/常驻/推送) + 台账段
  pi.on("before_agent_start", async (event, ctx) => {
    autoBusy = false; // 新 run 已开始, 注入去重 guard 使命完成
    const e = event as {
      messageType?: string; prompt?: string;
      systemPromptOptions?: { sections: Record<string, string> };
    };
    const c = ctx as unknown as PiCtx | undefined;
    if (!state) {
      // 无 session_start(如 ephemeral): 运行态兜底
      const cwd = process.cwd();
      const sc = resolveScope(cwd);
      state = newSessionState(`pi-${Date.now()}`, cwd, sc.scope);
    }
    const st = state;
    if (e.messageType === "user" && e.prompt != null) {
      // 自主模式计数: 自主注入的新 run 不清零(连续链); 用户真实输入清零
      if (!e.prompt.startsWith(AUTONOMY_TAG)) { autoChain = 0; chainNotified = false; }
      observeUserMessage(st, e.prompt);
      try { recordMaterial(st.sessionKey, st.cwd, { userMsg: e.prompt }); } catch { /* 素材失败不阻断 */ }
      // v7 自动预取: 用户消息 → 关键词 → [记忆预取] 段(≤600)
      try {
        const pf = buildPrefetch(e.prompt, { scope: st.scope, sessionKey: st.sessionKey });
        if (pf && e.systemPromptOptions?.sections) e.systemPromptOptions.sections["carliber-prefetch"] = pf;
      } catch (err) { try { logAction(st.scope, "load_fail", `预取失败: ${String(err).slice(0, 80)}`); } catch { /* 库层故障 */ } }
    }
    st.runSegments = 0;
    runStartSnap = sessionTaskSnap(st.sessionKey, process.pid);
    runToolCalls = 0;
    runToolNames = new Set();
    let res: OpenSectionResult | null = null;
    try {
      res = buildOpenSection({ scope: st.scope, sessionKey: st.sessionKey, cwd: st.cwd, pid: process.pid, projectId: st.projectId });
    } catch (err) { res = null; try { logAction(st.scope, "load_fail", `装载段编译失败: ${String(err).slice(0, 80)}`); } catch { /* 库层故障 */ } }
    if (res) {
      if (e.systemPromptOptions?.sections) {
        if (res.text) e.systemPromptOptions.sections["carliber-memory"] = stripOuterTag(res.text);
        if (res.ledger) e.systemPromptOptions.sections["task-ledger"] = res.ledger;
      }
      try { applyShown(st, res); } catch { /* 曝光/已读失败不阻断 */ }
    }
    // 会话上下文段: 占用读数 + 已保存重要内容 (独立 section, 不占装载段 4000 预算)
    try {
      const cu = c?.getContextUsage?.();
      const notes = listContextNotes(st.sessionKey);
      const ctxText = renderContextSection({
        notes,
        tokens: cu?.tokens ?? null,
        contextWindow: cu?.contextWindow ?? c?.model?.contextWindow ?? null,
      });
      if (e.systemPromptOptions?.sections) e.systemPromptOptions.sections["carliber-context"] = ctxText;
    } catch { /* 注入失败不阻断 */ }
    // 思考语言守护: 规则常驻 + 上轮英文思考一次性提醒(独立 section, 无条件每 run 注入)
    if (e.systemPromptOptions?.sections) e.systemPromptOptions.sections["carliber-think-lang"] = buildThinkLangSection(thinkLangRemind);
    thinkLangRemind = false;
    refreshStatus(c);
    refreshTaskUi(c);
  });

  // 自主模式: 空闲时判定最后一条 assistant 文本(autoContinueDecision):
  // ask=问「是否继续」→注入继续; idle=零工具光说不练→推一把; stop=完成汇报/等拍板/无活→留给用户。
  // Esc 中止(aborted): 正常中止不自动续命, 半截文本作废。压缩期间不抢跑。
  pi.on("agent_settled", async (event, ctx) => {
    const aborted = (event as { aborted?: boolean }).aborted === true;
    if (aborted) { lastAssistantText = ""; return; }
    if (!autonomyOn || autoBusy || !state || state.compacting) return;
    if (autoChain >= AUTONOMY_MAX_CHAIN) {
      if (!chainNotified) {
        chainNotified = true;
        try { (ctx as unknown as PiCtx).ui?.notify?.(`自主模式: 连续 ${AUTONOMY_MAX_CHAIN} 次自动继续未收敛, 已暂停; 发任意消息可重置`, "warning"); } catch { /* 忽略 */ }
      }
      return;
    }
    const text = lastAssistantText;
    if (!text) return;
    const decision = autoContinueDecision(text, runToolCalls === 0);
    if (decision === "stop") return;
    autoBusy = true;
    autoChain++;
    const why = decision === "ask" ? "模型在问是否继续" : "模型停下未干活(零工具)";
    try { (ctx as unknown as PiCtx).ui?.notify?.(`自主模式: ${why}, 已自动继续 ×${autoChain}`, "info"); } catch { /* 忽略 */ }
    try {
      await pi.sendUserMessage(autonomyPrompt(decision), { deliverAs: "followUp" });
    } catch (e) {
      autoBusy = false;
      try { (ctx as unknown as PiCtx).ui?.notify?.(`自主模式: 自动继续发送失败 ${String(e).slice(0, 60)}`, "error"); } catch { /* 忽略 */ }
    }
  });

  // 硬闸: critical + hit 命中 -> block
  pi.on("tool_call", async (event) => {
    const e = event as { toolName: string; input?: unknown };
    if (!state) return undefined;
    const l = hardGateCheck(state, e.toolName, e.input ?? {});
    if (!l) return undefined;
    recordHit(l.id, `hard-gate ${e.toolName}`);
    logAction(state.scope, "gate_block", `硬闸拦了 1 次「${l.title}」`);
    return { block: true, reason: hardGateReason(l) };
  });

  // 行为采集 + 规则段匹配
  pi.on("tool_execution_start", async (event) => {
    const e = event as { toolName: string; args?: unknown };
    if (!state) return;
    const st = state;
    runToolCalls++;
    runToolNames.add(e.toolName);
    const r = observeToolStart(st, e.toolName, e.args ?? {});
    if (r.artifact) { try { recordMaterial(st.sessionKey, st.cwd, { artifact: r.artifact }); } catch { /* 忽略 */ } }
  });

  // bash 非零退出补记(仅状态码)
  pi.on("tool_execution_end", async (event) => {
    const e = event as { toolName: string; result?: { exitCode?: number; cancelled?: boolean } };
    if (!state) return;
    observeToolEnd(state, e.toolName, e.result?.exitCode, !!e.result?.cancelled);
  });

  // 写管线: 规则段即时 + 风险信号 + 纠正信号(记账, 无模板起草) + 语义层判别(异步)
  pi.on("turn_end", async () => {
    if (!state) return;
    const st = state;
    const actions = st.turnActions.splice(0);
    if (actions.length) {
      st.recentActions.push(...actions);
      if (st.recentActions.length > 40) st.recentActions = st.recentActions.slice(-40);
    }
    const { immediate } = drainTurn(st);
    if (immediate.length) {
      const seg = buildSegment(immediate, st, "即时");
      if (seg) emitSeg(st, seg, immediate);
    }
    // 跨项目写警告: 路径属已注册项目但≠会话身份 → 提醒模型 focus(只警告不改身份)
    if (st.pendingForeignMsg) {
      const msg = st.pendingForeignMsg;
      st.pendingForeignMsg = null;
      try { pi.sendMessage({ customType: "carliber-memory", content: msg, display: true, details: {} }); } catch { /* 忽略 */ }
    }
    const sig = riskSignalOf(actions);
    if (sig && Date.now() - st.lastRiskNoteAt > 60_000) {
      st.lastRiskNoteAt = Date.now();
      try { pi.sendMessage({ customType: "carliber-memory", content: riskMessage(sig), display: true, details: {} }); } catch { /* 忽略 */ }
    }
    if (st.correctionThisRun) {
      for (const id of st.lastRunInjected.slice(0, 3)) recordFailure(id, "注入后用户仍纠正");
      // v7: 删除模板兜底起草(不再自动生成「纠正: 原话」); 双条件命中才发一句纠正信号(命中文案 AND 有工具动作或上轮有注入)
      if (actions.length > 0 || st.lastRunInjected.length > 0) {
        try {
          pi.sendMessage({
            customType: "carliber-memory",
            content: "[纠正信号] 用户纠正了你, 若这是可长期执行的准则, 请调 memorize-lesson 起草(title 一句+可执行 advice, 附 keywords 命令词); 不能照抄用户原话。",
            display: true, details: {},
          });
        } catch { /* 忽略 */ }
        st.correctionThisRun = false; // 发一次即清, 防同 run 每 turn 重复注入/重复记 failure
      }
    }
    if (actions.length) {
      const scope = st.scope;
      void judgeSemantic(actions, scope).then((res) => {
        if (!res.hits.length && !res.weak.length) return;
        const due = applySemanticOutcome(res);
        if (!due.length) return;
        const im = enqueueDue(st, due);
        if (im.length) {
          const seg = buildSegment(im, st, "即时");
          if (seg) emitSeg(st, seg, im);
        }
      }).catch(() => { /* 本地判别失败不阻断 */ });
    }
  });

  pi.on("message_end", async (event) => {
    if (!state) return;
    const e = event as { message?: { role?: string; content?: unknown } };
    const msg = e.message;
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return;
    try {
      const text = (msg.content as Array<{ type?: string; text?: string }>).filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join(" ").replace(/\s+/g, " ").trim();
      if (text) { lastAssistantText = text; recordMaterial(state.sessionKey, state.cwd, { assistantMsg: text }); }
      // 英文思考检测(ThinkingContent 块): 任一条 assistant 消息思考为英文 → 下轮注入提醒
      const think = (msg.content as Array<{ type?: string; thinking?: string }>).filter((b) => b?.type === "thinking").map((b) => String(b.thinking ?? "")).join(" ").replace(/\s+/g, " ").trim();
      if (think && isMostlyEnglish(think)) thinkLangRemind = true;
    } catch { /* 素材失败不阻断 */ }
  });

  // run 结束: 合并延迟段(回合末) + 空闲刷新交接
  pi.on("agent_end", async (_event, ctx) => {
    if (!state) return;
    const st = state;
    const c = ctx as unknown as PiCtx | undefined;
    refreshStatus(c);
    refreshTaskUi(c);
    const due = collectEnd(st);
    if (due.length) {
      const seg = buildSegment(due, st, "回合末");
      if (seg) emitSeg(st, seg, due);
    }
    st.lastRunInjected = [...st.runInjected];
    st.runInjected = [];
    // 任务未收口提醒(判定在 core/tasks.ts): 本 run 用了工具但本会话进行中任务原样未动 → 注入一次
    const stale = taskStaleMessage(runStartSnap, sessionTaskSnap(st.sessionKey, process.pid), runToolCalls, remindedTasks);
    if (stale) { try { pi.sendMessage({ customType: "carliber-memory", content: stale, display: true, details: {} }); } catch { /* 忽略 */ } }
    // 强制任务注册(2026-12-20 用户指令): 本 run 用了写/执行类工具(非问答)且本会话无进行中任务 → 注入提醒(封顶 3 次)
    const unreg = taskUnregisteredMessage(runToolNames, sessionTaskSnap(st.sessionKey, process.pid).length > 0, unregRemindCount);
    if (unreg) {
      unregRemindCount++;
      try { pi.sendMessage({ customType: "carliber-memory", content: unreg, display: true, details: {} }); } catch { /* 忽略 */ }
    }
    if (Date.now() - lastHandoffAt > HANDOFF_IDLE_MS) {
      lastHandoffAt = Date.now();
      void settleSession(st.sessionKey, st.cwd, { final: false }).catch(() => { /* 下次 */ });
    }
  });

  pi.on("session_shutdown", async () => {
    if (!state) return;
    const { sessionKey, cwd } = state;
    try {
      const child = spawn(process.execPath, [SETTLE_SCRIPT, sessionKey, cwd], { detached: true, stdio: "ignore" });
      child.unref();
    } catch {
      void settleSession(sessionKey, cwd, { final: true }).catch(() => { /* 下次开账补 */ });
    }
  });

  // ---- 工具(10) ----
  pi.registerTool({
    name: "task",
    label: "Task Ledger",
    description: "项目任务台账(跨会话持久; 项目→任务两层)。强制: 动手干活前必须先 add 注册(非问答类工作必须挂任务; 临时/无归属任务不传 project, 无项目任务合法)。每项目进行中最多 1 个, 其余排队(按 priority 降序); 一个会话同时只进行 1 个(add when=now/continue 被拒时, 先 suspend 或 done 当前任务)。列表排序: 本会话进行中置顶 → 当前项目 → 其他项目 → 无项目。任务=checklist:建任务时步骤一次性生成,接手后逐步划掉,全部划完自动归档。action: add(title,goal,steps,when,project?,priority?) | continue(id) 本会话接手 | step(id,stepDone) 划掉第 N 步 | suspend(id) 挂起回排队(解除本会话接手, 不消灭任务) | update(id,title,goal,priority) | move(id,to) 改归属 | done(id,learned?,outcome?) 完成归档(learned=本任务学到的可长期记住的一句话,可选) | cancel(id 或数组) 作废 | list(project?)",
    parameters: Type.Object({
      action: StringEnum(["add", "continue", "step", "suspend", "update", "move", "done", "cancel", "list"] as const, { description: "动作" }),
      title: Type.Optional(Type.String({ description: "add/update: 任务标题" })),
      goal: Type.Optional(Type.String({ description: "add/update: 目标/完成标准" })),
      steps: Type.Optional(Type.Array(Type.String(), { description: "add: 步骤清单,一次性拆到原子" })),
      when: Type.Optional(StringEnum(["now", "later"] as const, { description: "add 必填: now=立刻做 | later=排队" })),
      project: Type.Optional(Type.String({ description: "add: 显式指定项目名/别名; list: 只列该项目" })),
      to: Type.Optional(Type.String({ description: "move: 目标项目名/别名 或 none(无项目)" })),
      id: Type.Optional(Type.Union([Type.Number(), Type.Array(Type.Number())], { description: "任务 ID(T 后的数字); cancel 可传数组" })),
      stepDone: Type.Optional(Type.Number({ description: "step: 划掉第 N 步" })),
      priority: Type.Optional(Type.Number({ description: "add: 1-9, 大的先做(默认 1); update: 改排队任务的优先级(1-9)" })),
      learned: Type.Optional(Type.String({ description: "done/step 归档: 可长期记住的一句话, 没有就不填" })),
      outcome: Type.Optional(Type.String({ description: "done/step 归档: 结果一句话" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const c = ctx as unknown as PiCtx | undefined;
      const cwd = c?.cwd ?? state?.cwd ?? process.cwd();
      const key = state?.sessionKey ?? "ephemeral";
      const wm = c?.model?.id ?? writerModel();
      const text = executeTaskAction(params, { key, cwd, writerModel: wm, pid: process.pid });
      refreshTaskUi(c);
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "project",
    label: "Project Ledger",
    description: "项目台账与会话项目切换。用户告知项目名/中文名/描述/别名时立即 update。**会话当前项目独立于任务**(任务挂靠是任务自己的字段, 互不改写): 用户需求指向的项目≠当前会话项目时, 你(模型)先 focus 切换会话当前项目, 之后任务挂靠/装载段显示/dock 都跟着走; 任务 add/done/suspend 永不改会话项目。action: focus(模型判断切换会话当前项目, name 必填) | get(name?) | list | update(name, names?, description?, kind?, repo?, paths?) | add(name, names?, description?, kind?, repo?, paths?) | rm | 字段: names=逗号分隔的所有名称(全量替换, 全部等权); kind=work|personal|infra|misc",
    parameters: Type.Object({
      action: StringEnum(["focus", "get", "list", "update", "add", "rm"] as const, { description: "动作; focus=模型判断切换会话当前项目" }),
      name: Type.Optional(Type.String({ description: "项目名/任一叫法" })),
      names: Type.Optional(Type.String({ description: "逗号分隔的全部名称/叫法(全量替换, 等权)" })),
      description: Type.Optional(Type.String({ description: "一句话描述" })),
      kind: Type.Optional(StringEnum(["work", "personal", "infra", "misc"] as const, { description: "项目类型" })),
      paths: Type.Optional(Type.String({ description: "逗号分隔的源目录路径" })),
      repo: Type.Optional(Type.String({ description: "svn/git 地址" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const c = ctx as unknown as PiCtx | undefined;
      const cwd = c?.cwd ?? state?.cwd ?? process.cwd();
      // focus: 模型按用户需求判断的会话项目切换(独立于任务; 写 sessions 表持久, 恢复会话/压缩后仍持有)
      if (params.action === "focus") {
        const proj = findProjectByName(params.name ?? "");
        if (!proj) return { content: [{ type: "text", text: `Error: 未找到项目 "${params.name}"(先 project list 核对名称/又名)` }], details: {} };
        if (state) {
          state.projectId = proj.id;
          try { getDb().prepare("UPDATE sessions SET project_id = ? WHERE session_key = ?").run(proj.id, state.sessionKey); } catch { /* 持久化失败不阻断内存切换 */ }
        }
        refreshTaskUi(c);
        return { content: [{ type: "text", text: `会话当前项目已切换: ${proj.slug} [${proj.kind}]${proj.names.filter((n) => n !== proj.slug).length ? ` (又名: ${proj.names.filter((n) => n !== proj.slug).join(" / ")})` : ""} · 路径: ${proj.paths[0] ?? ""}` }], details: {} };
      }
      return { content: [{ type: "text", text: projectAction(params, { cwd, scope: state?.scope }) }], details: {} };
    },
  });

  pi.registerTool({
    name: "retain",
    label: "Retain Fact",
    description: "把一条以后会用得到的事实/偏好/决策写入记忆库(免审, 直接生效)。只记将来会被用到的(环境/口径/决策/偏好), 不记过程细节; 重复或包含关系的内容自动去重(recall++)不新建。content 一句话; tags 可选; scope 默认当前项目, 'global' 为全局。两维分档(2026-12-20): ①作用域 scope(项目/全局); ②注入方式 inject: 'always'=主动注入(装载段常驻, 每轮自动带, 不参与曝光衰减/预算淘汰) | 默认='recall'(仅召回, 预算装+recall 查)。", 
    parameters: Type.Object({
      content: Type.String({ description: "事实一句话" }),
      tags: Type.Optional(Type.String({ description: "标签, 逗号分隔: preference|env|entity|decision" })),
      scope: Type.Optional(Type.String({ description: "默认当前项目 scope; 'global' 为全局" })),
      inject: Type.Optional(StringEnum(["always", "recall"] as const, { description: "always=主动注入(常驻装载段); recall=仅召回(默认)" })),
      valid_until: Type.Optional(Type.String({ description: "时效到期时间, ISO 8601" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const scope = params.scope?.trim() || state?.scope || "none";
      const wm = (ctx as unknown as PiCtx | undefined)?.model?.id ?? writerModel();
      const r = retainFact(params.content, params.tags ?? null, scope, params.valid_until ?? null, params.inject, wm);
      return { content: [{ type: "text", text: r.status === "created" ? `已记住 ${r.id} (${scope}${params.inject === "always" ? ", 主动注入" : ""})` : `已有相近记忆 ${r.id}, 已强化, 未新建` }], details: {} };
    },
  });

  pi.registerTool({
    name: "recall",
    label: "Recall",
    description: "找东西的唯一入口, 七类一起查: 会话 / 任务 / 日记 / 记忆 facts / 教训 / 项目 / 对话原文(messages 全文)。凡「上次/之前/说过/在哪/谁让你」类问题必须先调本工具, 禁止扫目录或翻会话目录。architecture/设计/重写后 也先 recall。",
    parameters: Type.Object({ query: Type.String({ description: "关键词; 多个词用空格分开" }) }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: await searchAllAsync(params.query, { scope: state?.scope ?? "none" }) }], details: {} };
    },
  });

  pi.registerTool({
    name: "forget",
    label: "Forget",
    description: "撤下一条记忆或教训(用户说「这条不对」「别再提 X」时用; 归档不物理删除)。传 id(f:… 事实)、content 关键词(模糊匹配事实内容)或 title 关键词(匹配教训标题)。",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "事实 id, 如 f:…" })),
      content: Type.Optional(Type.String({ description: "事实内容关键词(模糊匹配)" })),
      title: Type.Optional(Type.String({ description: "教训标题关键词" })),
    }),
    async execute(_id, params) {
      const scope = state?.scope ?? "none";
      if (params.id) {
        const ok = archiveFact(params.id);
        return { content: [{ type: "text", text: ok ? `已归档记忆 ${params.id}` : `Error: 无 active 事实 ${params.id}` }], details: {} };
      }
      if (params.content) {
        const hits = searchFacts(params.content).filter((f) => f.status === "active" && (f.scope === "global" || f.scope === scope));
        if (!hits.length) return { content: [{ type: "text", text: `Error: 无匹配的生效事实「${params.content}」` }], details: {} };
        if (hits.length > 1) {
          return { content: [{ type: "text", text: `命中 ${hits.length} 条, 给精确关键词或直接传 id:\n${hits.map((f) => `- [${f.id}] ${f.content}`).join("\n")}` }], details: {} };
        }
        archiveFact(hits[0].id);
        return { content: [{ type: "text", text: `已归档记忆 ${hits[0].id} ${hits[0].content}` }], details: {} };
      }
      if (params.title) {
        const l = searchLessons(params.title).find((x) => x.status === "active" && (x.scope === "global" || x.scope === scope));
        if (!l) return { content: [{ type: "text", text: `Error: 无匹配的生效教训「${params.title}」` }], details: {} };
        rejectLesson(l.id, "用户一句话否决");
        return { content: [{ type: "text", text: `已撤下教训「${l.title}」, 30 天内不再自动加回` }], details: {} };
      }
      return { content: [{ type: "text", text: "Error: id、content 或 title 必填" }], details: {} };
    },
  });

  pi.registerTool({
    name: "resolve",
    label: "Resolve Conflict",
    description: "裁决冲突记忆: 两条事实矛盾并存时选定保留哪条; 被选条生效, 同组对立条归档。用户一句话说了留哪个就调它。",
    parameters: Type.Object({ id: Type.String({ description: "保留的事实 id" }) }),
    async execute(_id, params) {
      const r = resolveConflict(params.id);
      return { content: [{ type: "text", text: "error" in r ? `Error: ${r.error}` : `已裁决, 共处理 ${r.resolved} 条` }], details: {} };
    },
  });

  pi.registerTool({
    name: "diary",
    label: "Diary",
    description: "工作日记: 只要是干活了都记(含不值得登台账的简单任务)。一个工作单元一条, 同 task_id 或同会话 30min 内同项目标题相似自动合并。action: add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id, ids) 并条 | list(days?,project?)",
    parameters: Type.Object({
      action: StringEnum(["add", "update", "merge", "list"] as const, { description: "动作" }),
      text: Type.Optional(Type.String({ description: "add/update: 一句话概括做了什么" })),
      outcome: Type.Optional(Type.String({ description: "add/update: 结果/结论" })),
      minutes: Type.Optional(Type.Number({ description: "add/update: 工时(分钟)" })),
      project: Type.Optional(Type.String({ description: "add/list: 项目名/别名" })),
      id: Type.Optional(Type.Number({ description: "update/merge: 目标条目号" })),
      ids: Type.Optional(Type.Array(Type.Number(), { description: "merge: 并入 id 的条目号" })),
      days: Type.Optional(Type.Number({ description: "list: 近 N 天(默认 3)" })),
    }),
    async execute(_id, params) {
      const key = state?.sessionKey ?? "ephemeral";
      const cwd = state?.cwd ?? process.cwd();
      const projectId = state?.projectId ?? null;   // 日记归属=会话当前项目(focus 值, 不从 cwd 推)
      return { content: [{ type: "text", text: diaryAction(params, { key, projectId, writerModel: writerModel() }) }], details: {} };
    },
  });

  pi.registerTool({
    name: "memorize-lesson",
    label: "Memorize Lesson",
    description: "被用户纠正、或发现自己反复犯同一类错时, 当场起草一条教训: 过门禁即生效(无需任何人审批), 下次命中自动注入; 新生效的教训会在用户下次开口时被告知。只有用户说了「以后每次都提醒」才传 resident=true 常驻每轮; 无命令词不是常驻理由(语义通道按相关度命中)。keywords=能匹配 bash 命令/文件路径的 2-4 个词(给不出就不填)。",
    parameters: Type.Object({
      title: Type.String({ description: "教训标题(一句话, 如 'sed -i 脚本改文件')" }),
      advice: Type.String({ description: "可执行指令, ≤3 行" }),
      severity: Type.Optional(Type.String({ description: "low|medium|high(agent 起草上限 high)" })),
      keywords: Type.Optional(Type.Array(Type.String(), { description: "触发关键词数组, 如 ['svn delete','生产库']; 避免裸词 write/cp/ssh" })),
      resident: Type.Optional(Type.Boolean({ description: "true=每轮常驻提醒(用户说「以后每次都提醒」时)" })),
    }),
    async execute(_id, params) {
      if (!state) return { content: [{ type: "text", text: "Error: 会话未初始化" }], details: {} };
      const origin = params.resident || state.correctionThisRun ? "correction" : "agent";
      const r = insertLesson({
        title: params.title, advice: params.advice, severity: params.severity ?? "medium",
        keywords: params.keywords, resident: params.resident === true, scope: state.scope, origin,
        lastUserMessage: state.lastUserMessage, writerModel: writerModel(),
      });
      if (!r.ok) {
        const dup = r.dupOf ? getLesson(r.dupOf) : undefined;
        return { content: [{ type: "text", text: `未写入: ${r.reason}${dup ? `(已有「${dup.title}」)` : ""}` }], details: {} };
      }
      return { content: [{ type: "text", text: `已记下并生效: ${params.title}` }], details: {} };
    },
  });

  pi.registerTool({
    name: "context_note",
    label: "重要内容笔记",
    description: "保存/管理当前会话「重要内容」原文, 独立外存, 上下文压缩后自动注入回模型, 不依赖摘要; 压缩后必须保留的细节都该存: 精确路径:行号、用户原话/硬约束、关键决策及理由、未完成下一步、验证基线数字、环境坐标; 随做随存, 不要等压缩前才存; action: add(text) | list | remove(id) | clear",
    parameters: Type.Object({
      action: StringEnum(["add", "list", "remove", "clear"] as const, { description: "动作" }),
      text: Type.Optional(Type.String({ description: "add: 重要内容原文 (≤2000 字)" })),
      id: Type.Optional(Type.String({ description: "remove: 笔记 id (n:…)" })),
    }),
    promptSnippet: "context_note(action,text?,id?): 保存重要内容原文, 压缩后自动注入",
    async execute(_id, params) {
      try {
        const key = state?.sessionKey ?? "";
        const cwd = state?.cwd ?? process.cwd();
        const scope = state?.scope ?? "none";
        if (params.action === "add") {
          const r = addContextNote({ text: params.text ?? "", sessionKey: key, cwd, scope });
          if (!r.ok) return { content: [{ type: "text", text: `Error: ${r.error}` }], details: {} };
          const n = listContextNotes(key).length;
          const text = r.deduped
            ? `相同内容已存在, 未新建 (${r.note.id}), 本会话共 ${n} 条`
            : `已保存重要内容 (${r.note.id}), 本会话共 ${n} 条; 压缩完成后会自动注入回上下文`;
          return { content: [{ type: "text", text }], details: {} };
        }
        if (params.action === "list") {
          const notes = listContextNotes(key);
          const text = notes.length ? notes.map((n, i) => `${i + 1}. (${n.id}) ${n.text}`).join("\n") : "本会话暂无已保存的重要内容。";
          return { content: [{ type: "text", text }], details: {} };
        }
        if (params.action === "remove") {
          const id = params.id?.trim();
          if (!id) return { content: [{ type: "text", text: "Error: 需要 id" }], details: {} };
          const ok = removeContextNote(id, key);
          return { content: [{ type: "text", text: ok ? `已删除 ${id}` : `未找到 ${id}` }], details: {} };
        }
        const cleared = clearContextNotes(key);
        return { content: [{ type: "text", text: `已清空本会话重要内容 (${cleared} 条)` }], details: {} };
      } catch (err) {
        return { content: [{ type: "text", text: `Error: ${(err as Error).message}` }], details: {} };
      }
    },
  });

  pi.registerTool({
    name: "context_compact",
    label: "压缩上下文",
    description: "向用户提议压缩当前会话上下文(插件不发起压缩动作, 压缩由用户 /compact 或 pi 原生自动压缩执行); 要保留的细节先 context_note add, 压缩后会自动注入回上下文; 三档递进(绝对 tokens, 装载段预算行会动态报档): 过 200k 开始准备(规划收口点, 关键细节先存档), 过 350k 软上限(最好不超过, 建议用户 /compact), 超 500k 硬警告(立即建议用户 /compact); instructions 可选, 写给用户看的本次摘要重点建议",
    parameters: Type.Object({
      instructions: Type.Optional(Type.String({ description: "可选: 本次摘要特别要保留的重点" })),
    }),
    promptSnippet: "context_compact(instructions?): 向用户提议压缩(插件不发起, 用户 /compact)",
    async execute(_id, params) {
      const instr = params.instructions?.trim();
      const msg = `已向用户提议压缩${instr ? `(重点建议: ${instr})` : ""}; 压缩动作由用户 /compact 执行(插件不发起); 要保留的细节先 context_note add。`;
      return { content: [{ type: "text", text: msg }], details: {} };
    },
  });

  registerMemoryCommands(pi, {
    getKey: () => state?.sessionKey ?? "",
    getCwd: () => state?.cwd ?? process.cwd(),
    getScope: () => state?.scope ?? "none",
    openPanel: async (ctx) => { if (ctx) await openPanel(ctx as unknown as PiCtx); },
  });

  pi.registerCommand("autonomy", {
    description: "carliber-memory: 切换自主模式(模型停下问继续/零工具光说不练时自动续; footer 右下角红绿状态字)",
    handler: async (_args, ctx) => { toggleAutonomy(ctx as unknown as PiCtx); },
  });
}
