/**
 * 会话交接 + 五类检索单测(carliber-memory v5 §3 §4; 假会话 jsonl 写在沙箱会话目录)
 * 覆盖: 读会话文件(脱敏/产物/压缩摘要) · 确定性降级版 · 结账落库 · 最近会话衔接 · 异常结束补生成 · 升级失败保留降级版 · recall 五类
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// env 必须在动态 import 前设: 会话目录指向沙箱(ESM 静态 import 会提升, 故全部动态 import)
const SBOX = process.env.CARLIBER_STATE_DIR!;
const SESS_DIR = join(SBOX, "sessions");
process.env.CARLIBER_PI_SESSIONS_DIR = SESS_DIR;
const HO = await import("./handoff.ts");
const { sessionJsonlPath } = await import("./paths.ts");
const { searchAll } = await import("./recall.ts");
const TL = await import("./task.ts");
const DB = await import("./db.ts");
const { insertLessonDraft } = await import("./store.ts");
const { listActions } = await import("./actions.ts");

const out: string[] = [];
let failed = 0;
const t = (name: string, cond: boolean, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failed++; };

// ===== 假会话文件 =====
const CWD = "/Users/x/proj-demo";
const KEY = "2026-12-17T02-25-24-747Z_demo";
mkdirSync(join(SESS_DIR, "--Users-x-proj-demo--"), { recursive: true });
const file = sessionJsonlPath(CWD, KEY);
const msg = (role: string, content: unknown) => ({ type: "message", message: { role, content } });
writeFileSync(file, [
  msg("user", "<environment>系统注入</environment>"),
  msg("user", "分析检查记忆系统的设计文档"),
  msg("user", "服务器密码: abc123456"),
  msg("user", "82783353"),
  msg("assistant", [{ type: "toolCall", name: "write", arguments: { path: "/Users/x/proj-demo/docs/DESIGN-v5.md" } }, { type: "text", text: "已写设计文档" }]),
  msg("assistant", [{ type: "toolCall", name: "edit", arguments: { path: "/Users/x/proj-demo/extension/store.ts" } }, { type: "toolCall", name: "read", arguments: { path: "/Users/x/other.ts" } }]),
  msg("user", "连带记忆系统也重新设计一下"),
  { type: "compaction", summary: "## 任务\n重设计记忆系统\n## 进行中\n写实施代码\n## 待拍板\n真库清理授权\n## 存续指令\n不中途请示\n## 关键事实\npi 进程未重启\n## 已完成\n设计文档落盘" },
  msg("user", "全做,"),
  msg("assistant", [{ type: "text", text: "收到,全做。按设计 P0→P5 连续执行" }]),
].map((x) => JSON.stringify(x)).join("\n"));
t("会话文件路径编码", file.endsWith("--Users-x-proj-demo--/2026-12-17T02-25-24-747Z_demo.jsonl"));

// ===== 脱敏 =====
t("脱敏: 凭据形态整条排除", HO.isSensitive("服务器密码: abc123456") && HO.isSensitive("token=xyz"));
t("脱敏: 纯 ASCII 短串(账号/口令形态)排除", HO.isSensitive("82783353"));
t("脱敏: 正常中文指令保留", !HO.isSensitive("连带记忆系统也重新设计一下") && !HO.isSensitive("继续"));

// ===== 读会话 =====
const tr = await HO.readTranscript(file);
t("读到会话文件", tr.found);
t("用户指令流: 排除注入/凭据/口令, 留 3 条", tr.userMsgs.length === 3 && tr.userMsgs[0] === "分析检查记忆系统的设计文档" && !tr.userMsgs.some((s) => /密码|8278/.test(s)), JSON.stringify(tr.userMsgs));
t("产物: edit/write 的路径(read 不算)", tr.artifacts.length === 2 && tr.artifacts[0].endsWith("DESIGN-v5.md"));
t("取到最后一次压缩摘要", tr.compaction.includes("## 任务"));
t("最后一条回复", tr.lastAssistant.startsWith("收到,全做"));

// ===== 降级版 =====
const fb = HO.fallbackHandoff(tr);
t("降级版: goal 取压缩摘要「任务」", fb.goal === "重设计记忆系统");
t("降级版: doing 取最后回复(比中途的压缩摘要新)", fb.doing.startsWith("最后回复: 收到,全做"));
t("降级版: open/rules 取对应节", fb.open[0] === "真库清理授权" && fb.rules[0] === "不中途请示");
t("降级版: 产物与 next", fb.artifacts.some((a) => a.endsWith("DESIGN-v5.md")) && fb.next === "全做,");
t("clip: 总长受限", HO.clipHandoff({ ...fb, done: Array.from({ length: 50 }, () => "x".repeat(60)) }).done.length < 50);
const fbNoComp = HO.fallbackHandoff({ userMsgs: ["做点什么"], compaction: "", artifacts: [], lastAssistant: "我做了一半", found: true });
t("无压缩摘要: goal 取首条指令, doing 取最后回复", fbNoComp.goal === "做点什么" && fbNoComp.doing.includes("我做了一半"));

// ===== 结账落库 =====
TL.openLedger(CWD, "cur"); // 会话行 cwd = 假会话所在目录(衔接/检索按 cwd 定位)
TL.openSession(KEY);
const row0 = TL.getTasksDb().prepare("SELECT ended_at FROM sessions WHERE session_key=?").get(KEY) as { ended_at: string | null };
t("开账时 ended_at 为空(未结账)", row0.ended_at === null);
await HO.settleSession(KEY, CWD, "");
const row = TL.getTasksDb().prepare("SELECT summary, ended_at, handoff, artifacts, dirty FROM sessions WHERE session_key=?").get(KEY) as { summary: string; ended_at: string; handoff: string; artifacts: string; dirty: number };
t("结账: summary=goal, ended_at 补齐, dirty=1 待升级", row.summary === "重设计记忆系统" && !!row.ended_at && row.dirty === 1);
t("结账: handoff/artifacts 落库", JSON.parse(row.handoff).goal === "重设计记忆系统" && JSON.parse(row.artifacts).length === 2);
// 衔接段过滤 <2 分钟冒烟会话: 测试会话瞬时结账, 拉长时长模拟真实会话
TL.getTasksDb().prepare("UPDATE sessions SET started_at = datetime(started_at, '-3 minute') WHERE session_key = ?").run(KEY);
const recent = HO.recentHandoffs(CWD, null, 3);
t("衔接段: 目标/停在/未决/产物", recent.text.includes("[最近会话衔接") && recent.text.includes("目标: 重设计记忆系统") && recent.text.includes("未决: 真库清理授权") && recent.text.includes("DESIGN-v5.md") && recent.missing.length === 0, recent.text.slice(0, 160));
// 新行为: <2 分钟冒烟会话不进衔接段
{
  const SMOKE = "smoke-probe";
  TL.openSession(SMOKE);
  const sdb = TL.getTasksDb();
  sdb.prepare("UPDATE sessions SET started_at = ?, ended_at = ?, summary = 'echo hi', handoff = '{\"goal\":\"echo hi\",\"next\":\"\",\"open\":[],\"artifacts\":[],\"doing\":\"\",\"rules\":[]}' WHERE session_key = ?")
    .run(new Date().toISOString(), new Date(Date.now() + 30_000).toISOString(), SMOKE);
  const recent2 = HO.recentHandoffs(CWD, null, 3);
  t("冒烟短会话(<2min)不进衔接段", !recent2.text.includes("echo hi") && recent2.text.includes("重设计记忆系统"), recent2.text.slice(0, 120));
}
t("衔接段不含凭据", !/abc123456|82783353/.test(recent.text));

// ===== 异常结束补生成 =====
TL.openSession("ghost-key");
await HO.backfillStale("cur", ["ghost-key"]);
const ghost = TL.getTasksDb().prepare("SELECT summary, ended_at FROM sessions WHERE session_key='ghost-key'").get() as { summary: string; ended_at: string };
t("异常结束: 无会话文件 → 补 ended_at + 占位摘要", ghost.ended_at != null && ghost.summary === "(异常结束)");
// 活着的会话(会话文件刚更新): 别的会话开账只刷新交接, 绝不结账(旧版会误标「异常结束」)
TL.openSession(KEY + "-live");
mkdirSync(join(SESS_DIR, "--Users-x-live--"), { recursive: true });
writeFileSync(sessionJsonlPath("/Users/x/live", KEY + "-live"), JSON.stringify(msg("user", "正在进行的活会话")) + "\n");
TL.getTasksDb().prepare("UPDATE sessions SET cwd='/Users/x/live' WHERE session_key=?").run(KEY + "-live");
await HO.backfillStale("cur", [KEY + "-live"]);
const live = TL.getTasksDb().prepare("SELECT ended_at, handoff FROM sessions WHERE session_key=?").get(KEY + "-live") as { ended_at: string | null; handoff: string | null };
t("活着的会话不被别的会话开账结账(只刷新交接)", live.ended_at === null && JSON.parse(live.handoff ?? "{}").goal === "正在进行的活会话");

// ===== 升级失败保留降级版(67 死端口) =====
const up = await HO.upgradeHandoffFor(KEY);
t("升级失败(67 不可达) → 保留降级版 dirty=1", up === false && HO.loadHandoff(KEY)?.dirty === true && HO.loadHandoff(KEY)?.h.goal === "重设计记忆系统");
t("升级失败进动作流水(无 id)", listActions(10).some((a) => a.kind === "handoff_fail" && !/l:|f:/.test(a.text)));
HO.saveHandoff(KEY, HO.loadHandoff(KEY)!.h, false);
t("saveHandoff 可置 dirty=0", HO.loadHandoff(KEY)?.dirty === false);

// ===== recall 五类 =====
const pid = TL.upsertProject("proj-demo", { kind: "work", description: "演示项目" });
TL.addTask(pid, "写周报汇总", "周报", "k", [], "queued");
DB.writeDiaryEntry({ projectId: pid, scope: "proj-demo", title: "周报日记探针", outcome: "done", status: "manual" });
DB.retainFact("周报模板在共享盘", null, "proj-demo", null);
insertLessonDraft("周报别写成流水账", "只写变化", "medium", "proj-demo", null, "advisor");
const r1 = searchAll("重设计", { scope: "proj-demo", cwd: CWD });
t("recall 会话: 命中交接 + 给会话文件路径", r1.includes("【会话】") && r1.includes("重设计记忆系统") && r1.includes("会话文件: " + file) && r1.includes("产物: "), r1.slice(0, 200));
const r2 = searchAll("DESIGN-v5", { scope: "proj-demo", cwd: CWD });
t("recall 产物路径可检索", r2.includes("【会话】") && r2.includes("DESIGN-v5.md"));
const r3 = searchAll("周报", { scope: "proj-demo", cwd: CWD });
t("recall 任务/日记/记忆/教训四类", r3.includes("【任务】") && r3.includes("T") && r3.includes("【日记】") && r3.includes("【记忆 facts】") && r3.includes("【教训】"), r3.slice(0, 240));
t("recall 无命中给出换词提示", searchAll("绝不存在的关键词xyz", { scope: "proj-demo", cwd: CWD }).startsWith("无匹配"));
// 新行为: 多词空格分开 → 任一词命中(旧行为: 整串 LIKE 必零命中)
{
  const rm = searchAll("重设计 真库", { scope: "proj-demo", cwd: CWD });
  t("recall 多词分词命中(不再整串匹配)", rm.includes("【会话】") && rm.includes("重设计记忆系统"), rm.slice(0, 160));
}
t("recall 不暴露凭据", !/abc123456|82783353/.test(r1 + r2 + r3));

for (const l of out) console.log(l);
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
