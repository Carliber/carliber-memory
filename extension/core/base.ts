/**
 * base.ts — 存储基座: 单库 schema / 连接 / 沙箱守卫 / 运行态指纹 / 时间 (v6 §3 §12.1)
 */
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { EMBED_DIM } from "./embedding.ts";

export const VERSION = "7.1.0";
export const REAL_STATE_DIR = join(homedir(), ".local", "state", "carliber-memory");
export const STATE_DIR = process.env.CARLIBER_STATE_DIR ?? REAL_STATE_DIR;
export const DB_PATH = join(STATE_DIR, "memory.db");

const TESTISH = /test|e2e|probe|smoke|migrate|backfill|seed|dedup|cleanup/i;
export function isTestEntry(entry = process.argv[1] ?? ""): boolean {
  return process.env.CARLIBER_TEST === "1" || TESTISH.test(basename(entry));
}
export function assertSandbox(entry = process.argv[1] ?? ""): void {
  if (!isTestEntry(entry)) return;
  if (process.env.CARLIBER_ALLOW_REAL === "1") return;
  const dir = process.env.CARLIBER_STATE_DIR;
  if (dir && resolve(dir) !== resolve(REAL_STATE_DIR)) return;
  throw new Error(
    `[carliber-memory] 测试/迁移脚本禁止打真库 ${REAL_STATE_DIR}; `
    + `请设 CARLIBER_STATE_DIR=<沙箱目录>; 确需改真库的一次性脚本显式 CARLIBER_ALLOW_REAL=1`,
  );
}

let conn: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (conn) return conn;
  assertSandbox();
  mkdirSync(STATE_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH, { allowExtension: true });
  sqliteVec.load(db); // 加载失败(平台包缺失)= 环境故障, 响亮报错不降级
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA synchronous=NORMAL");
  db.exec("PRAGMA busy_timeout=5000");
  migrate(db);
  conn = db;
  return conn;
}

function migrate(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL,
    title TEXT NOT NULL, body TEXT, data TEXT NOT NULL DEFAULT '{}',
    counters TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT,
    version INTEGER NOT NULL DEFAULT 1)`);
  db.exec("CREATE INDEX IF NOT EXISTS ix_records_kind_scope ON records(kind, scope, status)");
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, ts TEXT NOT NULL, type TEXT NOT NULL, record_id TEXT, scope TEXT,
    session_key TEXT, actor TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}')`);
  db.exec("CREATE INDEX IF NOT EXISTS ix_events_record ON events(record_id, id)");
  db.exec("CREATE INDEX IF NOT EXISTS ix_events_type_ts ON events(type, ts)");
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, project_id INTEGER, started_at TEXT NOT NULL,
    ended_at TEXT, summary TEXT, handoff TEXT, artifacts TEXT NOT NULL DEFAULT '[]',
    dirty INTEGER NOT NULL DEFAULT 1, updated_at TEXT, material TEXT NOT NULL DEFAULT '{}',
    model_mix TEXT, last_model TEXT)`);
  // v7 幂等增列(旧库 ALTER)
  const scols = db.prepare("PRAGMA table_info(sessions)").all() as unknown as Array<{ name: string }>;
  if (!scols.some((c) => c.name === "model_mix")) db.exec("ALTER TABLE sessions ADD COLUMN model_mix TEXT");
  if (!scols.some((c) => c.name === "last_model")) db.exec("ALTER TABLE sessions ADD COLUMN last_model TEXT");
  // v7.2 会话身份隔离: pid 只做死活探测(防复用, 身份一律用 session_key=pi 会话 jsonl 文件名)
  if (!scols.some((c) => c.name === "pid")) db.exec("ALTER TABLE sessions ADD COLUMN pid INTEGER");
  // v7 messages 单表 + FTS5 trigram(中文 ≥3 字走 FTS, 2 字回退 LIKE)
  db.exec(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, seq INTEGER NOT NULL,
    ts TEXT NOT NULL, local_date TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',
    model TEXT, provider TEXT, in_tokens INTEGER, out_tokens INTEGER, stop_reason TEXT,
    UNIQUE(session_key, seq))`);
  db.exec("CREATE INDEX IF NOT EXISTS ix_messages_ts ON messages(ts)");
  db.exec("CREATE INDEX IF NOT EXISTS ix_messages_role_date ON messages(role, local_date)");
  db.exec("CREATE INDEX IF NOT EXISTS ix_messages_model ON messages(model)");
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='id', tokenize='trigram')");
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END`);
  db.exec("CREATE TABLE IF NOT EXISTS gate_log (id INTEGER PRIMARY KEY, ts TEXT, scope TEXT, title TEXT, reason TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS action_log (id INTEGER PRIMARY KEY, ts TEXT, scope TEXT, kind TEXT, text TEXT, shown INTEGER NOT NULL DEFAULT 0)");
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, val TEXT)");
  db.exec("INSERT OR IGNORE INTO meta(key, val) VALUES ('schema_version', '7')");
  db.exec("UPDATE meta SET val = '7' WHERE key = 'schema_version'");
  // v7.3 语义向量: embeddings 溯源表 + vec0 虚拟表(rowid 对齐; vec0 rowid 不能用 ? 绑定, 插入一律字面量)
  db.exec(`CREATE TABLE IF NOT EXISTS embeddings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, ref TEXT NOT NULL,
    scope TEXT, text TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ix_embeddings_ref ON embeddings(kind, ref)");
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS embeddings_vec USING vec0(embedding float[${EMBED_DIM}])`);
}

export function now(): string { return new Date().toISOString(); }

export function localDate(ts: string = now()): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
  } catch { return ts.slice(0, 10); }
}

export function localTime(ts: string): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ts)).slice(5);
  } catch { return ts.slice(5, 16); }
}

let cachedTag: string | null = null;
/** 源码内容指纹: extension/ 下 .ts/.mjs 内容 sha1 前 7 位 (未提交改动也变, 不依赖 git) */
function sourceHash(root: string): string {
  try {
    const h = createHash("sha1");
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name))
        : /\.(ts|mjs)$/.test(e.name) ? [join(d, e.name)] : []);
    for (const f of walk(join(root, "extension")).sort()) {
      h.update(f.slice(root.length));
      h.update(readFileSync(f));
    }
    return h.digest("hex").slice(0, 7);
  } catch { return "nohash"; }
}
/** 运行态指纹: carliber-memory v6.0.0 · 代码 <源码内容hash7> · 加载于 MM-DD HH:mm */
export function buildTag(): string {
  if (cachedTag) return cachedTag;
  const root = join(import.meta.dirname, "..", "..");
  cachedTag = `carliber-memory v${VERSION} · 代码 ${sourceHash(root)} · 加载于 ${localTime(now())}`;
  return cachedTag;
}

/** 文本脱敏(P10/§5.1): 凭据键值 / 纯 ASCII 短串 命中即整条不可用于记忆素材 */
const SENSITIVE = /(password|passwd|密码|口令|token|secret|api[_-]?key|access[_-]?key|凭据|私钥)\s*[:=：]/i;
const OPAQUE = /^[A-Za-z0-9!@#$%^&*_.\-]{6,24}$/;
export function isSensitiveText(s: string): boolean {
  const t = s.trim();
  return SENSITIVE.test(t) || OPAQUE.test(t);
}
/** 自家注入段标头前缀(单点定义): observe(分析排除)与 handoff(SKIP_PREFIX 素材排除)共用;
 * compile.ts 新增注入段类型时必须同步此表, 否则自家注入会被当用户消息记进素材(自指回路) */
export const INJECT_PREFIXES = [
  "审查打断", "苗头警示", "教训提示", "教训硬闸", "记忆召回", "风险信号",
  "预压缩", "最近会话衔接", "项目任务衔接", "carliber-memory", "carliber-context",
  "记忆预取", "纠正信号",
] as const;
export const INJECT_PREFIX_RE = new RegExp(`^\\[(${INJECT_PREFIXES.join("|")})`);

export function sanitizeText(s: string, n = 200): string {
  return s.replace(/\s+/g, " ").trim().slice(0, n);
}
