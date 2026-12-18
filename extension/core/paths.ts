/** paths.ts — pi 会话 jsonl 路径定位(env 运行时读取, 测试沙箱用) */
import { homedir } from "node:os";
import { join } from "node:path";

export function piSessionsDir(): string {
  return process.env.CARLIBER_PI_SESSIONS_DIR ?? join(homedir(), ".pi", "agent", "sessions");
}

export function sessionJsonlPath(cwd: string, sessionKey: string): string {
  const safe = "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  return join(piSessionsDir(), safe, `${sessionKey}.jsonl`);
}
