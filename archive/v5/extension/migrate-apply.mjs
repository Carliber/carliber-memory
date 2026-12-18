// T213 数据迁移(幂等): 在 schema 迁移(pi /reload 自动跑)之后执行一次
//   1. 现有项目回填 kind/paths(按 cwd 规则) + 别名/描述(META 人工知识)
//   2. 删 0 任务壳项目(Windows 路径 + Mac 子目录碎片, 共 33 个, 已授权)
//   3. tongxl 42 条 → classify 自动分拣; 置信 ≥0.6 归入, 否则 NULL(无项目)
//   4. diary 回填 project_id(scope=slug 匹配, 不中 → NULL)
// 用法: node migrate-apply.mjs [--dry-run]
import { getTasksDb, listProjects, toProjectInfo } from "./task.ts";
import { classifyProject } from "./classify.ts";
import { getFactsDb } from "./db.ts";

const dry = process.argv.includes("--dry-run");
const d = getTasksDb();
// 动态基线(pi 在跑时库会变, 不能硬编码)
const base = { tasks: d.prepare("SELECT COUNT(*) c FROM tasks").get().c };
const log = (s) => console.log((dry ? "[dry] " : "") + s);

const REG = [
  { re: /^\/Users\/tongxl\/work\/project\/[^/]+$/, kind: "work" },
  { re: /^\/Users\/tongxl\/work\/document$/, kind: "work" },
  { re: /^\/Users\/tongxl\/personal-project\/[^/]+$/, kind: "personal" },
];
const META = {
  "zhpt-ju": { aliases: ["zhpt", "列检", "运用车间"], description: "运用车间职工上下班道路交通安全管理、私家车统计、人身安全教育台账电子化, 智慧列检" },
  "carliber-memory": { aliases: ["cm", "记忆系统", "pi-memo"], description: "pi 扩展记忆系统: facts/lessons/任务台账/日记, dsh/zcode 三宿主" },
  "carliber-harness": { aliases: ["harness"], description: "Rust AI harness 研究, 参考仓库 codex/goose/kiri" },
  "carliber-context": { aliases: ["context"], description: "pi 压缩扩展, 上下文管理" },
  "document": { aliases: ["文档", "周报", "月报", "绩效"], description: "工作文档: 周报/月报/绩效底稿" },
  "HmisRtk": { aliases: ["rtk"], description: "HmisRtk 公司项目" },
  "ljhmis": { aliases: ["ljh"], description: "ljhmis 公司项目" },
  "dm51-backup": { aliases: ["dm51"], description: "达梦 51 备份迁移" },
  "flai": { aliases: [], description: "个人项目 flai 模板采集" },
  "rust-pet": { aliases: ["桌宠", "pet"], description: "Rust 桌宠 Tauri 应用" },
  "wheelchair-next": { aliases: [], description: "Minecraft 轮椅模组" },
  "zhpt-synchmislj": { aliases: ["synchmislj"], description: "zhpt 同步源 HTTP 拉取" },
  "HmisDataSerivce_SJZ": { aliases: [], description: "HmisDataSerivce_SJZ 公司项目" },
};

// ---- 1. 回填 kind/paths/aliases/description ----
let filled = 0;
for (const p of listProjects()) {
  const rule = REG.find((r) => r.re.test(p.cwd));
  const m = META[p.slug];
  const kind = p.kind === "misc" && rule ? rule.kind : p.kind;
  const paths = p.paths.length ? p.paths : (rule ? [p.cwd] : []);
  const aliases = m ? [...new Set([...p.aliases, ...m.aliases])] : p.aliases;
  const desc = p.description || m?.description || "";
  if (kind !== p.kind || JSON.stringify(paths) !== JSON.stringify(p.paths) || JSON.stringify(aliases) !== JSON.stringify(p.aliases) || desc !== p.description) {
    filled++;
    if (!dry) d.prepare("UPDATE projects SET kind=?, paths=?, aliases=?, description=? WHERE id=?").run(kind, JSON.stringify(paths), JSON.stringify(aliases), desc, p.id);
  }
}
log(`1. 项目 kind/paths/aliases/description 回填: ${filled} 个`);

// ---- 2. 删壳 ----
const shells = listProjects().filter((p) => d.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id=?").get(p.id).c === 0);
for (const p of shells) {
  if (!dry) {
    d.prepare("UPDATE sessions SET project_id=NULL, cwd=COALESCE(cwd, ?) WHERE project_id=?").run(p.cwd, p.id);
    d.prepare("DELETE FROM projects WHERE id=?").run(p.id);
  }
}
log(`2. 删 0 任务壳项目: ${shells.length} 个 (${shells.filter((p) => p.cwd.startsWith("C:")).length} Windows + ${shells.filter((p) => !p.cwd.startsWith("C:")).length} Mac)`);

// ---- 3. 旧 cwd 壳项目(tongxl / work = 非项目目录)的任务 → classify 分拣 ----
const SHELLS = ["tongxl", "work"]; // basename(cwd) 造出来的非项目"项目"
let moved = 0, nulled = 0;
for (const slug of SHELLS) {
  const shell = listProjects().find((p) => p.slug === slug);
  if (!shell) { log(`3. ${slug} 已不存在(幂等跳过)`); continue; }
  const cands = listProjects().filter((p) => !SHELLS.includes(p.slug)).map(toProjectInfo);
  const tasks = d.prepare("SELECT id, title, goal FROM tasks WHERE project_id=?").all(shell.id);
  moved = 0; nulled = 0;
  for (const t of tasks) {
    const r = classifyProject({ cwd: "", text: `${t.title} ${t.goal ?? ""}`, explicit: null, projects: cands, cwdRoot: null });
    const to = r.projectId != null && r.confidence >= 0.6 ? r.projectId : null;
    if (to != null) moved++; else nulled++;
    if (!dry) d.prepare("UPDATE tasks SET project_id=? WHERE id=?").run(to, t.id);
  }
  log(`3. ${slug} ${tasks.length} 条分拣: 归入 ${moved} / 无项目 ${nulled}`);
  if (!dry) {
    d.prepare("UPDATE sessions SET project_id=NULL WHERE project_id=?").run(shell.id);
    d.prepare("DELETE FROM projects WHERE id=?").run(shell.id);
  }
}

// ---- 4. diary 回填 project_id ----
const f = getFactsDb();
const slugMap = new Map(listProjects().map((p) => [p.slug, p.id]));
const diaryRows = f.prepare("SELECT id, scope FROM diary WHERE project_id IS NULL").all();
let dFilled = 0, dNull = 0;
for (const r of diaryRows) {
  const pid = r.scope && slugMap.has(r.scope) ? slugMap.get(r.scope) : null;
  if (pid != null) dFilled++; else dNull++;
  if (!dry) f.prepare("UPDATE diary SET project_id=? WHERE id=?").run(pid, r.id);
}
log(`4. diary project_id 回填: 命中 ${dFilled} / 无项目 ${dNull}`);

// ---- 自检 ----
const nT = d.prepare("SELECT COUNT(*) c FROM tasks").get().c;
const nP = d.prepare("SELECT COUNT(*) c FROM projects").get().c;
const orphan = d.prepare("SELECT COUNT(*) c FROM tasks t WHERE project_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id=t.project_id)").get().c;
const fk = d.prepare("PRAGMA foreign_key_check").all().length;
log(`自检: tasks=${nT} projects=${nP} 孤儿任务=${orphan} FK违规=${fk}`);
if (nT !== base.tasks || orphan || fk) { console.error(`!!! 自检失败(基线 tasks=${base.tasks}), 请从 backups/T213-* 恢复`); process.exit(1); }
console.log(dry ? "dry-run 完成" : "迁移完成");
