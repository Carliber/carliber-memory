/**
 * commands.ts — /memory 与 /lesson 命令族(从 index.ts 拆出)
 * 依赖注入: getSlug() 取当前项目 slug(ephemeral 会话为空串)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  listActiveLessons, listLessonsByStatus, listResidentLessons, getLesson, setLessonStatus, setLessonResident, bumpLessonCounter, isLessonDormant,
  factsForLoad, searchFacts, searchLessons, resolveConflict, listConflicts, applyConsolidation,
  stats, getFactsDb, now, writeFailureLog, insertLessonDraft, writeDiaryEntry, updateDiary, mergeDiary, diaryRecent, localTimeOf, listReminders, feedbackRecent,
} from "./db.ts";
import { listProjects, upsertProject, getTasksDb, projectId as defaultPid, sessionKey as sessKey, resolveProjectId } from "./task.ts";
import { callConsolidate } from "./advisor.ts";

interface Ctx { hasUI: boolean; ui: { notify: (msg: string, level?: string) => void } }

function projLabelOf(pid: number): string {
  const r = getTasksDb().prepare("SELECT slug FROM projects WHERE id=?").get(pid) as { slug: string } | undefined;
  return r?.slug ?? `#${pid}`;
}

export function registerMemoryCommands(pi: ExtensionAPI, getSlug: () => string): void {
  // ---- /lesson 兼容命令(M4: lesson-inject 退役后习惯保留) ----
  pi.registerCommand("lesson", {
    description: "教训库(兼容): list | fail <id>(犯错计数+1并记审计) | on|off <id>(启停)",
    handler: async (argsStr, ctx) => {
      const c = ctx as unknown as Ctx;
      const notify = (msg: string) => { if (c.hasUI) c.ui.notify(msg, "info"); };
      const [cmd, id] = argsStr.trim().split(/\s+/);
      if (!cmd || cmd === "list") {
        const rows = listActiveLessons(getSlug());
        notify(rows.length ? rows.map((l) => `${l.severity.padEnd(8)} ${l.id}  hit=${l.counters.hit} fail=${l.counters.failure}`).join("\n") : "(空)");
        return;
      }
      const l = id ? getLesson(id) : undefined;
      if (!l) { notify(`无此教训: ${id}`); return; }
      if (cmd === "fail") {
        bumpLessonCounter(l.id, "failure");
        writeFailureLog(getSlug(), l.id, null, "/lesson fail 手动记错");
        notify(`${l.id} fail=${l.counters.failure + 1}(已记 failure_log; 级别仅 severity 决定, 升级用 /memory 前改 severity)`);
      } else if (cmd === "on" || cmd === "off") {
        setLessonStatus(l.id, cmd === "on" ? "active" : "archived");
        notify(`${l.id} ${cmd}`);
      } else {
        notify("用法: /lesson [list | fail <id> | on <id> | off <id>]");
      }
    },
  });

  // ---- /memory 命令族 ----
  pi.registerCommand("memory", {
    description: "carliber-memory: /memory facts|diary|project|worklog|lessons|lesson|search|approve|reject|resident|resolve|consolidate|dormancy|log|noise|useful|stats",
    handler: async (argsStr, ctx) => {
      const c = ctx as unknown as Ctx;
      const notify = (msg: string) => { if (c.hasUI) c.ui.notify(msg, "info"); };
      const [cmd, ...rest] = argsStr.trim().split(/\s+/);
      const arg = rest.join(" ");
      const slug = getSlug();
      switch (cmd || "stats") {
        case "facts": {
          const rows = /--expired/.test(arg)
            ? (getFactsDb().prepare("SELECT * FROM facts WHERE valid_until IS NOT NULL AND valid_until <= ?").all(now()) as { id: string; content: string }[])
            : factsForLoad(slug);
          notify(rows.length ? rows.map((f) => `[${f.id}] ${f.content}${("tags" in f && f.tags) ? ` (${f.tags})` : ""}`).join("\n") : "(空)");
          break;
        }
        case "diary": {
          // T213: 一个工作单元一条; add [--project x] [--min N] [--outcome 文本] | list [--since N] [--project x|all] | edit <id> <文本> | merge <id> <id...>
          const pm = arg.match(/--project\s+(\S+)/);
          const pid = pm && pm[1] !== "all" ? resolveProjectId(pm[1]) : (pm ? null : defaultPid);
          const add = arg.match(/^add\s+(.+)$/);
          if (add) {
            const body = add[1].replace(/--project\s+\S+/, "").replace(/--min\s+\d+/, "").replace(/--outcome\s+("[^"]*"|\S+)/, "").trim();
            const mins = Number(arg.match(/--min\s+(\d+)/)?.[1]) || null;
            const outcome = arg.match(/--outcome\s+("[^"]*"|\S+)/)?.[1]?.replace(/^"|"$/g, "") ?? null;
            if (!body) { notify("用法: /memory diary add <文本> [--project 名] [--outcome 结果] [--min 分钟]"); break; }
            const r = writeDiaryEntry({ projectId: pid, scope: slug, title: body.slice(0, 80), outcome, status: "manual", minutes: mins, sessionKey: sessKey });
            notify(`${r.merged ? "已合并到" : "已记"}日记 #${r.id}: ${body.slice(0, 60)}${pid != null ? ` → ${projLabelOf(pid)}` : " (无项目)"}`);
            break;
          }
          const edit = arg.match(/^edit\s+(\d+)\s+([\s\S]+)$/);
          if (edit) {
            notify(updateDiary(Number(edit[1]), { title: edit[2].slice(0, 80) }) ? `日记 #${edit[1]} 已改` : `无日记 #${edit[1]}`);
            break;
          }
          const merge = arg.match(/^merge\s+(\d+)\s+([\d\s]+)$/);
          if (merge) {
            const r = mergeDiary(Number(merge[1]), merge[2].trim().split(/\s+/).map(Number).filter((n) => n !== Number(merge[1])));
            notify(`已把 ${r.merged} 条并入日记 #${merge[1]}`);
            break;
          }
          const m = arg.match(/--since\s+(\d+)/);
          const rows = diaryRecent(m ? Number(m[1]) : 3, pid ?? null);
          if (!rows.length) { notify(`(近 ${m ? m[1] : 3} 天无日记${pm?.[1] === "all" ? "" : pid != null ? ` · 项目 ${projLabelOf(pid)}` : ""})`); break; }
          const byDay = new Map();
          for (const d of rows) { if (!byDay.has(d.local_date)) byDay.set(d.local_date, []); byDay.get(d.local_date).push(d); }
          const out = [];
          for (const [day, list] of byDay) {
            out.push(`${day}`);
            for (const d of list) out.push(`  #${d.id} ${localTimeOf(d.ts)} ${d.title}${d.outcome ? ` — ${d.outcome}` : ""}${d.minutes ? ` (${d.minutes}min)` : ""}${pm?.[1] === "all" || pid == null ? ` [${d.project_id != null ? projLabelOf(d.project_id) : "无项目"}]` : ""}`);
          }
          notify(out.join("\n"));
          break;
        }
        case "project": {
          // T213 项目注册表: list | add <名> [--kind work|personal|infra|misc] [--desc 文本] [--alias a,b] [--path p1,p2] | <名> [--desc] [--alias] [--path] [--kind] | rm <名>
          if (!arg || arg === "list") {
            const rows = listProjects();
            notify(rows.length ? rows.map((p) => `${p.slug} [${p.kind}]${p.description ? ` — ${p.description.slice(0, 50)}` : ""}${p.aliases.length ? ` (别名: ${p.aliases.join(", ")})` : ""} · ${p.paths.length} 路径`).join("\n") : "无项目");
            break;
          }
          const rm = arg.match(/^rm\s+(\S+)$/);
          if (rm) {
            const t = getTasksDb();
            const row = t.prepare("SELECT id FROM projects WHERE slug=?").get(rm[1]);
            if (!row) { notify(`无项目 ${rm[1]}`); break; }
            const n = t.prepare("SELECT COUNT(*) c FROM tasks WHERE project_id=?").get(row.id).c;
            if (n > 0) { notify(`${rm[1]} 还有 ${n} 条任务, 先 task move/cancel 清空再 rm`); break; }
            t.prepare("DELETE FROM sessions WHERE project_id=?").run(row.id);
            t.prepare("DELETE FROM projects WHERE id=?").run(row.id);
            notify(`已删项目 ${rm[1]}(0 任务)`);
            break;
          }
          const addM = arg.match(/^add\s+(\S+)\s*([\s\S]*)$/);
          const name = addM ? addM[1] : arg.split(/\s+/)[0];
          const body = addM ? addM[2] : arg.slice(name.length);
          const kind = body.match(/--kind\s+(\w+)/)?.[1];
          if (kind && !["work", "personal", "infra", "misc"].includes(kind)) { notify("--kind 须为 work|personal|infra|misc"); break; }
          const desc = body.match(/--desc\s+("[^"]*"|[^-][^\s]*(?:\s+(?!-)[^\s]+)*)/)?.[1]?.replace(/^"|"$/g, "") ?? null;
          const aliases = body.match(/--alias\s+(\S+)/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
          const paths = body.match(/--path\s+(\S+)/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
          if (!/^[\w.-]+$/.test(name)) { notify(`项目名只允许字母数字 _ - . : ${name}`); break; }
          const existed = !!getTasksDb().prepare("SELECT id FROM projects WHERE slug=?").get(name);
          upsertProject(name, { kind: kind ?? undefined, description: desc ?? undefined, aliases: aliases ?? undefined, paths: paths ?? undefined });
          notify(`${existed ? "已更新" : "已注册"}项目 ${name}${kind ? ` [${kind}]` : ""}${desc ? ` — ${desc.slice(0, 40)}` : ""}${aliases ? ` 别名:${aliases.join(",")}` : ""}${paths ? ` 路径:${paths.length}条` : ""}`);
          break;
        }
        case "worklog": {
          // T213 工作日志: kind=work 项目的 diary = 周报/月报原料。--since N 天(默认 7) --project 名 --all(含非 work)
          const m = arg.match(/--since\s+(\d+)/);
          const days = m ? Number(m[1]) : 7;
          const pm2 = arg.match(/--project\s+(\S+)/);
          const only = pm2 ? resolveProjectId(pm2[1]) : null;
          const works = new Set(listProjects().filter((p) => p.kind === "work" || /--all/.test(arg)).map((p) => p.id));
          const rows = diaryRecent(days, only).filter((d) => d.project_id != null && works.has(d.project_id));
          if (!rows.length) { notify(`(近 ${days} 天无工作项目日记; 项目 kind 须为 work: /memory project <名> --kind work)`); break; }
          const byProj = new Map();
          for (const d of rows) { if (!byProj.has(d.project_id)) byProj.set(d.project_id, []); byProj.get(d.project_id).push(d); }
          const out = [`工作日志 近 ${days} 天 (${rows.length} 条, 工时 ${rows.reduce((s, d) => s + (d.minutes ?? 0), 0)}min)`];
          for (const [pid2, list] of byProj) {
            out.push(`\n## ${projLabelOf(pid2)}`);
            const byDay = new Map();
            for (const d of list) { if (!byDay.has(d.local_date)) byDay.set(d.local_date, []); byDay.get(d.local_date).push(d); }
            for (const [day, dl] of byDay) out.push(`${day}: ` + dl.map((d) => `${d.title}${d.outcome ? `(${d.outcome})` : ""}${d.minutes ? `[${d.minutes}m]` : ""}`).join("; "));
          }
          notify(out.join("\n"));
          break;
        }
        case "lessons": {
          const rows = /--pending/.test(arg) ? listLessonsByStatus("pending") : listActiveLessons(slug);
          const sev = arg.match(/--sev\s+(\w+)/)?.[1];
          const filtered = sev ? rows.filter((l) => l.severity === sev) : rows;
          notify(filtered.length ? filtered.map((l) => {
            const det = l.detector?.type === "argsRegex" ? ` 触发词:${l.detector.pattern}` : "";
            return `${l.severity.padEnd(8)} ${l.id}  hit=${l.counters.hit} fail=${l.counters.failure}\n    ${l.title}${det}`;
          }).join("\n") : "(无)");
          break;
        }
        case "lesson": {
          const add = arg.match(/^add\s+(\S+)\s+([\s\S]+)$/); // title 无空格 + advice
          if (add) {
            const r = insertLessonDraft(add[1].slice(0, 80), add[2].trim(), "medium", slug, null, "user");
            if (!r.ok) { notify(`教训写入被拒: ${r.reason}`); break; }
            setLessonStatus(r.id, "active"); // 人工通道直接生效
            notify(`教训已生效: ${r.id} ${add[1]}`);
            break;
          }
          notify("用法: /memory lesson add <标题无空格> <advice>");
          break;
        }
        case "search": {
          if (!arg) { notify("用法: /memory search <关键词>"); break; }
          const f = searchFacts(arg).filter((x) => x.scope === "global" || x.scope === slug);
          const l = searchLessons(arg);
          notify([
            f.length ? `facts:\n${f.map((x) => `[${x.id}] ${x.content}`).join("\n")}` : "facts: (无)",
            l.length ? `lessons:\n${l.map((x) => `[${x.id}] ${x.title}`).join("\n")}` : "lessons: (无)",
          ].join("\n"));
          break;
        }
        case "approve":
        case "reject": {
          const l = rest[0] ? getLesson(rest[0]) : undefined;
          if (!l) { notify(`无此教训: ${rest[0]}`); break; }
          if (l.status !== "pending") { notify(`${l.id} 状态=${l.status}, 仅 pending 可审批`); break; }
          setLessonStatus(l.id, cmd === "approve" ? "active" : "archived");
          notify(`${l.id} → ${cmd === "approve" ? "active" : "archived"}`);
          break;
        }
        case "resident": {
          const l = rest[0] ? getLesson(rest[0]) : undefined;
          if (!l) { notify(`无此教训: ${rest[0]}`); break; }
          if (l.resident) {
            setLessonResident(l.id, false);
            notify(`${l.id} 常驻=关(回命中触发)`);
          } else {
            const evicted = setLessonResident(l.id, true);
            notify(`${l.id} 常驻=开(每轮装载全文)${evicted ? `; 超限 FIFO 挤掉最老: ${evicted}` : ""}`);
          }
          break;
        }
        case "resolve": {
          const rows = listConflicts(slug);
          const pick = rest[0];
          if (pick) {
            const r = resolveConflict(pick);
            notify("error" in r ? r.error : `已裁决: ${pick} 生效, 共处理 ${r.resolved} 条`);
          } else {
            notify(rows.length ? `冲突待裁决(保留哪条用 /memory resolve <id>):\n${rows.map((f) => `[${f.id}] ${f.content}`).join("\n")}` : "无冲突事实");
          }
          break;
        }
        case "consolidate": {
          notify("梳理中(单次拨号)…");
          try {
            const facts = factsForLoad(slug).map((f) => ({ id: f.id, content: f.content }));
            if (!facts.length) { notify("无 active facts, 跳过"); break; }
            const ops = await callConsolidate(slug, facts);
            const r = applyConsolidation(ops as never, slug, "glm-5.3-flash");
            notify(`梳理完成: ${r.summary}(应用 ${r.applied} 项, 快照已存 backups/)`);
          } catch (e) {
            notify(`梳理失败: ${e instanceof Error ? e.message : String(e)}`);
          }
          break;
        }
        case "log": {
          // 注入流水(2026-11-30): 本会话最近 N 条(默认 10); "/memory log 30 all" 看全部会话
          const n = Number(rest[0]) || 10;
          const rows = listReminders(/all/.test(arg) ? null : sessionKey, Math.min(n, 200));
          notify(rows.length
            ? rows.map((r) => `#${r.id} ${r.ts.slice(5, 16)} ${r.level} ${r.source}/${r.kind} ${r.lesson_id ?? ""} ${r.trigger_txt ?? ""}${r.text ? ` «${r.text.slice(0, 50)}»` : ""}${r.feedback ? ` [${r.feedback}]` : ""}`).join("\n")
            : "(无注入记录)");
          break;
        }
        case "noise":
        case "useful": {
          // 误报率的人工口径: 标注本会话最近 N 条注入(默认 1), /memory stats 汇总噪音率
          const n = Number(rest[0]) || 1;
          if (sessionKey === null) { notify("ephemeral 会话无会话标识, 不能标注(本会话的注入 session 为空)"); break; }
          const c = feedbackRecent(sessionKey, cmd, n);
          notify(c ? `已标注本会话最近 ${c} 条为 ${cmd}` : "本会话无可标注的注入记录");
          break;
        }
        case "dormancy": {
          // M11: 当前休眠的教训(只裁装载索引; 行为命中/硬闸/advisor 照常, 记 failure 即苏醒)
          const rows = listActiveLessons(slug).filter(isLessonDormant);
          if (!rows.length) { notify("无休眠教训(判据: hit≥20 且零失败且 30 天无犯错; critical 永不休眠)"); break; }
          notify(`休眠教训 ${rows.length} 条(已退出装载索引, 行为命中照常注入):\n${rows.map((l) => `- ${l.severity} ${l.id} ${l.title} [hit=${l.counters.hit} fail=${l.counters.failure} last_fail=${(l.last_failure_at ?? l.created_at).slice(0, 10)}]`).join("\n")}`);
          break;
        }
        case "stats":
        default: {
          if (cmd && cmd !== "stats") { notify("用法: /memory facts|diary [add|edit|merge|list]|project [list|add|rm]|worklog|lessons|lesson|search|approve|reject|resident|resolve|consolidate|dormancy|log [N] [all]|noise [N]|useful [N]|stats"); break; }
          notify(JSON.stringify(stats(), null, 2));
          break;
        }
      }
    },
  });
}
