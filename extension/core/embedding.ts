/**
 * embedding.ts — 本地语义向量 (bge-small-zh-v1.5 Q8, 512 维, mean-pool + L2 归一)
 * 零网络: local_files_only; 模型缺失 -> 语义通道禁用(关键词照常), 不报错不联网。
 * 模型获取: 一次性 `npm run download-models`(走 hf-mirror), 落 ~/.local/share/carliber-memory/models/。
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const EMBED_DIM = 512;
const MODEL_DIR = process.env.CARLIBER_EMBED_DIR
  ? join(process.env.CARLIBER_EMBED_DIR, "Xenova", "bge-small-zh-v1.5")
  : join(homedir(), ".local", "share", "carliber-memory", "models", "Xenova", "bge-small-zh-v1.5");

interface TokOut {
  input_ids: { dims: number[]; data: BigInt64Array };
  attention_mask: { dims: number[]; data: BigInt64Array | Int32Array };
}
interface Loaded {
  tokenizer: (texts: string[], o: Record<string, unknown>) => TokOut;
  model: (inputs: unknown) => Promise<{ last_hidden_state: { dims: number[]; data: Float32Array } }>;
}
let cached: Loaded | null | undefined;

async function getLoader(): Promise<Loaded | null> {
  if (process.env.CARLIBER_NO_EMBED === "1") { cached = null; return cached; } // 测试/离线宿主: 显式禁用语义通道
  if (cached !== undefined) return cached;
  try {
    const mod = await import(/** @vite-ignore */ "@huggingface/transformers");
    const tokenizer = await mod.AutoTokenizer.from_pretrained(MODEL_DIR, { local_files_only: true });
    const model = await mod.AutoModel.from_pretrained(MODEL_DIR, { dtype: "q8", local_files_only: true });
    cached = { tokenizer, model } as unknown as Loaded;
  } catch { cached = null; }
  return cached;
}

export async function embeddingAvailable(): Promise<boolean> {
  return (await getLoader()) !== null;
}

/** 批量文本 -> 归一化向量; 语义通道禁用时返回 null(调用方退回关键词) */
export async function embedTexts(texts: string[]): Promise<Float32Array[] | null> {
  if (!texts.length) return [];
  const e = await getLoader();
  if (!e) return null;
  const inputs = e.tokenizer(texts, { padding: true, truncation: true });
  const out = await e.model(inputs);
  const [n, seq, d] = out.last_hidden_state.dims;
  const h = out.last_hidden_state.data;
  const mask = inputs.attention_mask.data;
  const vecs: Float32Array[] = [];
  for (let i = 0; i < n; i++) {
    const acc = new Float64Array(d);
    let cnt = 0;
    for (let t = 0; t < seq; t++) {
      if (Number(mask[i * seq + t]) === 0) continue; // BigInt64Array 元素用 Number() 比较
      cnt++;
      for (let j = 0; j < d; j++) acc[j] += h[(i * seq + t) * d + j];
    }
    let norm = 0;
    for (let j = 0; j < d; j++) { acc[j] /= cnt; norm += acc[j] * acc[j]; }
    norm = Math.sqrt(norm) || 1;
    const v = new Float32Array(d);
    for (let j = 0; j < d; j++) v[j] = acc[j] / norm;
    vecs.push(v);
  }
  return vecs;
}
