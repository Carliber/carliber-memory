/**
 * classify.ts — 任务/日记自动归类到项目(T213)
 * 项目 = 注册表条目(name/aliases/description/paths/kind), cwd 只是线索之一不是键。
 * 纯本地打分不调 LLM(归类是每条任务都跑的高频路径)。
 *   线索优先级: 显式 project= → 路径命中 paths/git 根 → 语义 bigram 打分(name+aliases+description) → 无项目
 *   置信 < CONFIRM 阈值时调用方应提示确认, 不瞎猜。
 */
import { execFileSync } from "node:child_process";

export type ProjectKind = "work" | "personal" | "infra" | "misc";

export interface ProjectInfo {
  id: number;
  name: string;
  aliases: string[];
  description: string;
  paths: string[];
  kind: ProjectKind;
}

export interface ClassifyResult {
  projectId: number | null;
  confidence: number;      // 0..1
  reason: string;          // 给人看的依据
  needConfirm: boolean;    // confidence < CONFIRM 且非显式
}

/** 低于此置信 → needConfirm(注入段提示"请确认归属"), 但仍采用(比 NULL 有用) */
export const CONFIRM = 0.6;
/** 低于此置信 → 视为无匹配 */
export const FLOOR = 0.35;

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** git 根目录(向上找); 无 git/超时 → null。同步调用, 500ms 超时 */
export function gitRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500 });
    const root = out.trim();
    return root && root !== cwd ? root : (root || null);
  } catch {
    return null;
  }
}

/** cwd 与路径候选的命中分: 精确=1, 前缀=按深度衰减(子目录越深越弱), 否则 0 */
export function pathScore(cwd: string, candidate: string): number {
  const c = norm(cwd), p = norm(candidate);
  if (!p) return 0;
  if (c === p) return 1;
  if (c.startsWith(p + "/")) {
    const depth = c.slice(p.length + 1).split("/").filter(Boolean).length;
    return Math.max(0.4, 1 - depth * 0.15);
  }
  return 0;
}

// ---------- 文本归一与 bigram(与 task.ts titleSimilar 同源, 提出来共用) ----------
const PUNCT = /[\s（）()【】\[\]·•:：,，.。;；!！?？\-_/\\'"「」《》<>|~`+=*#@$%&^]/g;
export function normText(s: string): string {
  return s.toLowerCase().replace(PUNCT, "");
}
export function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}
export function dice(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return (2 * hit) / (a.size + b.size);
}

/** 关键词权重: 短词/数字/通用词降噪 */
const STOP = new Set(["任务", "修复", "功能", "问题", "项目", "新增", "修改", "更新", "优化", "实现", "调整", "检查", "验证", "测试", "文档", "同步", "分析", "下载", "安装", "生成", "处理", "支持", "完成", "收尾"]);

/**
 * 语义分: title+goal 与 name/aliases(完整出现, 权重 1) + description(召回率: 标题 bigram 有多少出现在描述里, 权重 0.85)
 * 不用 dice: 任务标题短、描述长, dice 被描述长度稀释(实测 0.10), 召回率才反映"说的是不是这件事"
 * 返回 0..1
 */
export function semanticScore(text: string, proj: ProjectInfo): number {
  const nt = normText(text);
  if (!nt) return 0;
  let best = 0;
  for (const alias of [proj.name, ...proj.aliases]) {
    const a = normText(alias);
    if (a.length >= 2 && !STOP.has(a) && nt.includes(a)) {
      // 完整词匹配; 名字越长越可信(2 字 0.8, ≥4 字 1.0)
      best = Math.max(best, Math.min(1, 0.7 + a.length * 0.075));
    }
  }
  if (proj.description) {
    const db = bigrams(normText(proj.description));
    const tb = [...bigrams(nt)].filter((g) => !STOP.has(g)); // 去 bigram 停用片段
    if (tb.length) {
      const hit = tb.filter((g) => db.has(g)).length;
      const recall = hit / tb.length;
      // 召回率放大 1.5 倍封顶 0.85(描述命中不应超过名字命中); 标题太短(<3 bigram)时降权防巧合
      const short = tb.length < 3 ? 0.7 : 1;
      best = Math.max(best, Math.min(0.85, recall * 1.5 * short));
    }
  }
  return best;
}

export interface ClassifyInput {
  cwd: string;
  text: string;                      // title (+ goal)
  explicit?: string | null;          // 用户指定项目名/别名
  projects: ProjectInfo[];           // 全部注册项目
  cwdRoot?: string | null;           // 可预计算传入, 避免重复 spawn git
}

/** 解析显式项目名(精确 name / alias, 大小写不敏感) */
export function resolveByName(projects: ProjectInfo[], q: string): ProjectInfo | undefined {
  const nq = normText(q);
  return projects.find((p) => normText(p.name) === nq || p.aliases.some((a) => normText(a) === nq));
}

/**
 * 主入口。返回 projectId 为 null 表示无项目(调用方挂 NULL)。
 * 打分规则:
 *   显式       → 1.0
 *   路径       → pathScore(cwd, paths∪git根) 取最高, ≥0.4 即采用
 *   语义       ≥ FLOOR 采用; 与路径同时存在时取 max(路径, 语义) 但路径优先(路径是硬线索)
 *   都不中     → null, confidence 0
 */
export function classifyProject(input: ClassifyInput): ClassifyResult {
  const { cwd, text, projects } = input;
  if (!projects.length) return { projectId: null, confidence: 0, reason: "无注册项目", needConfirm: false };

  // 1. 显式
  if (input.explicit) {
    const p = resolveByName(projects, input.explicit);
    if (p) return { projectId: p.id, confidence: 1, reason: `显式指定「${p.name}」`, needConfirm: false };
    return { projectId: null, confidence: 0, reason: `显式指定的项目「${input.explicit}」不存在(先 /memory project add)`, needConfirm: true };
  }

  // 2. 路径: 只看各项目自己登记的 paths(git 根不属于任何项目, 不能当所有项目的候选)
  const root = input.cwdRoot === undefined ? gitRoot(cwd) : input.cwdRoot;
  let bestPath: { p: ProjectInfo; s: number } | null = null;
  for (const p of projects) {
    for (const cand of p.paths) {
      const s = pathScore(cwd, cand);
      if (s > 0 && (!bestPath || s > bestPath.s)) bestPath = { p, s };
    }
  }
  // git 根目录名与项目名/别名精确相同 → 强线索 0.9(高于 paths 子目录衰减, 低于精确 1.0)
  if (root) {
    const rn = normText(basenameOf(root));
    const byName = projects.find((p) => normText(p.name) === rn || p.aliases.some((a) => normText(a) === rn));
    if (byName) bestPath = bestPath && bestPath.s >= 0.9 ? bestPath : { p: byName, s: 0.9 };
  }

  // 3. 语义
  let bestSem: { p: ProjectInfo; s: number } | null = null;
  for (const p of projects) {
    const s = semanticScore(text, p);
    if (s >= FLOOR && (!bestSem || s > bestSem.s)) bestSem = { p, s };
  }

  // 合成: 路径优先; 语义补充
  if (bestPath && bestSem && bestPath.p.id !== bestSem.p.id) {
    // 冲突: 路径与语义指向不同项目 → 语义置信明显高于路径时取语义(如 cwd=~ 但标题明确写 zhpt-ju)
    if (bestSem.s >= 0.8 && bestPath.s < 0.7) {
      return { projectId: bestSem.p.id, confidence: bestSem.s, reason: `语义「${bestSem.p.name}」(${bestSem.s.toFixed(2)}) 压过路径(${bestPath.s.toFixed(2)})`, needConfirm: bestSem.s < CONFIRM };
    }
    return { projectId: bestPath.p.id, confidence: bestPath.s, reason: `路径「${bestPath.p.name}」(${bestPath.s.toFixed(2)}), 语义另指「${bestSem.p.name}」`, needConfirm: bestPath.s < CONFIRM };
  }
  if (bestPath) return { projectId: bestPath.p.id, confidence: bestPath.s, reason: `路径「${bestPath.p.name}」(${bestPath.s.toFixed(2)})`, needConfirm: bestPath.s < CONFIRM };
  if (bestSem) return { projectId: bestSem.p.id, confidence: bestSem.s, reason: `语义「${bestSem.p.name}」(${bestSem.s.toFixed(2)})`, needConfirm: bestSem.s < CONFIRM };

  return { projectId: null, confidence: 0, reason: "无匹配(无项目)", needConfirm: false };
}

function basenameOf(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}
