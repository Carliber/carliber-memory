/**
 * commands.ts — /memory 与 /lesson 命令族(从 index.ts 拆出)
 * 依赖注入: getSlug() 取当前项目 slug(ephemeral 会话为空串)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  listActiveLessons, listLessonsByStatus, getLesson, setLessonStatus, bumpLessonCounter, isLessonDormant,
  factsForLoad, searchFacts, searchLessons, resolveConflict, listConflicts, applyConsolidation,
  diarySince, stats, getFactsDb, now, writeFailureLog, insertLessonDraft, writeDiary, listReminders, feedbackRecent,
} from "./db.ts";
import { callConsolidate } from "./advisor.ts";
import { sessionKey } from "./task.ts";

interface Ctx { hasUI: boolean; ui: { notify: (msg: string, level?: string) => void } }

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
    description: "carliber-memory: /memory facts|diary|lessons|lesson|search|approve|reject|resolve|consolidate|dormancy|log|noise|useful|stats",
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
          const add = arg.match(/^add\s+(.+)$/);
          if (add) {
            writeDiary(null, slug, add[1].slice(0, 80), null, "manual");
            notify(`已记流水: ${add[1].slice(0, 60)}`);
            break;
          }
          const m = arg.match(/--since\s+(\d+)/);
          const rows = diarySince(slug, m ? Number(m[1]) : 3);
          notify(rows.length ? rows.map((d) => `${d.ts.slice(5, 16)} ${d.title}${d.outcome ? ` — ${d.outcome}` : ""} {${d.status}}`).join("\n") : "(近 3 天无流水)");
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
            const id = insertLessonDraft(add[1].slice(0, 80), add[2].trim(), "medium", slug, null);
            setLessonStatus(id, "active"); // 人工通道直接生效
            notify(`教训已生效: ${id} ${add[1]}`);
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
          if (cmd && cmd !== "stats") { notify("用法: /memory facts|diary|lessons|lesson|search|approve|reject|resolve|consolidate|dormancy|log [N] [all]|noise [N]|useful [N]|stats"); break; }
          notify(JSON.stringify(stats(), null, 2));
          break;
        }
      }
    },
  });
}
