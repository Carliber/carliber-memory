/**
 * probe-advisor.mjs — 旧会话犯错场景全量提取 + callAdvisor 实战审查
 * 用法: node probe-advisor.mjs [--dry] [--angry]  (--dry 只列场景不拨号; --angry 按用户骂人词定位严重犯错场景)
 * 场景判定: --angry=用户消息含骂人词(取骂人前的回合) ; 默认=detector 命中 或 bash 非零退出
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { listActiveLessons } from "/Users/tongxl/.pi/agent/extensions/carliber-memory/db.ts";
import { callAdvisor } from "/Users/tongxl/.pi/agent/extensions/carliber-memory/advisor.ts";

const ROOT = join(homedir(), ".pi", "agent", "sessions");
const DRY = process.argv.includes("--dry");
const ANGRY = process.argv.includes("--angry");
const ANGRY_RE = /你妈|他妈|妈的|狗屁|狗屎|放屁|废物|白痴|蠢死|滚蛋|操你|傻逼|sb吧|不对/;
const FEATURE_RE = /sed -i|perl -pi|rm -rf|sqlplus |python3 -c|mvn clean|git push/;
const MAX_SCENARIOS = 40;
const FROM = Number(process.argv.find((a) => a.startsWith("--from="))?.slice(7) ?? 0);

function* walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const s = statSync(p);
    if (s.isDirectory()) yield* walk(p);
    else if (e.endsWith(".jsonl") && s.size < 20_000_000) yield p;
  }
}

function collectStrings(v, out = []) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
  return out;
}

/** 单文件 → 回合数组 {slug, turnNo, actions} */
function parseSession(file) {
  let lines;
  try { lines = readFileSync(file, "utf8").trimEnd().split("\n"); } catch { return []; }
  const slug = file.split("/").slice(-2)[0].replace(/^--/, "").replace(/-/g, "/");
  const turns = [];
  let cur = null;
  let turnNo = 0;
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "message") continue;
    const m = e.message;
    if (!m) continue;
    if (m.role === "user") {
      const txt = typeof m.content === "string" ? m.content
        : Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => p.text).join(" ") : "";
      if (txt.trim()) {
        if (cur) turns.push(cur);
        cur = { slug, turnNo: ++turnNo, actions: [], failed: false, userText: txt };
        continue;
      }
    }
    if (!cur) cur = { slug, turnNo: ++turnNo, actions: [], failed: false, userText: "" };
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "toolCall" && p.name === "bash") {
          cur.actions.push(`bash: ${String(p.arguments?.command ?? "").split("\n")[0].slice(0, 120)}`);
        } else if (p.type === "toolCall" && (p.name === "edit" || p.name === "write")) {
          cur.actions.push(`${p.name} ${String(p.arguments?.path ?? "").slice(-80)}`);
        } else if (p.type === "toolCall" && p.name === "read") {
          cur.actions.push(`read ${String(p.arguments?.path ?? "").slice(-80)}`);
        } else if (m.role === "toolResult" && p.type === "text" && /Command exited with code ([1-9]\d*)/.test(p.text)) {
          cur.actions.push(`bash! exit=${p.text.match(/Command exited with code ([1-9]\d*)/)[1]}`);
          cur.failed = true;
        }
      }
    }
  }
  if (cur) turns.push(cur);
  // angry 模式: 骂人回合本身无工具(骂的是上一轮), 场景=骂人回合的前一回合工具序列
  if (ANGRY) {
    const out = [];
    for (let i = 1; i < turns.length; i++) {
      if (ANGRY_RE.test(turns[i].userText) && turns[i - 1].actions.length) {
        out.push({ ...turns[i - 1], angryText: turns[i].userText.slice(0, 120) });
      }
    }
    return out;
  }
  return turns;
}

// ---- 主流程 ----
const detectors = {}; // slug → lessons with argsRegex detector
for (const slug of new Set()) void slug;
const detectorCache = new Map();
function detectorsFor(slug) {
  if (!detectorCache.has(slug)) {
    detectorCache.set(slug, listActiveLessons(slug).filter((l) => l.detector?.type === "argsRegex"));
  }
  return detectorCache.get(slug);
}

function matchDetectors(turn) {
  const hits = new Set();
  for (const l of detectorsFor(turn.slug)) {
    let re; try { re = new RegExp(l.detector.pattern, "i"); } catch { continue; }
    for (const a of turn.actions) {
      if (re.test(a)) { hits.add(l.id); break; }
    }
  }
  return [...hits];
}

const scenarios = [];
let files = 0;
for (const f of walk(ROOT)) {
  files++;
  for (const t of parseSession(f)) {
    if (ANGRY) {
      if (t.actions.some((s) => /^(bash|edit|write)/.test(s))) scenarios.push({ ...t, hits: [], failed: false, feature: false, angry: true });
      continue;
    }
    if (!t.actions.length) continue;
    const hits = matchDetectors(t);
    const feature = t.actions.some((a) => FEATURE_RE.test(a));
    if (hits.length || t.failed || feature) {
      if (t.actions.some((s) => /^(bash|edit|write)/.test(s))) {
        scenarios.push({ ...t, hits, feature });
      }
    }
  }
}

console.log(`扫描 ${files} 个会话文件, ${ANGRY ? "骂人场景" : "犯错场景"} ${scenarios.length} 个${ANGRY ? "" : `(detector 命中 ${scenarios.filter((s) => s.hits.length).length} / 非零退出 ${scenarios.filter((s) => s.failed).length} / 特征词 ${scenarios.filter((s) => s.feature).length})`}`);
for (const s of scenarios.slice(0, MAX_SCENARIOS)) {
  console.log(`\n[${s.slug.split("/").pop()} #${s.turnNo}] hits=${s.hits.join(",") || "-"} failed=${s.failed} feature=${s.feature}${s.angryText ? ` 骂点="${s.angryText.slice(0, 60)}"` : ""}`);
  console.log("  " + s.actions.slice(0, 8).join("\n  "));
}
if (DRY) { console.log("\n(dry 模式, 未拨号)"); process.exit(0); }

// ---- 喂 advisor(串行, 逐场景) ----
const picked = scenarios.slice(FROM, FROM + MAX_SCENARIOS);
console.log(`\n========== 拨号审查 ${picked.length} 个场景(第 ${FROM + 1}-${FROM + picked.length} / 共 ${scenarios.length}) ==========`);
let reported = 0;
for (let i = 0; i < picked.length; i++) {
  const s = picked[i];
  try {
    const r = await callAdvisor({ projectSlug: s.slug, turnActions: s.actions, detectorHits: s.hits, activeTaskLines: [] });
    const n = r.notes.length, d = r.drafts.length, c = r.counters.length;
    if (n || d || c) {
      reported++;
      console.log(`\n#${i + 1} [${s.slug.split("/").pop()} #${s.turnNo}] → notes=${n} drafts=${d} counters=${c}`);
      for (const x of r.notes) console.log(`  note[${x.kind}/${x.severity}] ${x.lessonId ?? ""} ${x.text.slice(0, 90)}`);
      for (const x of r.drafts) console.log(`  draft ${x.title.slice(0, 50)} kw=${(x.keywords ?? []).join(",")}`);
      for (const x of r.counters) console.log(`  counter ${x.id} ${x.field}`);
    } else {
      console.log(`#${i + 1} [${s.slug.split("/").pop()} #${s.turnNo}] → 空(未报)`);
    }
  } catch (err) {
    console.log(`#${i + 1} 拨号失败: ${err.message}`);
  }
}
console.log(`\n汇总: ${picked.length} 场景, advisor 报告 ${reported} 个(${picked.length ? Math.round((reported / picked.length) * 100) : 0}%)`);
