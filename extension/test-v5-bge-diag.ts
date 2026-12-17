// bge 逐行为诊断: 每条 action 单独打分, 看 sed-i / svn delete 教训能到多少
import { homedir } from "node:os";
import { join } from "node:path";
import { listActiveLessons } from "/Users/tongxl/personal-project/carliber-memory/extension/store.ts";
const { AutoTokenizer, AutoModel } = await import("@huggingface/transformers");
const dir = join(homedir(), ".local", "share", "carliber-memory", "models", "bge-reranker-base");
const tok = await AutoTokenizer.from_pretrained(dir, { local_files_only: true });
const mod = await AutoModel.from_pretrained(dir, { dtype: "q8", local_files_only: true });
const actions = ["rm -rf /Users/tongxl/work/project/hmisService/src", "sed -i s/aaa/bbb/ /tmp/config.yml", "svn delete src/main/java/cn/com/jtv/test"];
const lessons = listActiveLessons("hmisService").filter((l) => /sed|svn|rm|删除|脚本/i.test(l.title));
for (const a of actions) {
  console.log(`\n== action: ${a}`);
  const rows = [];
  for (const l of lessons) {
    const doc = `${l.title}: ${(l.advice ?? "").replace(/\s+/g, " ").slice(0, 120)}`;
    const inputs = tok(a, { text_pair: doc, padding: true, truncation: true });
    const out = await mod(inputs);
    rows.push([out.logits.data[0], l.title.slice(0, 44)]);
  }
  rows.sort((x, y) => y[0] - x[0]);
  for (const [v, t] of rows.slice(0, 4)) console.log(`  ${v.toFixed(2).padStart(6)}  ${t}${v > -1 ? "  ← 命中" : v > -2.5 ? "  ← 弱" : ""}`);
}
