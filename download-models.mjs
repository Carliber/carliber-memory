// 一次性模型下载脚本(安装期, 走 hf-mirror; 运行时代码零网络)
// 落 ~/.local/share/carliber-memory/models/Xenova/bge-small-zh-v1.5 (Q8, ~25MB)
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

const dir = join(homedir(), ".local", "share", "carliber-memory", "models");
mkdirSync(dir, { recursive: true });
const { AutoTokenizer, AutoModel, env } = await import("@huggingface/transformers");
env.remoteHost = "https://hf-mirror.com";
env.cacheDir = dir + "/";
await AutoTokenizer.from_pretrained("Xenova/bge-small-zh-v1.5");
await AutoModel.from_pretrained("Xenova/bge-small-zh-v1.5", { dtype: "q8" });
console.log("模型就位:", join(dir, "Xenova", "bge-small-zh-v1.5"), "(运行时 local_files_only 离线)");
