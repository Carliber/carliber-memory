/**
 * settle.mjs — task-ledger 会话结账脚本(独立 node 进程,被扩展 spawn)
 * 用法: node settle.mjs <session_key> <session.jsonl绝对路径>
 *
 * 1. 读会话 jsonl 尾部消息(user/assistant 文本)
 * 2. 拨 glm-5.3-flash(凭据取自 ~/.pi/agent/{models-store,auth}.json, openai-completions)
 * 3. 一句话 summary + ended_at 写回 ledger.db
 * 失败兜底: ended_at=now, summary="(结账失败)" — 不抛出, 静默退出
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MODEL_REF = { provider: "zai-coding-cn", id: "glm-5.3-flash" };
const DB_PATH = join(homedir(), ".local", "state", "carliber-memory", "tasks.db");

const [sessionKey, jsonlPath] = process.argv.slice(2);
if (!sessionKey || !jsonlPath) process.exit(0);

function readJson(p) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

/** 尾部 N 条 user/assistant 文本, 拼成结账材料 */
function extractTail(path, maxLines = 60, maxChars = 6000) {
  let lines;
  try { lines = readFileSync(path, "utf8").trimEnd().split("\n"); } catch { return null; }
  const out = [];
  let used = 0;
  for (const line of lines.slice(-maxLines).reverse()) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const m = e.message;
    if (e.type !== "message" || !m) continue;
    let txt = "";
    if (m.role === "user" && typeof m.content === "string") txt = m.content;
    else if (Array.isArray(m.content)) {
      txt = m.content.filter((p) => p.type === "text").map((p) => p.text).join(" ");
    }
    if (!txt) continue;
    const seg = `[${m.role}] ${txt.replace(/\s+/g, " ").slice(0, 300)}`;
    used += seg.length;
    out.push(seg);
    if (used > maxChars) break;
  }
  return out.reverse().join("\n");
}

async function summarizeSession(material) {
  const store = readJson(join(homedir(), ".pi", "agent", "models-store.json"));
  const def = store?.[MODEL_REF.provider]?.models?.find((m) => m.id === MODEL_REF.id);
  if (!def?.baseUrl) throw new Error("models-store.json 中找不到模型定义");
  const key = readJson(join(homedir(), ".pi", "agent", "auth.json"))?.[MODEL_REF.provider]?.key;
  if (!key) throw new Error("auth.json 缺少 key");

  const resp = await fetch(`${def.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL_REF.id,
      messages: [
        { role: "system", content: "你会话结账器。用一句话(≤60字)概括会话干了什么,直接输出,无前缀。" },
        { role: "user", content: `以下是刚结束的 pi 会话对话片段:\n${material}` },
      ],
      max_tokens: 160,
      temperature: 0.1,
      thinking: { type: "disabled" }, // glm 思考模型不关思考 content 会空(M3 实证)
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const json = await resp.json();
  const text = json?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("响应为空");
  return text.replace(/^["“]|["”]$/g, "").slice(0, 120);
}

let summary = "(结账失败)";
const material = extractTail(jsonlPath);
if (material) {
  try { summary = await summarizeSession(material); } catch { /* 保留兜底值 */ }
}

const db = new DatabaseSync(DB_PATH);
db.prepare("UPDATE sessions SET summary = ?, ended_at = ? WHERE session_key = ?")
  .run(summary, new Date().toISOString(), sessionKey);
