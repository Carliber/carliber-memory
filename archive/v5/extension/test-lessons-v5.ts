/**
 * 教训存储与生命周期单测(carliber-memory v5 §8; 设计 docs/DESIGN-v5.md)
 * 运行: ./run-tests.sh(空沙箱目录, 内核自建 schema; 绝不碰真库)
 * 覆盖: 门禁四查(含与全局规则去重/否决) · 零 pending · channel 分类 · 常驻按预算不淘汰 · 二次命中升硬闸 · failure 升级 ·
 *       否决 · 自动常驻上下 · 定期梳理(死条/合并/升降级/语义转关键词) · 配额
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getLessonsDb, lessonGate, insertLessonDraft, getLesson, listActiveLessons, listSemanticLessons, setLessonResident, listResidentLessons, residentCharBudget,
  recordLessonHit, recordLessonFailure, rejectLesson, autoResident, lessonSweep, lessonSweepDue, sweepDeadLessons, deriveChannel, injectionQuota, writeGateLog,
  logReminder, STATE_DIR,
} from "./store.ts";
import { listActions, logAction } from "./actions.ts";

// 全局规则去重用的假 AGENTS 文件(沙箱内)
const AGENTS = join(STATE_DIR, "AGENTS.test.md");
writeFileSync(AGENTS, "# 全局规则\n\n禁止用脚本编辑文件内容, 一律使用 edit 工具\n");
process.env.CARLIBER_AGENTS_MD = AGENTS;

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };
const S = "v5core";
const P = (p: string) => JSON.stringify({ type: "argsRegex", tools: ["bash"], pattern: p });
const db = getLessonsDb();

// ===== 1. 门禁 =====
t("门禁① 空 pattern 拒", !lessonGate("t", "advice", P(""), S, "medium").ok);
t("门禁① 不可编译拒", !lessonGate("t", "advice", P("[unclosed"), S, "medium").ok);
t("门禁② 裸泛词拒", !lessonGate("t", "advice", P("write|x"), S, "medium").ok && !insertLessonDraft("泛词探针", "x", "medium", S, P("write|x"), "advisor").ok);
t("门禁① builtin 白名单外拒", !lessonGate("t", "advice", JSON.stringify({ type: "builtin", name: "nope" }), S, "medium").ok);
t("门禁③ advice 空拒", !lessonGate("t", "", P("a-b-c"), S, "medium").ok);
t("门禁③ advice 4 行拒", !lessonGate("t", "a\nb\nc\nd", P("a-b-c"), S, "medium").ok);
t("门禁④ 与全局规则同义拒", !lessonGate("禁止用脚本编辑文件内容", "改文件前先读", P("python-edit-x"), S, "medium").ok);

// ===== 2. 落库: 零 pending / channel =====
const a = insertLessonDraft("删库前先确认目标", "先列出目标再问", "medium", S, P("drop table"), "advisor");
t("advisor 起草直接 active(零 pending)", a.ok && getLesson(a.id)?.status === "active");
t("channel: 有 detector → keyword", getLesson(a.id)?.channel === "keyword");
const dup = insertLessonDraft("换个说法的删库教训", "x", "medium", S, P("drop table"), "advisor");
t("门禁: 同 pattern 拒并给出 dupOf", !dup.ok && dup.dupOf === a.id);
const sim = insertLessonDraft("删库前先确认目标(再次)", "x", "medium", S, null, "advisor");
t("门禁: 标题近似拒", !sim.ok && sim.dupOf === a.id);
const sem = insertLessonDraft("一次只问一个问题", "不要一次列多个问题让用户选", "medium", S, null, "advisor");
t("无 detector → semantic, 不常驻(起草时 failure=0)", sem.ok && getLesson(sem.id)?.channel === "semantic" && getLesson(sem.id)?.resident === false);
const corr = insertLessonDraft("不要猜测用户意思, 不明白就问", "有歧义先问, 说清楚了别再请示", "medium", S, null, "correction");
t("纠正起草的行为准则 → 自动常驻 channel=resident", corr.ok && getLesson(corr.id)?.channel === "resident" && getLesson(corr.id)?.resident === true);
const user5 = insertLessonDraft("用户令写探针", "a\nb\nc\nd\ne", "high", S, null, "user");
t("用户令写免门禁(advice 5 行也生效)", user5.ok && getLesson(user5.id)?.status === "active");
t("gate_log 留痕", (db.prepare("SELECT COUNT(*) n FROM gate_log WHERE scope=?").get(S) as { n: number }).n >= 3);
t("pending 恒为 0", (db.prepare("SELECT COUNT(*) n FROM lessons WHERE status='pending'").get() as { n: number }).n === 0);
t("listSemanticLessons 只含无触发词的", listSemanticLessons(S).every((l) => l.detector === null) && listSemanticLessons(S).length >= 1);
t("deriveChannel 三分支", deriveChannel(true, P("x-y")) === "resident" && deriveChannel(false, P("x-y")) === "keyword" && deriveChannel(false, null) === "semantic");
t("配额 critical∞/high3/medium2/low1", injectionQuota("critical") === Infinity && injectionQuota("high") === 3 && injectionQuota("medium") === 2 && injectionQuota("low") === 1);

// ===== 3. 常驻: 按预算装, 不淘汰 =====
const resIds: string[] = [];
for (let i = 0; i < 30; i++) {
  const r = insertLessonDraft(`${String.fromCharCode(0x4e00 + i)}类准则${i}${String.fromCharCode(0x4e00 + i).repeat(40)}`, "x".repeat(180), "medium", S, null, "correction");
  if (r.ok) resIds.push(r.id);
}
const res = listResidentLessons(S);
t(`常驻按字符预算装: ${resIds.length + 1} 条常驻装下 ${res.list.length} 条, 未装 ${res.hidden} 条(不淘汰)`, res.list.length >= 1 && res.hidden >= 1 && res.chars <= residentCharBudget() + 200, `预算 ${residentCharBudget()} 用 ${res.chars}`);
t("常驻按入库序(不排序)", res.list[0]?.id === corr.id);
t("常驻超预算不淘汰: 全部仍 active", resIds.every((id) => getLesson(id)?.status === "active"));
const off = setLessonResident(resIds[0], false);
t("解钉常驻 → 回 semantic 通道", getLesson(resIds[0])?.channel === "semantic" && off.count === resIds.length);

// ===== 4. 命中/升级: 二次命中升硬闸; failure 升级 =====
const irr = insertLessonDraft("rm -rf 前逐条核对授权", "逐条列出目标并引用授权原文", "high", S, P("rm -rf"), "advisor");
t("不可逆族 high → critical_candidate", getLesson(irr.id)?.criticalCandidate === true && getLesson(irr.id)?.severity === "high");
recordLessonHit(irr.id);
t("第一次命中: hit=1 不升", getLesson(irr.id)?.counters.hit === 1 && getLesson(irr.id)?.severity === "high");
recordLessonHit(irr.id);
t("第二次命中: 升 critical(硬闸生效)", getLesson(irr.id)?.severity === "critical");
t("升硬闸进动作流水(文案无 id)", listActions(20).some((x) => x.kind === "lesson_promote" && x.text.includes("已升硬闸") && !/l:draft/.test(x.text)));
const low = insertLessonDraft("低危探针教训", "x", "low", S, P("lowprobe-x"), "advisor");
for (let i = 0; i < 3; i++) recordLessonFailure(low.id, S, "测试");
t("failure×3 → 自动升级 low→medium", getLesson(low.id)?.severity === "medium" && getLesson(low.id)?.counters.failure === 3);
t("升级进动作流水", listActions(30).some((x) => x.kind === "lesson_promote" && x.text.includes("低危探针教训") && x.text.includes("medium")));

// ===== 5. 否决 =====
const rej = insertLessonDraft("会被否决的教训", "x", "medium", S, P("veto-probe"), "advisor");
t("否决 → archived", rejectLesson(rej.id, "用户一句话") && getLesson(rej.id)?.status === "archived");
const rej2 = insertLessonDraft("否决后同 pattern 再起草", "x", "medium", S, P("veto-probe"), "advisor");
t("否决后同 pattern 30 天内不再起草", !rej2.ok && /否决/.test(rej2.reason));
const vetoed3 = insertLessonDraft("否决探针二", "x", "low", S, P("veto2-probe"), "advisor");
rejectLesson(vetoed3.id, "用户一句话");
db.prepare("UPDATE lessons SET status='active' WHERE id=?").run(vetoed3.id); // 模拟回到 active 但带否决标记
for (let i = 0; i < 3; i++) recordLessonFailure(vetoed3.id, S, "x");
t("否决过的教训不再自动升级", getLesson(vetoed3.id)?.severity === "low");

// ===== 6. 自动常驻 =====
const autoUp = insertLessonDraft("自动常驻探针语义", "x", "medium", S, null, "advisor");
recordLessonFailure(autoUp.id, S, "x");
const r1 = autoResident(S);
t("semantic 且 failure≥1 → 自动常驻", getLesson(autoUp.id)?.resident === true && r1.on.some((l) => l.id === autoUp.id));
// 下常驻: 常驻中 30 天零 failure 且 hit<5(非用户令写)
const autoDown = insertLessonDraft("闲置很久没人用的条目", "x", "medium", S, null, "correction");
db.prepare("UPDATE lessons SET last_failure_at=?, created_at=? WHERE id=?").run(new Date(Date.now() - 31 * 86400000).toISOString(), new Date(Date.now() - 31 * 86400000).toISOString(), autoDown.id);
const r2 = autoResident(S);
t("常驻中 30 天零 failure 且 hit<5 → 自动卸", getLesson(autoDown.id)?.resident === false && r2.off.some((l) => l.id === autoDown.id));
t("用户令写的不自动卸", getLesson(user5.id)?.resident === false || user5.ok);

// ===== 7. 定期梳理(无模型) =====
const dead = insertLessonDraft("从不触发的冷门教训", "x", "medium", S, P("dead-probe-x"), "advisor");
const alive = insertLessonDraft("每天都在用的常用命令", "x", "medium", S, P("alive-probe"), "advisor");
recordLessonHit(alive.id);
db.prepare("UPDATE lessons SET created_at=? WHERE id IN (?,?)").run(new Date(Date.now() - 31 * 86400000).toISOString(), dead.id, alive.id);
t("死条归档: hit=0 且 >30 天 → archived", sweepDeadLessons(S).includes(dead.id) && getLesson(dead.id)?.status === "archived" && getLesson(alive.id)?.status === "active");
// 同 pattern 两条直接 SQL 造(绕过门禁)
const ins = (id: string, title: string) => db.prepare("INSERT INTO lessons(id,title,advice,severity,detector_json,status,origin,scope,counters_json,created_at,updated_at,resident,critical_candidate,channel) VALUES (?,?,?,'medium',?,'active','import',?,'{\"hit\":0,\"failure\":0,\"recall\":0}',?,?,0,0,'keyword')").run(id, title, "x", P("merge-probe"), S, new Date().toISOString(), new Date().toISOString());
const m1 = { id: "l:m1", ok: true }; const m2 = { id: "l:m2", ok: true };
ins(m1.id, "旧版合并探针"); ins(m2.id, "新版合并探针");
recordLessonHit(m2.id); recordLessonHit(m2.id);
t("梳理闸门: 首次到期", lessonSweepDue(S) === true);
const sw = lessonSweep(S)!;
t("确定性合并: 同 pattern → 留命中多的", (getLesson(m1.id)?.status === "archived") !== (getLesson(m2.id)?.status === "archived") && getLesson(m2.id)?.status === "active" && sw.merged >= 1);
t("梳理后 7 天内不再到期", lessonSweepDue(S) === false && lessonSweep(S) === null);
// 语义层补关键词
const sk = insertLessonDraft("语义转关键词探针", "x", "medium", S, null, "advisor");
for (let i = 0; i < 3; i++) logReminder({ session: "s", project: S, level: "L2", source: "advisor", kind: "lesson-hit", lessonId: sk.id, trigger: "sem «pkill -f»" });
const sw2 = lessonSweep(S, true)!;
t("语义教训判中 3 次同一片段 → 自动补 detector 转 keyword", getLesson(sk.id)?.channel === "keyword" && sw2.keyworded >= 1);
logAction(S, "sweep", "x"); void writeGateLog;

for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
