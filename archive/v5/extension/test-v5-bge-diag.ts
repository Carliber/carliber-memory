/**
 * test-v5-bge-diag.ts — 本地 bge 判别器可用性诊断(不进 run-tests)
 * 用法: CARLIBER_STATE_DIR=$(mktemp -d) CARLIBER_Q4_URL=http://127.0.0.1:9/v1 node extension/test-v5-bge-diag.ts
 * 验证 67 不可达时本地 bge 能否接管语义层判别(模型目录 ~/.local/share/carliber-memory/models/bge-reranker-base)
 */
import { insertLessonDraft, listSemanticLessons } from "./store.ts";
import { judgeSemantic } from "./advisor.ts";
import { getLessonsDb } from "./store.ts";

const S = "bgediag";
insertLessonDraft("一次只问一个问题", "不要一次列多个问题让用户选", "medium", S, null, "user");
insertLessonDraft("不要猜测用户意思", "有歧义先问", "medium", S, null, "user");
const t0 = Date.now();
try {
  const r = await judgeSemantic({ projectSlug: S, turnActions: ["bash: ls", "edit /a/x.ts"], detectorHits: [], sessionTaskLines: [], queuedCount: 0 });
  const calls = getLessonsDb().prepare("SELECT kind, ok, ms FROM call_log ORDER BY id DESC LIMIT 1").get();
  console.log(`判别池 ${listSemanticLessons(S).length} 条 | 结果 notes=${r.notes.length} | call_log=${JSON.stringify(calls)} | ${Date.now() - t0}ms`);
} catch (e) {
  console.log("本地 bge 不可用(67 也不可达):", String(e && e.message || e).slice(0, 120), `| ${Date.now() - t0}ms`);
}
