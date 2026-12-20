/**
 * scope.ts — 作用域模型: 项目 ID 是唯一作用域 (v6 §4)
 *
 * projects 存于 records(kind='project', id='p:<n>', scope='global')。
 * resolveResolution(cwd): paths 最长前缀 > git 根名/别名 > 项目 cwd 精确匹配; 未注册 -> null (永不自动建项目)。
 * 任何读写不得用 cwd 的 basename 当 scope。
 */
import { basename } from "node:path";
import { execFileSync } from "node:child_process";
import * as BASE from "./base.ts";
import { getRec, insertRec, listRecs, nextSeq, updateRec, type Rec } from "./store.ts";

export interface Project {
  id: number; slug: string; kind: string; description: string; names: string[]; paths: string[]; repo: string; cwd: string; last_active_at: string | null;
}

export const PROJECT_KINDS = ["work", "personal", "infra", "misc"];
export const PROJECT_SLUG_RE = /^[\p{L}\p{N}_.-]+$/u;
export const PROJECT_LINE_BUDGET = 200;

export function recToProject(r: Rec): Project {
  const d = r.data ?? {};
  // v7: names 多值等权(旧 aliases 兼容并入); slug 也算一个叫法
  const names = Array.from(new Set([
    String(r.title),
    ...(Array.isArray(d.names) ? d.names.map(String) : []),
    ...(Array.isArray(d.aliases) ? d.aliases.map(String) : []),
  ].map((s) => s.trim()).filter(Boolean)));
  return {
    id: Number(String(r.id).replace(/^p:/, "")), slug: r.title,
    kind: String(d.kind ?? "misc"), description: String(d.description ?? ""),
    names,
    paths: Array.isArray(d.paths) ? d.paths.map(String) : [],
    repo: String(d.repo ?? ""),
    cwd: String(d.cwd ?? ""),
    last_active_at: d.last_active_at ? String(d.last_active_at) : (r.updated_at ?? null),
  };
}

export function listProjects(): Project[] {
  return listRecs("project", { statuses: ["active"] }).map(recToProject);
}

export function getProject(id: number): Project | undefined {
  const r = getRec(`p:${id}`);
  return r && r.status === "active" ? recToProject(r) : undefined;
}

export function findProjectByName(name: string): Project | undefined {
  const n = name.trim().toLowerCase();
  if (!n) return undefined;
  return listProjects().find((p) => p.slug.toLowerCase() === n || p.names.some((a) => a.toLowerCase() === n));
}

export function upsertProject(
  slug: string,
  patch: { kind?: string; description?: string; names?: string[]; aliases?: string[]; paths?: string[]; repo?: string; cwd?: string } = {},
): number {
  const namesIn = patch.names ?? patch.aliases;
  const hit = listProjects().find((p) => p.slug === slug);
  if (hit) {
    const r = getRec(`p:${hit.id}`)!;
    const d = {
      ...r.data, kind: patch.kind ?? hit.kind, description: patch.description ?? hit.description,
      names: namesIn ?? hit.names.filter((n) => n !== hit.slug), paths: patch.paths ?? hit.paths,
      repo: patch.repo ?? hit.repo, cwd: patch.cwd ?? hit.cwd, last_active_at: BASE.now(),
    };
    delete d.aliases;
    updateRec(r.id, { data: d, ...(patch.description !== undefined ? { body: patch.description } : {}) }, { type: "record.status", actor: "user" });
    return hit.id;
  }
  const id = nextSeq("project_seq");
  insertRec({
    id: `p:${id}`, kind: "project", scope: "global", status: "active", title: slug,
    body: patch.description ?? null,
    data: {
      kind: patch.kind ?? "misc", description: patch.description ?? "",
      names: namesIn ?? [], paths: patch.paths ?? [], repo: patch.repo ?? "", cwd: patch.cwd ?? "", last_active_at: BASE.now(),
    },
    counters: {}, actor: "user",
  });
  return id;
}

export function removeProject(slug: string): { ok: true } | { ok: false; error: string } {
  const p = listProjects().find((x) => x.slug === slug);
  if (!p) return { ok: false, error: `无项目 ${slug}` };
  const tasks = listRecs("task", { scopes: [`p:${p.id}`] }).filter((t) => t.status === "active" || t.status === "queued");
  if (tasks.length) return { ok: false, error: `${slug} 还有 ${tasks.length} 条任务, 先 task move/cancel 清空再 rm` };
  updateRec(`p:${p.id}`, { status: "archived" }, { type: "record.status", actor: "user" });
  // 会话台账不删: project_id 置 NULL
  BASE.getDb().prepare("UPDATE sessions SET project_id = NULL WHERE project_id = ?").run(p.id);
  return { ok: true };
}

const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");

export function gitRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }).trim();
    return out || null;
  } catch { return null; }
}

export function resolveProject(cwd: string): Project | null {
  const c = norm(cwd || "");
  let best: Project | null = null;
  let bestLen = -1;
  for (const p of listProjects()) {
    for (const raw of p.paths) {
      const pp = norm(raw);
      if (pp && (c === pp || c.startsWith(pp + "/")) && pp.length > bestLen) { best = p; bestLen = pp.length; }
    }
  }
  if (best) return best;
  const root = gitRoot(cwd || "");
  if (root) {
    const rn = basename(root).toLowerCase();
    const by = listProjects().find((p) => p.slug.toLowerCase() === rn || p.names.some((a) => a.toLowerCase() === rn));
    if (by) return by;
  }
  const byCwd = listProjects().find((p) => p.cwd && norm(p.cwd) === c);
  return byCwd ?? null;
}

export function scopeOfProject(projectId: number | null): string {
  return projectId == null ? "none" : `p:${projectId}`;
}

export function resolveScope(cwd: string): { projectId: number | null; scope: string; project: Project | null } {
  const project = resolveProject(cwd);
  return { projectId: project?.id ?? null, scope: scopeOfProject(project?.id ?? null), project };
}

// ---------- 本地确定性归类(任务标题 -> 项目) ----------

export function bigrams(s: string): Set<string> {
  const t = s.replace(/[\s\p{P}]/gu, "").toLowerCase();
  const o = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) o.add(t.slice(i, i + 2));
  return o;
}

export function bigramRecall(text: string, poolText: string): number {
  const a = bigrams(text);
  const b = bigrams(poolText);
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return hit / a.size;
}

/** 任务标题归类: 显式参数 > 名字完整出现(1.0) > 标题 bigram 召回 ≥0.4; 都不中 -> null */
export function classifyProject(title: string): Project | null {
  const t = title.toLowerCase();
  let best: Project | null = null;
  let bestScore = 0;
  for (const p of listProjects()) {
    const names = p.names.filter((n) => n && n.length >= 2);
    if (names.some((n) => t.includes(n.toLowerCase()))) return p;
    const pool = [...p.names, p.description].join(" ");
    const score = bigramRecall(title, pool);
    if (score >= 0.4 && score > bestScore) { best = p; bestScore = score; }
  }
  return best;
}

// ---------- v7: 装载段项目行 + project 工具 ----------

/** [项目台账] 载入行(≤200 字): 当前项目或未注册提示 + 全量项目数; 超预算自裁描述/又名/路径, 绝不丢当前项目行
 * 当前项目判定优先级(用户拍板: 会话身份跟实际写入): 会话 projectId(观察器跟随实际编辑所属项目) > 开局 scope > cwd 归类 */
export function projectLoadLine(cwd: string, scope: string, projectId?: number | null): string {
  const projects = listProjects();
  const total = `[项目台账] 共 ${projects.length} 个项目(完整 /projects)`;
  const proj = (projectId != null ? projects.find((p) => p.id === projectId) : undefined)
    ?? projects.find((p) => scope === `p:${p.id}`)
    ?? resolveProject(cwd);
  if (!proj) return `${total}\n当前目录未注册项目 — 用户告知项目名后 project add/update`;
  const others = proj.names.filter((n) => n !== proj.slug);
  const base = `当前项目: ${proj.slug} [${proj.kind}]`;
  const path0 = proj.paths[0] ?? proj.cwd ?? cwd;
  const avail = PROJECT_LINE_BUDGET - total.length - 1;
  const trimTo = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`);
  let desc = proj.description ? ` — ${proj.description}` : "";
  let alias = others.length ? ` (又名: ${others.slice(0, 6).join(" / ")})` : "";
  let pathPart = ` · 路径: ${path0}`;
  const fits = () => (base + desc + alias + pathPart).length <= avail;
  if (!fits()) {
    const room = avail - (base + alias + pathPart).length - 3;
    desc = proj.description ? ` — ${trimTo(proj.description, Math.max(8, Math.min(60, room)))}` : "";
  }
  if (!fits()) {
    const room = avail - (base + desc + pathPart).length - 9;
    alias = others.length && room >= 4 ? ` (又名: ${trimTo(others.slice(0, 3).join(" / "), Math.min(60, room))})` : "";
  }
  if (!fits()) {
    const room = avail - (base + desc + alias).length - 6;
    pathPart = room >= 8 ? ` · 路径: ${trimTo(path0, room)}` : "";
  }
  let line = base + desc + alias + pathPart;
  if (line.length > avail) line = trimTo(line, avail);
  return `${total}\n${line}`;
}

export interface ProjectToolParams {
  action: string; name?: string; names?: string; description?: string; kind?: string;
  paths?: string; repo?: string;
}

const csv = (s?: string): string[] | undefined => s === undefined ? undefined : s.split(/[,，]/).map((x) => x.trim()).filter(Boolean);

/** project 工具(action): get/list/update/add/rm (v7 §4.2) */
export function projectAction(p: ProjectToolParams, ctx: { cwd?: string; scope?: string } = {}): string {
  const action = String(p.action ?? "").trim();
  const fmt = (pr: Project): string => {
    const others = pr.names.filter((n) => n !== pr.slug);
    return `${pr.slug} [${pr.kind}]${pr.description ? ` — ${pr.description}` : ""}${others.length ? ` (又名: ${others.join(" / ")})` : ""}${pr.repo ? ` · repo: ${pr.repo}` : ""} · ${pr.paths.length} 路径 · 最近: ${pr.last_active_at ?? "?"}`;
  };
  if (action === "list") {
    const rows = listProjects();
    return rows.length ? rows.map(fmt).join("\n") : "(无项目)";
  }
  if (action === "get") {
    const pr = p.name ? findProjectByName(p.name) : (listProjects().find((x) => ctx.scope === `p:${x.id}`) ?? resolveProject(ctx.cwd ?? ""));
    if (!pr) return p.name ? `Error: 无项目 ${p.name}` : "当前目录未注册项目";
    return `${fmt(pr)}\n  paths: ${pr.paths.join(", ") || "(无)"}\n  cwd: ${pr.cwd || "(无)"}`;
  }
  if (action === "add") {
    const name = (p.name ?? "").trim();
    if (!name || !PROJECT_SLUG_RE.test(name)) return `Error: 项目名只允许字母(含中文)/数字/_.-: ${name}`;
    if (listProjects().some((x) => x.slug === name)) return `Error: 项目 ${name} 已存在, 用 update`;
    const kind = p.kind && PROJECT_KINDS.includes(p.kind) ? p.kind : "misc";
    upsertProject(name, {
      kind, description: p.description ?? "", names: csv(p.names) ?? [], paths: csv(p.paths) ?? [],
      repo: p.repo ?? "", cwd: ctx.cwd ?? "",
    });
    return `已注册项目 ${name} [${kind}]`;
  }
  if (action === "update") {
    const name = (p.name ?? "").trim();
    if (!name) return "Error: update 需要 name";
    const pr = findProjectByName(name);
    if (!pr) return `Error: 未注册项目 ${name}(用 add)`;
    if (p.kind && !PROJECT_KINDS.includes(p.kind)) return "Error: kind 须为 work|personal|infra|misc";
    const names = csv(p.names);
    upsertProject(pr.slug, {
      kind: p.kind ?? undefined, description: p.description ?? undefined,
      names: names === undefined ? undefined : names, paths: csv(p.paths), repo: p.repo,
    });
    return `已更新项目 ${pr.slug}`;
  }
  if (action === "rm") {
    const name = (p.name ?? "").trim();
    if (!name) return "Error: rm 需要 name";
    const pr = findProjectByName(name);
    if (!pr) return `Error: 无项目 ${name}`;
    const r = removeProject(pr.slug);
    return r.ok ? `已删项目 ${pr.slug}` : (r as { ok: false; error: string }).error;
  }
  return "Error: action 须为 get|list|update|add|rm";
}
