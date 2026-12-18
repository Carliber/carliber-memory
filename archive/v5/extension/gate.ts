/**
 * gate.ts — 沙箱守卫(设计 v5 P8: 测试永不碰真库)
 *
 * 入口脚本名含 test/e2e/probe/smoke/migrate/backfill/dedup/cleanup, 或 CARLIBER_TEST=1 时,
 * 若 STATE_DIR 仍是真实库目录 → 抛错。放行: CARLIBER_STATE_DIR 指向别处(快照副本), 或一次性真库脚本显式 CARLIBER_ALLOW_REAL=1。
 * 2026-12-17 实测: 真库 sessions 1508 行中 1237 行来自无沙箱的测试, 另有 23 个 tmp* 壳项目。
 */
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";

export const REAL_STATE_DIR = join(homedir(), ".local", "state", "carliber-memory");
const TESTISH = /test|e2e|probe|smoke|migrate|backfill|dedup|cleanup|seed/i;

export function isTestEntry(entry: string = process.argv[1] ?? ""): boolean {
  return process.env.CARLIBER_TEST === "1" || TESTISH.test(basename(entry));
}

/** 三个开库函数(store/db/task 的 get*Db)首次打开时调用 */
export function assertSandbox(entry?: string): void {
  if (!isTestEntry(entry)) return;
  if (process.env.CARLIBER_ALLOW_REAL === "1") return;
  const dir = process.env.CARLIBER_STATE_DIR;
  if (dir && resolve(dir) !== resolve(REAL_STATE_DIR)) return;
  throw new Error(
    `[carliber-memory] 测试/迁移脚本禁止打真库 ${REAL_STATE_DIR}; `
    + `请设 CARLIBER_STATE_DIR=<快照副本目录>(sqlite3 "<库>" ".backup <副本>"); 确需改真库的一次性脚本显式 CARLIBER_ALLOW_REAL=1`,
  );
}
