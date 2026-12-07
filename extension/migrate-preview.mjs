// T213 迁移预览(只读): 对真库副本跑 classify, 输出 tongxl 42 条分拣清单 + Windows 壳项目清单
// 用法: CARLIBER_STATE_DIR=<副本目录> node migrate-preview.mjs > docs/T213-triage.md
import { getTasksDb, listProjects, toProjectInfo } from "./task.ts";
import { classifyProject } from "./classify.ts";

const d = getTasksDb();
// 现有项目: 先按已知路径规则补 kind/paths(与正式迁移同逻辑, 这里只是预览所以只改副本)
const rows = listProjects();
const REG = [
  { re: /^\/Users\/tongxl\/work\/project\/[^/]+$/, kind: "work" },
  { re: /^\/Users\/tongxl\/work\/document$/, kind: "work" },
  { re: /^\/Users\/tongxl\/personal-project\/[^/]+$/, kind: "personal" },
];
const out = ["# T213 迁移分拣预览 (只读生成, 未写真库)", ""];
out.push("## 1. 现有项目 → kind/paths 回填规则", "");
out.push("| slug | cwd | kind(推断) | 任务数 |", "|---|---|---|---|");
for (const p of rows) {
  const rule = REG.find((r) => r.re.test(p.cwd));
  const n = d.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id=?").get(p.id).c;
  out.push(`| ${p.slug} | ${p.cwd} | ${rule?.kind ?? (p.cwd.startsWith("C:") ? "DELETE(壳)" : "misc")} | ${n} |`);
}

out.push("", "## 2. 0 任务项目(建议删除)", "");
const shells = rows.filter((p) => d.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id=?").get(p.id).c === 0);
out.push(`共 ${shells.length} 个: ${shells.map((p) => p.slug).join(", ")}`);

out.push("", "## 3. `tongxl` 42 条 → classify 自动分拣", "");
out.push("规则: 标题+goal 语义打分, 置信 ≥0.6 归入; <0.6 → 无项目(NULL)。`tongxl` 本身不参与候选(否则名字命中全归自己)。", "");
out.push("| id | 状态 | 标题 | 归入 | 置信 | 依据 |", "|---|---|---|---|---|---|");
const tongxl = rows.find((p) => p.slug === "tongxl");
const cands = rows.filter((p) => p.id !== tongxl?.id && !shells.includes(p)).map((p) => {
  const rule = REG.find((r) => r.re.test(p.cwd));
  return { ...toProjectInfo(p), paths: rule ? [p.cwd] : p.paths, kind: rule?.kind ?? "misc" };
});
// 补别名/描述(人工知识, 让预览接近真实; 正式迁移时通过 /memory project 写入)
const META = {
  "zhpt-ju": { aliases: ["zhpt", "列检", "运用车间"], description: "运用车间职工上下班道路交通安全管理、私家车统计、人身安全教育台账电子化, 智慧列检" },
  "carliber-memory": { aliases: ["cm", "记忆系统", "pi-memo"], description: "pi 扩展记忆系统: facts/lessons/任务台账/日记, dsh/zcode 三宿主" },
  "carliber-harness": { aliases: ["harness"], description: "Rust AI harness 研究, 参考仓库 codex/goose/kiri" },
  "carliber-context": { aliases: ["context"], description: "pi 压缩扩展, 上下文管理" },
  "carliber-ui": { aliases: [], description: "pi UI 扩展 footer 等" },
  "document": { aliases: ["文档", "周报", "月报", "绩效"], description: "工作文档: 周报/月报/绩效底稿" },
  "HmisRtk": { aliases: ["rtk"], description: "HmisRtk 公司项目" },
  "ljhmis": { aliases: ["ljh"], description: "ljhmis 公司项目" },
  "dm51-backup": { aliases: ["dm51"], description: "达梦 51 备份迁移" },
  "flai": { aliases: [], description: "个人项目 flai 模板采集" },
  "rust-pet": { aliases: ["桌宠", "pet"], description: "Rust 桌宠 Tauri 应用" },
  "wheelchair-next": { aliases: [], description: "Minecraft 轮椅模组" },
  "zhpt-synchmislj": { aliases: ["synchmislj"], description: "zhpt 同步源 HTTP 拉取" },
};
for (const c of cands) { const m = META[c.name]; if (m) { c.aliases = [...new Set([...c.aliases, ...m.aliases])]; c.description = c.description || m.description; } }

const tasks = d.prepare("SELECT id, status, title, goal FROM tasks WHERE project_id=? ORDER BY id").all(tongxl.id);
const tally = {};
for (const t of tasks) {
  const r = classifyProject({ cwd: "", text: `${t.title} ${t.goal ?? ""}`, explicit: null, projects: cands, cwdRoot: null });
  const to = r.projectId == null ? "(无项目)" : cands.find((c) => c.id === r.projectId).name;
  tally[to] = (tally[to] ?? 0) + 1;
  out.push(`| T${t.id} | ${t.status} | ${t.title.slice(0, 40)} | ${to} | ${r.confidence.toFixed(2)} | ${r.reason} |`);
}
out.push("", "### 汇总", "");
for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) out.push(`- ${k}: ${v}`);

console.log(out.join("\n"));
