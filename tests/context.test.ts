/**
 * tests/context.test.ts — 会话上下文外存内核: notes CRUD/去重/凭据拒绝 + 注入段渲染/预算裁剪
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.CARLIBER_STATE_DIR = mkdtempSync(join(tmpdir(), "cm-context-"));
process.env.CARLIBER_AGENTS_MD = "/nonexistent-agents.md";

const CX = await import("../extension/core/context.ts");
const ST = await import("../extension/core/store.ts");

let pass = 0; let fail = 0;
function t(name: string, ok: boolean, extra = "") {
  if (ok) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

const k1 = "sess-a";
const k2 = "sess-b";

// ---- add ----
const text1 = "精确路径: src/app.ts:42\n用户原话: 不许删档";
const r1 = CX.addContextNote({ text: text1, sessionKey: k1, cwd: "/tmp/w", scope: "p:1" });
t("add 正常保存: id 形如 n:… 且 body 原文/scope/data 正确", r1.ok && /^n:\d{14}-[a-z0-9]{4}$/.test(r1.note.id) && (() => {
  const rec = ST.getRec(r1.note!.id)!;
  return rec.kind === "note" && rec.status === "active" && rec.scope === "p:1"
    && rec.body === text1 && rec.title === "精确路径: src/app.ts:42"
    && rec.data.sessionKey === k1 && rec.data.cwd === "/tmp/w";
})() && !r1.deduped, JSON.stringify(r1));

const longLine = "长".repeat(120);
const rLong = CX.addContextNote({ text: longLine, sessionKey: k1, cwd: "/tmp/w", scope: "p:1" });
t("add title 取首行前 80 字", rLong.ok && ST.getRec(rLong.note.id)!.title === longLine.slice(0, 80));

t("add 空 text 拒绝", (() => { const r = CX.addContextNote({ text: "  \n ", sessionKey: k1, cwd: "/tmp/w", scope: "p:1" }); return !r.ok && r.error.includes("空"); })());
t("add >2000 字拒绝", (() => { const r = CX.addContextNote({ text: "长".repeat(2001), sessionKey: k1, cwd: "/tmp/w", scope: "p:1" }); return !r.ok && r.error.includes("2000"); })());
t("add 凭据文本拒绝", (() => { const r = CX.addContextNote({ text: "token: abc", sessionKey: k1, cwd: "/tmp/w", scope: "p:1" }); return !r.ok && r.error.includes("凭据"); })());

const countBefore = CX.listContextNotes(k1).length;
const rDup = CX.addContextNote({ text: text1, sessionKey: k1, cwd: "/tmp/w", scope: "p:1" });
t("add 同会话相同 text 去重", rDup.ok && rDup.deduped && rDup.note.id === r1.note!.id && CX.listContextNotes(k1).length === countBefore);
const rOther = CX.addContextNote({ text: text1, sessionKey: k2, cwd: "/tmp/x", scope: "p:1" });
t("add 不同会话同 text 各自保存", rOther.ok && !rOther.deduped && rOther.note.id !== r1.note!.id);

// ---- list ----
const r3 = CX.addContextNote({ text: "第三条", sessionKey: k1, cwd: "/tmp/w", scope: "p:1" });
const l1 = CX.listContextNotes(k1);
t("list: 仅本会话 active 且按写入序", l1.length === 3 && l1[0].id === r1.note!.id && l1[1].id === rLong.note!.id && l1[2].id === r3.note!.id
  && CX.listContextNotes(k2).length === 1, l1.map((n) => n.id).join(","));

// ---- remove ----
t("remove: 删本会话成功且留痕不物理删", (() => {
  const ok = CX.removeContextNote(rLong.note.id, k1);
  const rec = ST.getRec(rLong.note.id);
  const evs = ST.listEvents(rLong.note.id).map((e) => e.type);
  return ok && !!rec && rec.status === "archived" && evs.includes("record.archived");
})());
t("list: 归档后不出现在 list", !CX.listContextNotes(k1).some((n) => n.id === rLong.note.id) && CX.listContextNotes(k1).length === 2);
t("remove: 删别的会话/不存在 -> false", !CX.removeContextNote(r1.note!.id, k2) && !CX.removeContextNote("n:nope", k1));

// ---- clear ----
t("clear: 只清本会话并返回条数", (() => {
  const n = CX.clearContextNotes(k1);
  return n === 2 && CX.listContextNotes(k1).length === 0 && CX.listContextNotes(k2).length === 1;
})());

// ---- renderContextSection ----
const noNotes212 = CX.renderContextSection({ notes: [], tokens: 212000, contextWindow: 1000000 });
t("render 无 notes: 仅一行含预算头 + 212k/1000k + 准备档状态", noNotes212.startsWith("[carliber-context 预算]") && !noNotes212.includes("\n")
  && noNotes212.includes("212k / 窗口 1000k") && noNotes212.includes("已过 200k 准备线") && !noNotes212.includes("[重要内容"), noNotes212);
const noNotesNull = CX.renderContextSection({ notes: [], tokens: null, contextWindow: null });
t("render 无 notes: null 占用写 ?", noNotesNull.includes("上下文约 ? / 窗口 ? tokens"), noNotesNull);

// ---- 三档递进状态 ----
const tierOf = (tokens: number) => CX.renderContextSection({ notes: [], tokens, contextWindow: 1000000 });
t("三档: 199k 未过线无档位词", !/准备线|软上限|硬限/.test(tierOf(199_999)));
t("三档: 200k 准备线(存档规划收口)", tierOf(200_000).includes("已过 200k 准备线: 规划收口点"));
t("三档: 349k 仍准备档(未到软上限)", tierOf(349_999).includes("已过 200k 准备线") && !tierOf(349_999).includes("软上限"));
t("三档: 350k 软上限(最好不超过)", tierOf(350_000).includes("已过 350k 软上限: 最好不超过"));
t("三档: 499k 仍软上限(未到硬限)", tierOf(499_999).includes("已过 350k 软上限") && !tierOf(499_999).includes("硬限"));
t("三档: 500k 硬警告(立即压缩)", tierOf(500_000).includes("⚠超 500k 硬限: 立即调 context_compact 压缩"));

const mk = (i: number, len: number) => ({
  id: `n:${i}`, sessionKey: "s", cwd: "/", text: `条目${i}-${"字".repeat(len)}`,
  createdAt: "2026-01-01T00:00:00.000Z", status: "active",
});
const notes3 = [mk(1, 150), mk(2, 150), mk(3, 150)];
const noNotesFlag = CX.renderContextSection({ notes: [], tokens: 1000, contextWindow: 100000 });
t("render 注入头不含参考线数字(200k/350k/500k)", !/参考线|200k|350k|500k/.test(noNotesFlag) && noNotesFlag.includes("重要内容随时用 context_note 原文保存"), noNotesFlag);
const full = CX.renderContextSection({ notes: notes3, tokens: 1000, contextWindow: 100000 });
t("render 有 notes: 含 [重要内容 头/编号/id/原文", full.includes("[重要内容") && full.includes(`1. (${notes3[0].id}) ${notes3[0].text}`)
  && full.includes(`3. (${notes3[2].id}) ${notes3[2].text}`) && full.includes("增删用 context_note add/remove/list"));

const cut = CX.renderContextSection({ notes: notes3, tokens: 1000, contextWindow: 100000, budget: 420 });
t("render 超预算: 裁剪且总长 ≤ budget、带未装入提示", cut.length <= 420 && /…另有 \d+ 条未装入/.test(cut), `len=${cut.length}`);
t("render 超预算: 单条不截断原文(装入条完整/未装条整条消失)", cut.includes(notes3[0].text) && !cut.includes(notes3[1].text.slice(0, 20)));
const tiny = CX.renderContextSection({ notes: notes3, tokens: 1000, contextWindow: 100000, budget: 300 });
t("render 小预算: 不炸且头部保留", tiny.startsWith("[carliber-context 预算]") && tiny.includes("[重要内容"));
const extreme = (() => { try { const s = CX.renderContextSection({ notes: notes3, tokens: 1000, contextWindow: 100000, budget: 10 }); return s.startsWith("[carliber-context 预算]"); } catch { return false; } })();
t("render 极小预算: 不炸且头部保留", extreme);

// ---- 源码守卫 A2 ----
const src = readFileSync(fileURLToPath(new URL("../extension/core/context.ts", import.meta.url)), "utf8");
t("A2: context.ts 无 fetch( / http", !/\bfetch\s*\(/.test(src) && !/https?:\/\//.test(src));

console.log(`\ncontext: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
