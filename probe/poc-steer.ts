/**
 * poc-steer — carliber-memory M1 探针 (DESIGN.md §8.5)
 * 验证三件事 (headless 会话, !ctx.hasUI 才激活):
 *   A: 空闲时 steer + triggerTurn:true → 是否真触发新回合(而非仅存消息)
 *   B: 流式中 steer 无 triggerTurn → 排队到何时送达
 *   C: 压缩进行中注入 → 压缩完成后是否仍送达(让步验证)
 * 事件全量落 /tmp/poc-steer.log; 验证完移除, 脚手架进化为 advisor.ts 注入层
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

const LOG = "/tmp/poc-steer.log";
const log = (msg: string) => appendFileSync(LOG, `${Date.now()} ${msg}\n`);

export default function (pi: ExtensionAPI) {
  let active = false;
  let pendingC = false;
  const done = { A: false, B: false, C: false, compact: false };

  pi.on("session_start", (_e, ctx) => {
    active = !ctx.hasUI;
    log(`session_start hasUI=${ctx.hasUI} active=${active}`);
  });

  const ev = (name: string) => pi.on(name as never, () => log(name) as void);
  ev("agent_start"); ev("agent_end"); ev("turn_start"); ev("turn_end");
  ev("agent_before_settle");

  pi.on("input", (e) => {
    const e2 = e as Record<string, unknown>;
    log(`input source=${e2.source} keys=${Object.keys(e2).join(",")}`);
  });

  // B: 流式中(首次工具执行)注入 steer 无 triggerTurn → 观察排队送达时机
  pi.on("tool_execution_start", () => {
    log("tool_execution_start");
    if (!active || done.B) return;
    done.B = true;
    log(">> INJECT B: steer, no triggerTurn, while streaming");
    pi.sendUserMessage("[probe-B 流式排队] 请只回复三个字: 收到B。不要调用任何工具。", { deliverAs: "steer" });
  });

  // A: 首次空闲注入 steer+triggerTurn → 观察是否立即新回合; 第二次空闲触发压缩(为 C 铺场)
  pi.on("agent_settled", async (_e, ctx) => {
    if (!active) return;
    if (!done.A) {
      done.A = true;
      log(">> INJECT A: steer + triggerTurn:true, at idle (agent_settled)");
      pi.sendUserMessage("[probe-A 空闲触发] 请只回复三个字: 收到A。不要调用任何工具。", { deliverAs: "steer", triggerTurn: true });
      return;
    }
    if (!done.compact) {
      done.compact = true;
      log(">> TRIGGER ctx.compact() (2nd idle)");
      try { await ctx.compact(); log("ctx.compact() resolved"); }
      catch (err) { log(`ctx.compact() error: ${err}`); }
    }
  });

  // C: 压缩进行中注入 → 预期报错(一跑实证); 捕获后等 session_compact 再重发
  pi.on("session_before_compact", () => {
    log("session_before_compact");
    if (!active || done.C) return;
    done.C = true;
    log(">> INJECT C attempt1: during compaction (expect rejection)");
    try {
      pi.sendUserMessage("[probe-C 压缩中注入] 请只回复三个字: 收到C。不要调用任何工具。", { deliverAs: "steer", triggerTurn: true });
      log("INJECT C attempt1: accepted (unexpected)");
    } catch (err) {
      log(`INJECT C attempt1 REJECTED: ${err instanceof Error ? err.message : err}`);
      pendingC = true;
    }
  });

  pi.on("session_compact", () => {
    log("session_compact");
    if (!active || !pendingC) return;
    pendingC = false;
    log(">> INJECT C attempt2: after compaction completed (retry path)");
    try {
      pi.sendUserMessage("[probe-C 重试] 请只回复三个字: 收到C。不要调用任何工具。", { deliverAs: "steer", triggerTurn: true });
      log("INJECT C attempt2: accepted");
    } catch (err) {
      log(`INJECT C attempt2 REJECTED: ${err instanceof Error ? err.message : err}`);
    }
  });
  pi.on("session_compact_failed", (e) => log(`session_compact_failed ${JSON.stringify(e)}`));
  pi.on("session_shutdown", (e) => log(`session_shutdown reason=${(e as Record<string, unknown>)?.reason}`));
}
