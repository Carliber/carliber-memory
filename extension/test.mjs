/**
 * test.mjs — carliber-memory 语义固化测试(node test.mjs, 临时 scope 造数→断言→自清理)
 * 覆盖: settleFact 三动作/组裁决不误伤/事务回滚(非 active 目标)/retain 去重/consolidate 三 op/keywords→detector
 * 不含: 拨号类(网络)与 pi 事件类(需运行时)
 */
import {
  settleFact, resolveConflict, retainFact, applyConsolidation, factsForLoad,
  getFactsDb, getLessonsDb, insertLessonDraft, getLesson, archiveFact, writeDiary, buildDetectorJson,
} from "./db.ts";
import { applyAdvisorResult, sanitizeNotes } from "./advisor.ts";
import { noteToolStart, resetDetector, turnHits } from "./detector.ts";

let failed = 0;
const ok = (cond, name) => {
  console.log(`${cond ? "✓" : "✗ FAIL"} ${name}`);
  if (!cond) failed++;
};
const st = (id) => getFactsDb().prepare("SELECT status FROM facts WHERE id=?").get(id)?.status;
const SC = "__test__";

// 幂等: 先清残留(上次失败中途退出时会留)
getFactsDb().prepare("DELETE FROM facts WHERE scope=?").run(SC);
getLessonsDb().prepare("DELETE FROM lessons WHERE scope=?").run(SC);

// ---- settleFact: new / update / conflict / rejected ----
const f1 = settleFact("端口是1521", "env", SC, "new");
ok(f1.status === "created" && st(f1.id) === "active", "settle new → active");

const dup = settleFact("端口是1521", "env", SC, "new");
ok(dup.status === "dup" && dup.id === f1.id, "settle 重复 → dup+recall++");

const up = settleFact("端口改1522", "env", SC, "update", f1.id);
ok(up.status === "superseded" && st(f1.id) === "superseded" && st(up.id) === "active", "settle update → 旧 superseded 新 active");
ok(getFactsDb().prepare("SELECT supersedes_of FROM facts WHERE id=?").get(up.id)?.supersedes_of === f1.id, "update 新条记组关联");

const f2 = settleFact("数据库在服务器A", "env", SC, "new");
const cf = settleFact("数据库在服务器B", "env", SC, "conflict", f2.id);
ok(cf.status === "conflict" && st(f2.id) === "conflict" && st(cf.id) === "conflict", "settle conflict → 双条挂起");

const rej = settleFact("x", null, SC, "update", "f:nonexistent");
ok(rej.status === "rejected", "supersedes 非 active 目标 → rejected(事务回滚不留半写)");
const rej2 = settleFact("y", null, SC, "update", cf.id);
ok(rej2.status === "rejected", "supersedes conflict 目标 → rejected");

// ---- 组裁决: 不误伤其他组 ----
const g1 = settleFact("旧口径=X", "env", SC, "new").id;
const g2 = settleFact("新口径=Y", "env", SC, "conflict", g1).id;
const r = resolveConflict(cf.id);
ok(r.resolved === 2 && st(cf.id) === "active" && st(f2.id) === "archived", "resolve 本组: keep active 对立 archived");
ok(st(g1) === "conflict" && st(g2) === "conflict", "resolve 不误伤其他组(仍 conflict)");
const r2 = resolveConflict(g2);
ok(r2.resolved === 2 && st(g2) === "active" && st(g1) === "archived", "第二组独立可裁决");

// ---- retain 去重三分支 ----
const n1 = retainFact("构建用 mvn package", null, SC, null);
ok(n1.status === "created", "retain 新建");
const n2 = retainFact("构建用 mvn package", null, SC, null);
ok(n2.status === "dup" && n2.id === n1.id, "retain 相同 → dup");
const n3 = retainFact("构建用 mvn package -DskipTests", null, SC, null);
ok(n3.status === "dup", "retain 包含 → dup(旧包含新)");
const n4 = retainFact("完全不同的一句", null, SC, null);
ok(n4.status === "created", "retain 不同 → 新建");

// ---- consolidate: merge / supersede / expire ----
const m1 = settleFact("redis密码redis123", "env", SC, "new").id;
const m2 = settleFact("redis密码是redis123456", "env", SC, "new").id;
const alive1 = settleFact("隔离测试条alpha", null, SC, "new").id;
const cr = applyConsolidation([
  { op: "merge", ids: [m1, m2], merged: "redis密码redis123456(容器)" },
  { op: "expire", ids: [alive1] },
  { op: "nonsense", ids: ["f:x"] },
], SC, "test");
ok(cr.applied === 2 && st(m1) === "active" && st(m2) === "archived" && st(alive1) === "expired", "consolidate merge+expire 生效, 未知 op 忽略");
const mergedText = getFactsDb().prepare("SELECT content FROM facts WHERE id=?").get(m1)?.content;
ok(mergedText === "redis密码redis123456(容器)", "merge 文本写入 keep 条(ids 首个 active)");

// ---- advisor: keywords→detector 落库 + sanitize 校验 ----
const before = getLessonsDb().prepare("SELECT COUNT(*) n FROM lessons WHERE scope=?").get(SC).n;
const applied = applyAdvisorResult({
  notes: [],
  drafts: [
    { title: "删除先授权", advice: "先问", severity: "low", keywords: ["rm -rf", "svn delete"] },
    { title: "无词教训", advice: "zz", severity: "low" },
  ],
  counters: [],
}, SC);
ok(applied.draftIds.length === 2 && getLessonsDb().prepare("SELECT COUNT(*) n FROM lessons WHERE scope=?").get(SC).n === before + 2, "drafts 落库");
const dl = getLesson(applied.draftIds[0]);
ok(dl.detector?.type === "argsRegex" && dl.detector.pattern === "rm -rf|svn delete", "keywords→argsRegex(转义 alternation)");
ok(getLesson(applied.draftIds[1]).detector === null, "无 keywords → null 走语义层");

const sane = sanitizeNotes([
  { severity: "high", kind: "lesson-hit", text: "命中", lessonId: applied.draftIds[0] },
  { severity: "high", kind: "lesson-hit", text: "编造", lessonId: "l:fake" },
  { severity: "high", kind: "hack", text: "白名单外" },
]);
ok(sane.length === 1 && sane[0].lessonId === applied.draftIds[0], "sanitize: 编造 lessonId/白名单外 kind 剔除");

// ---- 手写 diary(工具/命令通道) ----
writeDiary(null, SC, "手写流水测试", "带结论", "manual");
const dRow = getFactsDb().prepare("SELECT task_id, title, outcome FROM diary WHERE status='manual' AND scope=? ORDER BY id DESC LIMIT 1").get(SC);
ok(dRow?.task_id === null && dRow?.title === "手写流水测试" && dRow?.outcome === "带结论", "手写 diary 落库(task_id=null+outcome)");

// ---- buildDetectorJson(公共构造, memorize-lesson 同路径) ----
ok(JSON.parse(buildDetectorJson(["rm -rf", "x"]) ?? "{}").pattern === "rm -rf", "buildDetectorJson: 短词过滤+转义");
ok(buildDetectorJson("not-array") === null, "buildDetectorJson: 非数组 → null");

// ---- detector 链路(注: 用真实教训库的 sed 教训, 只读不改) ----
resetDetector();
noteToolStart("bash", { command: "sed -i 's/a/b/' /tmp/x" });
ok(turnHits.has("l:sed-perl-file-edit"), "noteToolStart: sed -i 命令→turnHits 命中(detector 链路)");
resetDetector();

// ---- 清理(全部测试 scope 数据) ----
getFactsDb().prepare("DELETE FROM facts WHERE scope=?").run(SC);
getFactsDb().prepare("DELETE FROM diary WHERE scope=?").run(SC);
getLessonsDb().prepare("DELETE FROM lessons WHERE scope=?").run(SC);
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
