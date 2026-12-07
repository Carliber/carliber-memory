// T213 历史日记并条(一次性): 同项目同 local_date, 标题相似(Dice≥0.5 或包含≥4字) → mergeDiary
// 规则只对迁移前旧双条(task 归档条 + 手写条)有效; 新条目已走合并窗口
// 用法: node diary-dedup.mjs [--dry-run]
import { getFactsDb, mergeDiary, localDateOf } from "./db.ts";
import { bigrams, dice, normText } from "./classify.ts";

const dry = process.argv.includes("--dry-run");
const f = getFactsDb();
const rows = f.prepare("SELECT id, local_date, project_id, title, outcome, minutes, status FROM diary ORDER BY local_date, project_id, id").all();
const byKey = new Map();
for (const r of rows) {
  const k = `${r.local_date}|${r.project_id ?? ""}`;
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push(r);
}
const sim = (a, b) => {
  const na = normText(a), nb = normText(b);
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return true;
  return dice(bigrams(na), bigrams(nb)) >= 0.5;
};
let pairs = 0, merged = 0;
const plan = [];
for (const [k, list] of byKey) {
  const used = new Set();
  for (let i = 0; i < list.length; i++) {
    if (used.has(list[i].id)) continue;
    const grp = [list[i]];
    for (let j = i + 1; j < list.length; j++) {
      if (used.has(list[j].id)) continue;
      if (grp.some((g) => sim(g.title, list[j].title))) { grp.push(list[j]); used.add(list[j].id); }
    }
    if (grp.length > 1) { pairs += grp.length - 1; plan.push(grp); }
  }
}
console.log(`${dry ? "[dry] " : ""}候选组 ${plan.length}, 可并入 ${pairs} 条`);
for (const grp of plan.slice(0, 60)) {
  console.log(`  ${grp[0].local_date} [${grp[0].project_id ?? "-"}] 保留 #${grp[0].id} ← ${grp.slice(1).map((g) => `#${g.id}`).join(",")}`);
  console.log(`     ${grp.map((g) => g.title.slice(0, 34)).join("  ／  ")}`);
}
if (plan.length > 60) console.log(`  … 另 ${plan.length - 60} 组`);
// 人工复核排除(同日同项目但不是同一事件; dry-run 抽查后定)
const EXCLUDE = new Set([66, 149]);
const final = dry ? plan : plan.filter((g) => !EXCLUDE.has(g[0].id));
console.log(`执行 ${final.length} 组(排除 ${plan.length - final.length} 组)`);
if (!dry) {
  for (const grp of final) merged += mergeDiary(grp[0].id, grp.slice(1).map((g) => g.id)).merged;
  const n = f.prepare("SELECT COUNT(*) c FROM diary").get().c;
  console.log(`并条完成: 并入 ${merged} 条, diary 剩 ${n} 条`);
}
