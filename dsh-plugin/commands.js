/**
 * commands.js — /memory /lesson /tasks /sessions /projects(pi commands.ts 移植)
 * DSH 命令契约: handler 返回 {kind:'success',text} | {kind:'error',text}, 文本只进 UI 不进模型上下文
 */
import * as DB from "../extension/db.ts";
import * as TL from "../extension/task.ts";
import { callConsolidate } from "../extension/advisor.ts";
import { bind, bindSt, getSt, sessions } from "./state.js";

function stOf(invocation) {
  if (invocation.agent?.session) return bind(invocation.agent);
  // 无 agent 时取最近活跃会话
  const last = [...sessions.values()].pop();
  return bindSt(last);
}

export function registerCommands(ctx) {
  // ---- /lesson 兼容命令 ----
  ctx.commands.register({
    name: "lesson",
    description: "教训库(兼容): list | fail <id>(犯错计数+1并记审计) | on|off <id>(启停)",
    input: { hint: "list | fail <id> | on <id> | off <id>" },
    handler: async (inv) => {
      const st = stOf(inv);
      const slug = st?.slug ?? "";
      const [cmd, id] = inv.rawInput.trim().split(/\s+/);
      if (!cmd || cmd === "list") {
        const rows = DB.listActiveLessons(slug);
        return { kind: "success", text: rows.length ? rows.map((l) => `${l.severity.padEnd(8)} ${l.id}  hit=${l.counters.hit} fail=${l.counters.failure}`).join("\n") : "(空)" };
      }
      const l = id ? DB.getLesson(id) : undefined;
      if (!l) return { kind: "error", text: `无此教训: ${id}` };
      if (cmd === "fail") {
        DB.bumpLessonCounter(l.id, "failure");
        DB.writeFailureLog(slug, l.id, null, "/lesson fail 手动记错");
        return { kind: "success", text: `${l.id} fail=${l.counters.failure + 1}(已记 failure_log; 级别仅 severity 决定)` };
      }
      if (cmd === "on" || cmd === "off") {
        DB.setLessonStatus(l.id, cmd === "on" ? "active" : "archived");
        return { kind: "success", text: `${l.id} ${cmd}` };
      }
      return { kind: "error", text: "用法: /lesson [list | fail <id> | on <id> | off <id>]" };
    },
  });

  // ---- /memory 命令族 ----
  ctx.commands.register({
    name: "memory",
    description: "carliber-memory: facts|diary|lessons|lesson|search|approve|reject|resolve|consolidate|dormancy|log|noise|useful|stats",
    input: { hint: "stats | facts | lessons [--pending] | search <kw> | approve <id> | dormancy | log [N] [all] | ..." },
    handler: async (inv) => {
      const st = stOf(inv);
      const slug = st?.slug ?? "";
      const [cmd, ...rest] = inv.rawInput.trim().split(/\s+/);
      const arg = rest.join(" ");
      const ok = (t) => ({ kind: "success", text: t });
      const err = (t) => ({ kind: "error", text: t });
      switch (cmd || "stats") {
        case "facts": {
          const rows = /--expired/.test(arg)
            ? DB.getFactsDb().prepare("SELECT * FROM facts WHERE valid_until IS NOT NULL AND valid_until <= ?").all(DB.now())
            : DB.factsForLoad(slug);
          return ok(rows.length ? rows.map((f) => `[${f.id}] ${f.content}${f.tags ? ` (${f.tags})` : ""}`).join("\n") : "(空)");
        }
        case "diary": {
          const add = arg.match(/^add\s+(.+)$/);
          if (add) {
            DB.writeDiary(null, slug, add[1].slice(0, 80), null, "manual");
            return ok(`已记流水: ${add[1].slice(0, 60)}`);
          }
          const m = arg.match(/--since\s+(\d+)/);
          const rows = DB.diarySince(slug, m ? Number(m[1]) : 3);
          return ok(rows.length ? rows.map((d) => `${d.ts.slice(5, 16)} ${d.title}${d.outcome ? ` — ${d.outcome}` : ""} {${d.status}}`).join("\n") : "(近 3 天无流水)");
        }
        case "lessons": {
          const rows = /--pending/.test(arg) ? DB.listLessonsByStatus("pending") : DB.listActiveLessons(slug);
          const sev = arg.match(/--sev\s+(\w+)/)?.[1];
          const filtered = sev ? rows.filter((l) => l.severity === sev) : rows;
          return ok(filtered.length ? filtered.map((l) => {
            const det = l.detector?.type === "argsRegex" ? ` 触发词:${l.detector.pattern}` : "";
            return `${l.severity.padEnd(8)} ${l.id}  hit=${l.counters.hit} fail=${l.counters.failure}\n    ${l.title}${det}`;
          }).join("\n") : "(无)");
        }
        case "lesson": {
          const add = arg.match(/^add\s+(\S+)\s+([\s\S]+)$/);
          if (add) {
            const r = DB.insertLessonDraft(add[1].slice(0, 80), add[2].trim(), "medium", slug, null, "user");
            if (!r.ok) return ok(`教训写入被拒: ${r.reason}`);
            DB.setLessonStatus(r.id, "active"); // 人工通道直接生效
            return ok(`教训已生效: ${r.id} ${add[1]}`);
          }
          return err("用法: /memory lesson add <标题无空格> <advice>");
        }
        case "search": {
          if (!arg) return err("用法: /memory search <关键词>");
          const f = DB.searchFacts(arg).filter((x) => x.scope === "global" || x.scope === slug);
          const l = DB.searchLessons(arg);
          return ok([
            f.length ? `facts:\n${f.map((x) => `[${x.id}] ${x.content}`).join("\n")}` : "facts: (无)",
            l.length ? `lessons:\n${l.map((x) => `[${x.id}] ${x.title}`).join("\n")}` : "lessons: (无)",
          ].join("\n"));
        }
        case "approve":
        case "reject": {
          const l = rest[0] ? DB.getLesson(rest[0]) : undefined;
          if (!l) return err(`无此教训: ${rest[0]}`);
          if (l.status !== "pending") return err(`${l.id} 状态=${l.status}, 仅 pending 可审批`);
          DB.setLessonStatus(l.id, cmd === "approve" ? "active" : "archived");
          return ok(`${l.id} → ${cmd === "approve" ? "active" : "archived"}`);
        }
        case "resolve": {
          const rows = DB.listConflicts(slug);
          const pick = rest[0];
          if (pick) {
            const r = DB.resolveConflict(pick);
            return "error" in r ? err(r.error) : ok(`已裁决: ${pick} 生效, 共处理 ${r.resolved} 条`);
          }
          return ok(rows.length ? `冲突待裁决(保留哪条用 /memory resolve <id>):\n${rows.map((f) => `[${f.id}] ${f.content}`).join("\n")}` : "无冲突事实");
        }
        case "consolidate": {
          try {
            const facts = DB.factsForLoad(slug).map((f) => ({ id: f.id, content: f.content }));
            if (!facts.length) return ok("无 active facts, 跳过");
            const ops = await callConsolidate(slug, facts);
            const r = DB.applyConsolidation(ops, slug, "glm-5.3-flash");
            return ok(`梳理完成: ${r.summary}(应用 ${r.applied} 项, 快照已存 backups/)`);
          } catch (e) {
            return err(`梳理失败: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        case "log": {
          const n = Number(rest[0]) || 10;
          const rows = DB.listReminders(/all/.test(arg) ? null : (st?.key ?? ""), Math.min(n, 200));
          return ok(rows.length
            ? rows.map((r) => `#${r.id} ${r.ts.slice(5, 16)} ${r.level} ${r.source}/${r.kind} ${r.lesson_id ?? ""} ${r.trigger_txt ?? ""}${r.text ? ` «${r.text.slice(0, 50)}»` : ""}${r.feedback ? ` [${r.feedback}]` : ""}`).join("\n")
            : "(无注入记录)");
        }
        case "noise":
        case "useful": {
          const n = Number(rest[0]) || 1;
          if (!st?.key) return err("无活跃会话, 不能标注");
          const c = DB.feedbackRecent(st.key, cmd, n);
          return ok(c ? `已标注本会话最近 ${c} 条为 ${cmd}` : "本会话无可标注的注入记录");
        }
        case "dormancy": {
          // M11: 当前休眠的教训(只裁装载索引; 行为命中/硬闸/advisor 照常, 记 failure 即苏醒)
          const rows = DB.listActiveLessons(slug).filter((l) => DB.isLessonDormant(l));
          if (!rows.length) return ok("无休眠教训(判据: hit≥20 且零失败且 30 天无犯错; critical 永不休眠)");
          return ok(`休眠教训 ${rows.length} 条(已退出装载索引, 行为命中照常注入):\n${rows.map((l) => `- ${l.severity} ${l.id} ${l.title} [hit=${l.counters.hit} fail=${l.counters.failure} last_fail=${(l.last_failure_at ?? l.created_at).slice(0, 10)}]`).join("\n")}`);
        }
        case "stats":
        default: {
          if (cmd && cmd !== "stats") return err("用法: /memory facts|diary|lessons|lesson|search|approve|reject|resolve|consolidate|dormancy|log [N] [all]|noise [N]|useful [N]|stats");
          return ok(JSON.stringify(DB.stats(), null, 2));
        }
      }
    },
  });

  // ---- /tasks /sessions /projects ----
  ctx.commands.register({
    name: "tasks",
    description: "carliber-memory: 任务台账(/tasks [all])",
    handler: async (inv) => {
      const st = stOf(inv);
      if (!st) return { kind: "error", text: "台账未初始化(无活跃会话)" };
      return { kind: "success", text: TL.fmtTasks((inv.rawInput ?? "").trim() === "all") };
    },
  });
  ctx.commands.register({
    name: "sessions",
    description: "carliber-memory: 会话台账",
    handler: async (inv) => {
      const st = stOf(inv);
      if (!st) return { kind: "error", text: "台账未初始化(无活跃会话)" };
      return { kind: "success", text: TL.fmtSessions() };
    },
  });
  ctx.commands.register({
    name: "projects",
    description: "carliber-memory: 项目台账",
    handler: async () => ({ kind: "success", text: TL.fmtProjects() }),
  });
}
