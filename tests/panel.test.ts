/**
 * tests/panel.test.ts — 任务面板布局(F 常驻浮层 dock + /tasks 对话框): 折行/宽度对齐/视口滚动/鼠标命中/高亮/键位动作/优先级
 * 运行: CARLIBER_TEST=1 CARLIBER_STATE_DIR=<沙箱> node tests/panel.test.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-panel-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";
// 测试永不碰真会话目录: jsonl 也写沙箱
process.env.CARLIBER_PI_SESSIONS_DIR = join(process.env.CARLIBER_STATE_DIR, "pi-sessions");

const T = await import("../extension/core/tasks.ts");
const P = await import("../extension/core/panel.ts");
const SC = await import("../extension/core/scope.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}
const flat = (row: P.Seg[]) => row.map((s) => s.t).join("");
const flats = (rows: P.Seg[][]) => rows.map(flat);
const widths = (rows: P.Seg[][], w: number) => rows.every((r) => P.dispWidth(flat(r)) === w);
const key = "sPanel"; const ctx = { key, cwd: "/tmp/panel", writerModel: "test" };
const BIG = 1000;   // 不超高
// dock 视图(本会话 key); dialog 视图(可选中)
const dock = (st: P.PanelState, maxRows = BIG) => { st.min = false; return P.panelView(st, P.DOCK_WIDTH, { interactive: false, key }, "dock", maxRows); };   // 完整布局测试(min 默认 true=平时一行, 见末尾摘要行用例)
const dlg = (st: P.PanelState, maxRows = BIG) => P.panelView(st, P.DIALOG_WIDTH, { interactive: true, key }, "dlg", maxRows);

// ---------- 宽度口径 ----------
t("dispWidth: 中文=2 ASCII=1 框线/块符/箭头=1", P.dispWidth("中") === 2 && P.dispWidth("ab") === 2 && P.dispWidth("╭│─├└") === 5 && P.dispWidth("█▓░●○✓▣▫→←…") === 11);
t("cut: 超宽截断带 … 且宽度不超", P.dispWidth(P.cut("一二三四五六", 7)) <= 7 && P.cut("一二三四五六", 7).endsWith("…") && P.cut("abc", 5) === "abc");

// ---------- wrapText ----------
const zh = "一二三四五六七八九十"; const wz = P.wrapText(zh, 6);
t("wrapText: 中文按列宽切, 每段不超宽, 拼回等于原文, 段数为 4", wz.length === 4 && wz.every((p) => P.dispWidth(p) <= 6) && wz.join("") === zh, JSON.stringify(wz));
t("wrapText: 不拆宽字符(剩 1 列放不下就换行)", (() => { const r = P.wrapText("一二三", 5); return r.length === 2 && r[0] === "一二" && r[1] === "三"; })(), JSON.stringify(P.wrapText("一二三", 5)));
const we = P.wrapText("alpha beta gamma delta epsilon", 11);
t("wrapText: 英文在词边界断, 词放得下就不切", we.join(" ") === "alpha beta gamma delta epsilon" && we.length === 3 && we[0] === "alpha beta" && we[1] === "gamma delta" && we.every((p) => p.length <= 11), JSON.stringify(we));
t("wrapText: 恰好等宽不折 / 空串给一个空段 / 超长单词硬切", P.wrapText("abcde", 5).length === 1 && P.wrapText("", 5).length === 1 && P.wrapText("abcdefghijklmnop", 5).join("") === "abcdefghijklmnop");

// ---------- 尺寸口径 ----------
t("dockMaxRows: 终端行数×50%, 最少 6", P.dockMaxRows(30) === 15 && P.dockMaxRows(40) === 20 && P.dockMaxRows(8) === 6, `${P.dockMaxRows(30)}/${P.dockMaxRows(40)}/${P.dockMaxRows(8)}`);
t("dialogMaxRows: 终端行数×70% 且不超 行数-2", P.dialogMaxRows(40) === 28 && P.dialogMaxRows(10) === 7 && P.dialogMaxRows(2) === 1, `${P.dialogMaxRows(40)}/${P.dialogMaxRows(10)}/${P.dialogMaxRows(2)}`);
t("overlay 尺寸: 宽按终端百分比 + 最小列数", P.DOCK_OVERLAY_SIZE.width === "40%" && P.DOCK_OVERLAY_SIZE.minWidth === P.DOCK_WIDTH && P.DIALOG_OVERLAY_SIZE.minWidth === P.DIALOG_WIDTH);

// ---------- 空台账 ----------
{
  const st = P.newPanelState();
  const v = dock(st);
  t("无任务: 全量行 [] / 视图占位一行(不再空) / 滚动状态归零", P.panelRows(st, P.DOCK_WIDTH, { interactive: false }).length === 0 && v.rows.length === 1 && st.scroll.dock.viewport === 0 && st.scroll.dock.max === 0);
  const g = P.panelView(st, P.DIALOG_WIDTH, { interactive: true, key }, "dlg", 100);
  t("无任务: 对话框一行「无任务 0/0 无步骤」; dock 空态也一行(点击可开面板: panelClick y=0 → restore)", g.rows.length === 1 && flats(g.rows)[0].includes("无任务 0/0 无步骤")
    && (() => { const d = P.panelView(P.newPanelState(), P.DOCK_WIDTH, { interactive: false, key }, "dock", 100); return d.rows.length === 1 && flats(d.rows)[0].includes("无任务 0/0 无步骤"); })()
    && P.panelClick(P.newPanelState(), P.DOCK_WIDTH, { interactive: false, key }, "dock", 0) === "restore", flats(g.rows)[0] ?? "(空)");
}

// ---------- 建任务: T1 active(3 步) + T2 queued ----------
T.executeTaskAction({ action: "add", title: "解析模型格式并导出 glTF", steps: ["解包资产清单", "解析 PAF/PMF", "导出 glTF"], when: "now" }, ctx);
T.executeTaskAction({ action: "add", title: "排队任务", when: "later" }, ctx);
const id1 = T.listTasks()[0].id; const id2 = T.listTasks()[1].id;

const st = P.newPanelState();
const d0 = flats(dock(st).rows);
t("折叠 dock: 顶行 任务计数 + 底行提示(/tasks)", d0[0].startsWith("╭─ 任务 2") && d0[d0.length - 1].includes("/tasks"));
t("折叠 dock: active 两行(标题行 [0/3] + 进度行 条+百分比+本会话)", d0.some((l) => l.includes(`▣ T${id1} `) && l.includes("[0/3]")) && d0.some((l) => l.includes("▓░░░░░░░") && l.includes("0%") && l.includes("本会话")));
t("折叠 dock: queued 一行带 排队 + 顺序号 + 优先级", d0.some((l) => l.includes("▫ ") && l.includes("排队任务") && l.includes("排队 #1 p1")) && d0.filter((l) => l.includes("排队任务")).length === 1, d0.join(" | "));
t("折叠 dock: 不含步骤文本", !d0.some((l) => l.includes("解包资产清单")));
t("dock 每行宽度==DOCK_WIDTH", widths(dock(st).rows, P.DOCK_WIDTH), JSON.stringify(d0.map((l) => P.dispWidth(l))));
const g0 = flats(dlg(st).rows);
t("dialog 每行宽度==DIALOG_WIDTH", widths(dlg(st).rows, P.DIALOG_WIDTH), JSON.stringify(g0.map((l) => P.dispWidth(l))));
t("dialog: 宽标题完整显示 + 计数", g0.some((l) => l.includes(`▣ T${id1} 解析模型格式并导出 glTF`) && l.includes("[0/3]")));
t("dialog: 选中行有 → 标记, dock 无", g0.some((l) => l.startsWith("│ → ")) && !d0.some((l) => l.includes("→ ")));
t("dialog: 底行键位提示(esc/回车/优先级/翻页)", g0[g0.length - 1].includes("esc") && g0[g0.length - 1].includes("回车") && g0[g0.length - 1].includes("优先级") && g0[g0.length - 1].includes("PgUp") && !g0[g0.length - 1].includes("…"), g0[g0.length - 1]);

// ---------- 展开 / 折叠 ----------
P.panelAction(st, "toggle", ctx);
const d1 = flats(dock(st).rows);
t("展开: 步骤行 ✓/●/○ 与 ← 下一步标记", d1.some((l) => l.includes("✓ 1 解包资产清单")) === false && d1.some((l) => l.includes("● 1 解包资产清单") && l.includes("←")) && d1.some((l) => l.includes("○ 2 解析 PAF/PMF")) && d1.some((l) => l.includes("└")));
t("展开 dock 每行宽度==DOCK_WIDTH", widths(dock(st).rows, P.DOCK_WIDTH));
P.panelAction(st, "collapse", ctx);
t("collapse: 步骤消失", !flats(dock(st).rows).some((l) => l.includes("解包资产清单")));

// ---------- 折行: 长标题(不再截成 …) ----------
const LONG = "很长的标题".repeat(15);
T.executeTaskAction({ action: "add", title: LONG, when: "later" }, ctx);
const stL = P.newPanelState();
const dL = flats(dock(stL).rows);
const hL = dL.findIndex((l) => l.includes("▫ ") && l.includes("很长"));
const titleParts = [dL[hL].slice(dL[hL].indexOf("很长"), dL[hL].indexOf(" · 排队"))];
for (let j = hL + 1; j < dL.length && !/[▫▣╰]/.test(dL[j]); j++) titleParts.push(dL[j].slice(2, -2).trim());
t("长标题: 折行完整显示, 无 …", titleParts.join("").replace(/ /g, "") === LONG && !dL.some((l) => l.includes("…")), `${titleParts.join("").length}/${LONG.length} ${JSON.stringify(titleParts)}`);
t("长标题: 折行后每行宽度==DOCK_WIDTH 且折成多行", widths(dock(stL).rows, P.DOCK_WIDTH) && dL.length > 10, JSON.stringify(dL.map((l) => P.dispWidth(l))));
const headL = dL.find((l) => l.includes("▫ ") && l.includes("很长"))!;
const contL = dL[dL.indexOf(headL) + 1];
t("长标题: 首行带前缀+排队信息, 续行缩进到标题列", headL.includes("排队 #2 p1") && !!contL && contL.search(/[^│ ]/) === headL.indexOf("很") && !contL.includes("▫"), JSON.stringify([headL, contL]));

// ---------- 长步骤 + 高亮: 别的会话正在进行的任务(未接手)全暗色 ----------
const LONGSTEP = "这是一个非常非常长的步骤文本用来验证折行显示是否完整没有省略号".repeat(2);
T.executeTaskAction({ action: "add", title: "别的会话的任务", steps: [LONGSTEP], when: "now" }, { key: "otherSession", cwd: "/tmp/panel", writerModel: "test" });
const oId = T.listTasks().find((x) => x.title === "别的会话的任务")!.id;
const dark = (rows: P.Seg[][]) => rows.every((r) => r.every((s) => s.c === "dim" || s.c === "muted"));
const s5 = P.newPanelState(); s5.expanded.add(oId);
const v5 = dock(s5); const d5 = flats(v5.rows);
const i5 = d5.findIndex((l) => l.includes(`T${oId} `));
const joined6 = d5.map((l) => l.slice(2, -2)).join("").replace(/[ ←]/g, "");
t("长步骤: 折行完整显示, 无 …", joined6.includes(LONGSTEP) && !d5.some((l) => l.includes("…")));
const stepHead = d5.find((l) => l.includes("└ "))!, stepCont = d5[d5.indexOf(stepHead) + 1];
t("长步骤: 续行缩进到步骤文本列(与首行文本同列), 不带前缀符号", !!stepHead && !!stepCont && stepHead.indexOf("这是") > 0 && stepCont.search(/[^│ ]/) === stepHead.indexOf("这是") && !/[├└●○✓]/.test(stepCont), JSON.stringify([stepHead, stepCont]));
const oRows = v5.rows.filter((_r, i) => i >= i5 && i <= d5.indexOf(d5.find((l, j) => j > i5 && l.includes("└ "))!));
t("高亮: dock 里非本会话 active 任务的 标题/进度/步骤 行只有 dim/muted", i5 > 0 && oRows.length >= 3 && dark(oRows), JSON.stringify(oRows));
const g5 = flats(dlg(s5).rows); const j5 = g5.findIndex((l) => l.includes(`T${oId} `));
const g5rows = dlg(s5).rows;
t("高亮: 对话框里非本会话任务行同样只有 dim/muted", j5 > 0 && dark(g5rows.slice(j5, j5 + 2)), JSON.stringify(g5rows.slice(j5, j5 + 2)));
const v5b = v5.rows; const iMine = flats(v5b).findIndex((l) => l.includes(`▣ T${id1} `));
t("高亮: 本会话 active 任务保留 accent(▣/T 号/▓) + text(标题)", iMine > 0 && v5b[iMine].some((s) => s.c === "accent") && v5b[iMine].some((s) => s.c === "text") && v5b[iMine + 1].some((s) => s.c === "accent" && s.t.includes("▓")));

// ---------- 视口滚动: 内容超过高度上限 ----------
for (let i = 0; i < 20; i++) T.executeTaskAction({ action: "add", title: `批量 ${i}`, when: "later" }, ctx);
T.executeTaskAction({ action: "add", title: "多步任务", steps: Array.from({ length: 12 }, (_, i) => `步骤${i + 1}`), when: "now" }, { key: "other2", cwd: "/tmp/panel", writerModel: "test" });
const aId = T.listTasks().find((x) => x.title === "多步任务")!.id;
const sK = P.newPanelState(); sK.expanded.add(aId);
const all = flats(P.panelRows(sK, P.DOCK_WIDTH, { interactive: false, key }));
const full = dock(sK);                       // 不超高: 全显示, 无滚动条
t("不超高: 全量显示, 行数 = 全量行, 无滚动条, panelScroll 不动", full.rows.length === all.length && all.length > 12 && flats(full.rows).slice(1, -1).every((l) => l.endsWith(" │")) && !P.panelScroll(sK, "dock", 5) && sK.scroll.dock.max === 0, `${full.rows.length}/${all.length}`);
const vK = dock(sK, 10); const k0 = flats(vK.rows);      // 上限 10 行 → 内容区 8 行
t("超高: 视图行数 == 上限, 顶/底行固定, viewport=8, max>0", vK.rows.length === 10 && k0[0].startsWith("╭─") && k0[9].includes("/tasks") && sK.scroll.dock.viewport === 8 && sK.scroll.dock.max === all.length - 10, `${vK.rows.length} vp=${sK.scroll.dock.viewport} max=${sK.scroll.dock.max}`);
t("超高: 滑块在顶部(第 1 行 █), 其余轨道 ┃", k0[1].endsWith(" █") && k0.slice(2, 9).every((l) => l.endsWith(" ┃")), JSON.stringify(k0.map((l) => l.slice(-2))));
const strip = (l: string) => l.slice(0, -2);   // 去掉右缘(滚动条替换了右框线)
t("超高: 视图内容 = 全量行按 offset 切片", k0.slice(1, 9).map(strip).join("|") === all.slice(1, 9).map(strip).join("|"));
t("panelScroll +3 → offset 3, 视图跟着移", P.panelScroll(sK, "dock", 3) && sK.scroll.dock.offset === 3 && flats(dock(sK, 10).rows).slice(1, 9).map(strip).join("|") === all.slice(4, 12).map(strip).join("|"));
t("panelScroll 越界钳位: -100 → 0 且再向上不动", P.panelScroll(sK, "dock", -100) && sK.scroll.dock.offset === 0 && !P.panelScroll(sK, "dock", -1));
t("panelScroll 到底: +10^6 → max, 滑块在底部, 视图末行 = 全量倒数第 2 行", P.panelScroll(sK, "dock", 1e6) && sK.scroll.dock.offset === sK.scroll.dock.max && !P.panelScroll(sK, "dock", 1) && (() => { const k = flats(dock(sK, 10).rows); return k[8].endsWith(" █") && k.slice(1, 8).every((l) => l.endsWith(" ┃")) && strip(k[8]) === strip(all[all.length - 2]); })(), flats(dock(sK, 10).rows)[8]);
sK.scroll.dock.offset = 1e6;
t("offset 越界 → 下一次 panelView 自动回落", dock(sK, 10) && sK.scroll.dock.offset === sK.scroll.dock.max);
sK.expanded.delete(aId);
t("内容变短 → offset 回落到新的 max", (() => { const v = dock(sK, 10); return sK.scroll.dock.offset === sK.scroll.dock.max && sK.scroll.dock.max === all.length - 12 - 10; })(), `offset=${sK.scroll.dock.offset} max=${sK.scroll.dock.max}`);
t("视口行宽 == DOCK_WIDTH(滚动条不占宽度)", widths(dock(sK, 10).rows, P.DOCK_WIDTH));

// ---------- 鼠标点击(panelClick): 视口坐标 + 偏移 ----------
const oDock = { interactive: false as const, key };
const s3 = P.newPanelState();
let r3 = dock(s3).rows.length;
t("click 越界(y<0 / y>行数) → null", P.panelClick(s3, P.DOCK_WIDTH, oDock, "dock", -1) === null && P.panelClick(s3, P.DOCK_WIDTH, oDock, "dock", r3) === null);
t("click 顶行(框线) → \"min\"(收起), 不改展开集", P.panelClick(s3, P.DOCK_WIDTH, oDock, "dock", 0) === "min" && s3.expanded.size === 0);
t("✕按钮: 对话框顶行右端(x≥w-7) → \"close\", 左端 null; 任务行不受影响(仍返回任务 id)", (() => { const s = P.newPanelState(); const o = { interactive: true as const, key }; return P.panelClick(s, P.DIALOG_WIDTH, o, "dlg", 0, P.DIALOG_WIDTH - 5) === "close" && P.panelClick(s, P.DIALOG_WIDTH, o, "dlg", 0, P.DIALOG_WIDTH - 1) === "close" && P.panelClick(s, P.DIALOG_WIDTH, o, "dlg", 0, 2) === null && typeof P.panelClick(s, P.DIALOG_WIDTH, o, "dlg", 1) === "number"; })());
t("✕按钮: 顶行含 ✕ 且行宽==DIALOG_WIDTH", (() => { const s = P.newPanelState(); const r = flats(P.panelView(s, P.DIALOG_WIDTH, { interactive: true, key }, "dlg", 100).rows); return r[0].includes("✕") && P.dispWidth(r[0]) === P.DIALOG_WIDTH; })(), (() => { const s = P.newPanelState(); return flats(P.panelView(s, P.DIALOG_WIDTH, { interactive: true, key }, "dlg", 100).rows)[0]; })());
const dlgBottom = dlg(s3).rows.length - 1;
t("click dock 底行(/tasks 面板) → \"panel\"", P.panelClick(s3, P.DOCK_WIDTH, oDock, "dock", r3 - 1) === "panel", `r3=${r3} vp=${s3.scroll.dock.viewport}`);
t("click 对话框底行 → null(与渲染同宽)", P.panelClick(s3, P.DIALOG_WIDTH, { interactive: true, key }, "dlg", dlgBottom) === null, `y=${dlgBottom} vp=${s3.scroll.dlg.viewport}`);
const hit1 = dock(s3); const firstTask = hit1.owner[1]!;
t("click 任务行 → 返回该任务 id 并展开; 再点同行 → 折叠", P.panelClick(s3, P.DOCK_WIDTH, oDock, "dock", 1) === firstTask && s3.expanded.has(firstTask) && P.panelClick(s3, P.DOCK_WIDTH, oDock, "dock", 1) === firstTask && !s3.expanded.has(firstTask));
// 滚动后点击: 命中的应是「视口行 + offset」对应的全量行
const sC = P.newPanelState(); sC.expanded.add(aId); dock(sC, 10);
P.panelScroll(sC, "dock", 2);
const vC = dock(sC, 10);
const want = vC.owner[3];
t("滚动后 click 视口第 3 行 → 命中 offset 后的那一行(同一任务), 且切换展开", want != null && P.panelClick(sC, P.DOCK_WIDTH, oDock, "dock", 3) === want && sC.expanded.has(want) === false, `want=${want} owner=${JSON.stringify(vC.owner)}`);
t("超高时 click 底行仍是 \"panel\"(视口最后一行)", P.panelClick(sC, P.DOCK_WIDTH, oDock, "dock", 9) === "panel");

// ---------- 对话框: 选中项滚入视口 + 翻页 ----------
const sP = P.newPanelState(); sP.expanded.add(aId);
const ids = T.listTasks().map((x) => x.id);
sP.selected = ids.length - 1;                 // 最后一个任务(批量 19)
const vP = dlg(sP, 10);
t("选中末尾任务 → 对话框自动滚到它", sP.scroll.dlg.offset > 0 && flats(vP.rows).some((l) => l.includes("批量 19")), `offset=${sP.scroll.dlg.offset}`);
const before = sP.scroll.dlg.offset;
P.panelAction(sP, "page-up", ctx);
t("page-up: 往上翻一屏", sP.scroll.dlg.offset < before, `${before} → ${sP.scroll.dlg.offset}`);
const mid = sP.scroll.dlg.offset;
P.panelAction(sP, "page-down", ctx);
t("page-down: 往下翻一屏(直到 max)", sP.scroll.dlg.offset > mid && sP.scroll.dlg.offset <= sP.scroll.dlg.max, `${mid} → ${sP.scroll.dlg.offset} max=${sP.scroll.dlg.max}`);
t("翻页后渲染: 选中项仍可见(自动滚入视口)", flats(dlg(sP, 10).rows).some((l) => l.includes("批量 19")));

// ---------- 优先级: 排队任务可改, 顺序号随之变 ----------
const sR = P.newPanelState();
sR.selected = ids.indexOf(id2);               // T2 排队 p1
const mUp = P.panelAction(sR, "prio-up", ctx);
t("prio-up: 排队任务 p1 → p2(写库)", T.getTask(id2)!.priority === 2 && !!mUp && /优先级 1 → 2/.test(mUp), mUp ?? "null");
P.panelAction(sR, "prio-up", ctx);
const dR = flats(dock(sR).rows);
t("p=3 的排队任务排到排队第一位(#1)", T.getTask(id2)!.priority === 3 && dR.some((l) => l.includes("排队任务") && l.includes("#1 p3")), dR.filter((l) => l.includes("排队")).join(" | "));
T.executeTaskAction({ action: "update", id: id2, priority: 9 }, ctx);
t("prio 到顶: p9 再 up → 提示已是 9, 不写库", /已是 9/.test(P.panelAction(sR, "prio-up", ctx) ?? "") && T.getTask(id2)!.priority === 9, P.panelAction(sR, "prio-up", ctx) ?? "null");
T.executeTaskAction({ action: "update", id: id2, priority: 1 }, ctx);
t("prio 到底: p1 再 down → 提示已是 1, 不写库", /已是 1/.test(P.panelAction(sR, "prio-down", ctx) ?? "") && T.getTask(id2)!.priority === 1, P.panelAction(sR, "prio-down", ctx) ?? "null");
sR.selected = ids.indexOf(id1);
t("prio 对进行中任务: 拒绝并说明", /只有排队任务能改优先级/.test(P.panelAction(sR, "prio-up", ctx) ?? ""), P.panelAction(sR, "prio-up", ctx) ?? "null");
t("task update priority 越界/非排队 拒绝", /1-9/.test(T.executeTaskAction({ action: "update", id: id2, priority: 11 }, ctx)) && /非排队/.test(T.executeTaskAction({ action: "update", id: id1, priority: 2 }, ctx)));

// ---------- 键位动作 ----------
const s2 = P.newPanelState();
P.panelAction(s2, "down", ctx);
t("down: 选中下移", s2.selected === 1);
P.panelAction(s2, "up", ctx); P.panelAction(s2, "up", ctx);
t("up: 循环到末尾", s2.selected === ids.length - 1);
P.panelAction(s2, "expand", ctx);
t("expand: 展开集含选中任务", s2.expanded.has(ids[ids.length - 1]));
P.panelAction(s2, "collapse", ctx);
t("collapse: 展开集移除", !s2.expanded.has(ids[ids.length - 1]));
s2.selected = 0;
const msg = P.panelAction(s2, "step", ctx);
t("step(回车): 划掉选中 active 任务下一步", T.getTask(id1)!.steps[0].done === true && !!msg && msg.includes("已划掉"), msg ?? "null");
P.panelAction(s2, "step", ctx); P.panelAction(s2, "step", ctx);
t("step 划完全部: 任务归档不再出现在面板", T.getTask(id1)!.status === "done" && !flats(dlg(s2).rows).some((l) => l.includes("解析模型格式")));
s2.selected = 0;
const msg2 = P.panelAction(s2, "step", ctx);
t("step 选中非本会话任务: 不越界报错(未接手)", !!msg2 && msg2.startsWith("Error:"), msg2 ?? "null");

// ---------- 排队任务也能点击展开(步骤行暗色) ----------
T.executeTaskAction({ action: "add", title: "带步骤的排队任务", steps: ["排队步骤甲", "排队步骤乙"], when: "later" }, ctx);
const qId = T.listTasks().find((x) => x.title === "带步骤的排队任务")!.id;
const sQ = P.newPanelState();
const q0 = dock(sQ); const qi = q0.owner.indexOf(qId);
t("排队任务: 点击前只有标题行", qi > 0 && q0.owner.filter((x) => x === qId).length === 1, `owner=${JSON.stringify(q0.owner)}`);
t("排队任务: 点击 → 展开两行步骤(● 下一步 + ←, └ 末行), 全暗色, 行宽不变", P.panelClick(sQ, P.DOCK_WIDTH, oDock, "dock", qi) === qId && (() => { const v = dock(sQ); const rows = v.rows.filter((_r, i) => v.owner[i] === qId); const f = flats(rows); return rows.length === 3 && f.some((l) => l.includes("● 1 排队步骤甲") && l.includes("←")) && f.some((l) => l.includes("└ ○ 2 排队步骤乙")) && dark(rows) && widths(v.rows, P.DOCK_WIDTH); })(), JSON.stringify(flats(dock(sQ).rows)));
t("排队任务: 再点同行 → 折叠", P.panelClick(sQ, P.DOCK_WIDTH, oDock, "dock", qi) === qId && !sQ.expanded.has(qId) && dock(sQ).owner.filter((x) => x === qId).length === 1);
const sQ2 = P.newPanelState(); sQ2.selected = T.listTasks().findIndex((x) => x.id === qId);
P.panelAction(sQ2, "expand", ctx);
t("排队任务: 面板键盘 l 同样展开", sQ2.expanded.has(qId) && flats(dlg(sQ2).rows).some((l) => l.includes("● 1 排队步骤甲")));
// 滚到底部时点最后一个任务: 新展开的步骤行要被滚入视口(否则落在视口下方看不见)
const sV = P.newPanelState(); dock(sV, 10); P.panelScroll(sV, "dock", 1e6);
const vV = dock(sV, 10);
t("展开滚入: 前提 — 到底后视口最后一行是带步骤的排队任务标题", vV.owner[8] === qId, JSON.stringify(vV.owner));
P.panelClick(sV, P.DOCK_WIDTH, oDock, "dock", 8);
{ const v = dock(sV, 10); t("展开滚入: 点击后该任务的步骤行出现在视口内(末行在视口最后一行)", v.owner[8] === qId && flats(v.rows)[8].includes("排队步骤乙") && flats(v.rows)[7].includes("排队步骤甲"), JSON.stringify(flats(v.rows).slice(5, 9))); }

// ---------- 项目标识 + 排序上下文(当前项目是会话变量, 不读 cwd) ----------
const pidP = SC.upsertProject("panel-proj", { paths: ["/tmp/panel"] });
T.executeTaskAction({ action: "add", title: "面板项目任务", steps: ["x"], when: "later", project: "panel-proj" }, ctx);
const oPlain = { interactive: false as const, key };
const oProj = { interactive: false as const, key, projectId: pidP };
const pos = (o: typeof oPlain, title: string) => { const r = flats(P.panelRows(P.newPanelState(), P.DOCK_WIDTH, o)); const i = r.findIndex((l) => l.includes(title)); return i < 0 ? r.findIndex((l) => l.includes(title.slice(0, 5))) : i; };   // 标题可能折行, 找不到时用前缀
const dP = flats(P.panelRows(P.newPanelState(), P.DOCK_WIDTH, oPlain));
const hP = dP.findIndex((l) => l.includes("面板项目任"));
const titleJ = dP.slice(hP, hP + 3).map((l) => l.slice(2, -2).replace(/· 排队.*$/, "").replace(/ /g, "")).join("");
t("项目标识: 有项目的任务行带 [项目名] 且在标题前(标题折行仍完整, 无 …)", hP >= 0 && dP[hP].includes("[panel-proj] ") && dP[hP].indexOf("[panel-proj]") < dP[hP].indexOf("面板项目任") && titleJ.includes("面板项目任务") && !dP.slice(hP, hP + 3).some((l) => l.includes("…")), dP.slice(hP, hP + 3).join(" | "));
t("项目标识: 无项目的任务行没有项目标识", dP.filter((l) => /[▣▫] /.test(l) && !l.includes("面板项目任") && !/^\|[ ]*务/.test(l)).every((l) => !/\[(?!\d+\/\d+\])[^\]]*\]/.test(l)), JSON.stringify(dP.slice(1, 5)));
t("排序: 不传当前项目 → 有项目(排队)仍在无项目(进行中)之前(既有口径: 项目>状态)", pos(oPlain, "多步任务") > pos(oPlain, "面板项目任") && pos(oPlain, "别的会话的任务") > pos(oPlain, "面板项目任"), `${pos(oPlain, "面板项目任")} vs ${pos(oPlain, "多步任务")}/${pos(oPlain, "别的会话的任务")}`);
t("排序: 传当前项目 → 当前项目任务排到其他项目进行中之前", pos(oProj, "面板项目任务") < pos(oProj, "多步任务") && pos(oProj, "面板项目任务") < pos(oProj, "别的会话的任务"), `${pos(oProj, "面板项目任务")} vs ${pos(oProj, "多步任务")}/${pos(oProj, "别的会话的任务")}`);
t("排序+项目标识: 行宽不变", widths(P.panelRows(P.newPanelState(), P.DOCK_WIDTH, oProj), P.DOCK_WIDTH));
t("当前项目显示: 顶行 = 任务 N · 项目名(有当前项目)", (() => { const top = flat(P.panelRows(P.newPanelState(), P.DOCK_WIDTH, oProj)[0]); return top.includes("任务 ") && top.includes("panel-proj"); })(), flat(P.panelRows(P.newPanelState(), P.DOCK_WIDTH, oProj)[0]));
t("当前项目显示: 无当前项目 → 顶行 任务 N · 无项目(占位)", (() => { const top = flat(P.panelRows(P.newPanelState(), P.DOCK_WIDTH, oPlain)[0]); return top.startsWith("╭─ 任务 ") && top.includes("无项目"); })(), flat(P.panelRows(P.newPanelState(), P.DOCK_WIDTH, oPlain)[0]));

// ---------- 最小化: 点 dock 顶行 → 收成右上一行; 再点恢复 ----------
const mAdd = T.executeTaskAction({ action: "add", title: "最小化任务", steps: ["甲", "乙", "丙"], when: "now" }, ctx);
const mId = Number(/T(\d+)/.exec(mAdd)?.[1]);
T.executeTaskAction({ action: "step", id: mId, stepDone: 1 }, ctx);
const sM = P.newPanelState();
const vM = dock(sM);
t("最小化: 正常态点顶行 → \"min\", 其他不变(仍可点任务行)", P.panelClick(sM, P.DOCK_WIDTH, oDock, "dock", 0) === "min" && (() => { const sX = P.newPanelState(); return P.panelClick(sX, P.DOCK_WIDTH, oDock, "dock", 1) !== "min"; })());
sM.min = true;
const mRows = flats(P.panelView(sM, P.DOCK_WIDTH, oDock, "dock", 3).rows);
t("最小化: 单行, 含 摘要(▣ T 号/标题/当前步骤▸/计数), 行宽==DOCK_WIDTH", mRows.length === 1 && mRows[0].includes(`▣ T${mId}`) && mRows[0].includes("最小化任务") && mRows[0].includes("▸ 乙") && mRows[0].includes("[1/3]") && P.dispWidth(mRows[0]) === P.DOCK_WIDTH, JSON.stringify(mRows));
t("最小化: 单行不含框线/底行/排队任务/百分比", !mRows[0].includes("╭") && !mRows[0].includes("╰") && !mRows[0].includes("排队") && !mRows[0].includes("解包") && !mRows[0].includes("%"));
t("最小化: 点该行 → \"restore\"; 对话框模式无最小化", P.panelClick(sM, P.DOCK_WIDTH, oDock, "dock", 0) === "restore" && (() => { const s = P.newPanelState(); s.min = true; const g = P.panelView(s, P.DIALOG_WIDTH, { interactive: true, key }, "dlg", 100).rows; return g.length > 1; })());
sM.min = false;
t("恢复: 回到多行完整布局", dock(sM).rows.length === dock(P.newPanelState()).rows.length);
const sM2 = P.newPanelState(); sM2.min = true;
t("空态: 有库任务但无本会话接手 → dock 一行「无任务 0/0 无步骤」(不是整块面板也不是消失)", (() => { const s = P.newPanelState(); s.min = true; const v = P.panelView(s, P.DOCK_WIDTH, { interactive: false, key: "nobody2" }, "dock", 100); return v.rows.length === 1 && flats(v.rows)[0].includes("无任务 0/0 无步骤"); })(), (() => { const s = P.newPanelState(); s.min = true; return flats(P.panelView(s, P.DOCK_WIDTH, { interactive: false, key: "nobody2" }, "dock", 100).rows)[0] ?? "(空)"; })());
t("空态: 任务归档后无本会话接手 → dock 一行「无任务 0/0 无步骤」", (() => { const s = P.newPanelState(); s.min = true; const n1 = P.panelView(s, P.DOCK_WIDTH, oDock, "dock", 100).rows.length; const closed = T.executeTaskAction({ action: "done", id: mId }, ctx); const s2 = P.newPanelState(); s2.min = true; const v2 = P.panelView(s2, P.DOCK_WIDTH, oDock, "dock", 100); return /已归档/.test(closed) && n1 === 1 && v2.rows.length === 1 && flats(v2.rows)[0].includes("无任务 0/0 无步骤"); })());

// ---------- 会话项目显示: dock 最小化行(顶行收起后的唯一入口) ----------
T.executeTaskAction({ action: "add", title: "会话项目最小化任务", steps: ["甲"], when: "now", project: "panel-proj" }, ctx);
t("当前项目显示: 空态也常驻(项目名写到竖线前面: 项目名 │ 无任务)", (() => { const s = P.newPanelState(); s.min = true; const r = flats(P.panelView(s, P.DOCK_WIDTH, { interactive: false, key: "nobodyProj", projectId: pidP }, "dock", 3).rows); return r.length === 1 && r[0].includes("panel-proj │") && r[0].includes("无任务 0/0 无步骤"); })(), (() => { const s = P.newPanelState(); s.min = true; return flats(P.panelView(s, P.DOCK_WIDTH, { interactive: false, key: "nobodyProj", projectId: pidP }, "dock", 3).rows)[0] ?? "(空)"; })());
t("当前项目显示: 最小化行=项目名 │ ▣任务+标题+步骤▸+计数", (() => { const s = P.newPanelState(); s.min = true; const r = flats(P.panelView(s, P.DOCK_WIDTH, oProj, "dock", 3).rows); return r.length === 1 && r[0].includes("panel-proj │") && r[0].includes("会话项目最小") && r[0].includes("▸ 甲") && r[0].includes("[0/1]"); })(), (() => { const s = P.newPanelState(); s.min = true; return flats(P.panelView(s, P.DOCK_WIDTH, oProj, "dock", 3).rows)[0]; })());
t("当前项目显示: 无项目会话+接手任务挂别项目 → 无项目 │ 无任务占位", (() => { const s = P.newPanelState(); s.min = true; const r = flats(P.panelView(s, P.DOCK_WIDTH, oPlain, "dock", 3).rows); return r.length === 1 && r[0].includes("无项目 │") && !r[0].includes("panel-proj") && r[0].includes("无任务 0/0 无步骤"); })(), (() => { const s = P.newPanelState(); s.min = true; return flats(P.panelView(s, P.DOCK_WIDTH, oPlain, "dock", 3).rows)[0]; })());
t("dock 单行只认会话项目的任务: 本会话接手但挂别项目 → 无任务占位", (() => { const s = P.newPanelState(); s.min = true; const r = flats(P.panelView(s, P.DOCK_WIDTH, { interactive: false, key, projectId: 999999 }, "dock", 3).rows); return r.length === 1 && !r[0].includes("会话项目最小化任务") && r[0].includes("无任务 0/0 无步骤"); })(), (() => { const s = P.newPanelState(); s.min = true; return flats(P.panelView(s, P.DOCK_WIDTH, { interactive: false, key, projectId: 999999 }, "dock", 3).rows)[0] ?? "(空)"; })());

console.log(`=== panel: pass=${pass} fail=${fail} ===`);
process.exit(fail ? 1 : 0);
