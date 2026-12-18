/**
 * judge.ts — 本地判别(离线 bge-reranker, 零远程模型; 起草已改由当前 agent 调 memorize-lesson, 无模板兜底)
 * 模型缺失 -> 语义通道禁用(不报错); 永远不含远程 HTTP 调用。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { listSemanticLessons } from "./lessons.ts";

export const LOCAL_THRESHOLD = -1.0; // > 阈值: 命中注入
export const LOCAL_WEAK = -2.5;      // (> 弱阈值, <= 阈值]: 只记 recall 不注入

interface Judge { tokenizer: (a: string, b: unknown) => unknown; model: (inputs: unknown) => Promise<{ logits: { data: Float32Array } }> }
let cachedJudge: Judge | null | undefined;

async function getJudge(): Promise<Judge | null> {
  if (cachedJudge !== undefined) return cachedJudge;
  try {
    const dir = join(homedir(), ".local", "share", "carliber-memory", "models", "bge-reranker-base");
    const mod = await import(/** @vite-ignore */ "@huggingface/transformers");
    const tokenizer = await mod.AutoTokenizer.from_pretrained(dir, { local_files_only: true });
    const model = await mod.AutoModel.from_pretrained(dir, { dtype: "q8", local_files_only: true });
    cachedJudge = { tokenizer: tokenizer as Judge["tokenizer"], model: model as Judge["model"] };
  } catch {
    cachedJudge = null;
  }
  return cachedJudge;
}

export async function judgeAvailable(): Promise<boolean> {
  return (await getJudge()) !== null;
}

export interface SemanticJudgement { hits: Array<{ id: string; score: number }>; weak: string[] }

/** 本地语义判别: 只对 semantic 类教训 × 本轮 Action 逐对打分取 max */
export async function judgeSemantic(actions: string[], scope: string): Promise<SemanticJudgement> {
  const lessons = listSemanticLessons(scope);
  if (!lessons.length || !actions.length) return { hits: [], weak: [] };
  const j = await getJudge();
  if (!j) return { hits: [], weak: [] };
  const queries = actions
    .map((a) => a.replace(/^(bash: |bash! |read |edit |write |task |retain )/, ""))
    .filter((q) => q.length >= 3);
  if (!queries.length) return { hits: [], weak: [] };
  const hits: Array<{ id: string; score: number }> = [];
  const weak: string[] = [];
  for (const l of lessons) {
    const doc = `${l.title}: ${l.advice.replace(/\s+/g, " ").slice(0, 120)}`;
    let best = -Infinity;
    for (const q of queries) {
      try {
        const inputs = j.tokenizer(q, { text_pair: doc, padding: true, truncation: true });
        const out = await j.model(inputs);
        const v = Number(out.logits.data[0]);
        if (v > best) best = v;
      } catch { /* 单对失败跳过 */ }
    }
    if (best > LOCAL_THRESHOLD) hits.push({ id: l.id, score: best });
    else if (best > LOCAL_WEAK) weak.push(l.id);
  }
  return { hits, weak };
}

