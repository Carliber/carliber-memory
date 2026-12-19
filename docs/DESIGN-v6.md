# carliber-memory v6 — 认知记忆系统设计

> 状态: 设计稿(2026-12-17)。**完全抛开既有实现与数据格式, 从需求与公理重起**; 不继承旧 schema/旧事件名/旧代码, 可推翻任何既有做法。
> 目标: 让长期协作的编码 agent 在**接得上 / 找得到 / 不再犯**三件事上做到"用户零操作、结果必达"。
> 硬约束: **零远程模型** — 记忆系统自身不发任何外部 HTTP 请求; 判别用本地离线模型, 起草用当前会话 agent 自身或确定性模板。

---

## 0. 为什么重设计: 把"好用"变成可测量

旧系统的问题不是功能少, 是每件事都在"差点意思": 用户要审批、要钉常驻、要自己翻会话、要看 id、要管上限; 改了代码不知道跑的是哪版; 远程判别模型一挂就瘫; 三个宿主三套逻辑。
本设计要求每一项体验都可以用一条断言验证, 不达标就是没做完:

| # | 体验 | 硬指标 | 验证 |
|---|---|---|---|
| 0-1 | 接得上 | 新会话首轮前自动带出同 cwd 最近 3 个真实会话的 `目标/停在/未决/产物` | 断言 A5 |
| 0-2 | 找得到 | 任意「上次/之前/说过/在哪/谁让你」一次 `recall` 命中, 给绝对路径或结论, 不扫目录 | 断言 A6 + 真机 |
| 0-3 | 不再犯 | 用户纠正后 ≤1 轮教训 active 并自动注入; 库内待审恒为 0 | 断言 A7 |
| 0-4 | 用户零操作 | 0 个必须用的管理命令; 0 次审批; 0 次手动产物登记 | 断言 A1 |
| 0-5 | 零网络 | 记忆系统外部 HTTP 次数 = 0; 断网/禁网下全功能 | 断言 A2 |
| 0-6 | 上下文预算 | 装载段严格 ≤ 4000 字符(含头尾); 热路径 < 50ms; 本地判别 < 200ms | 断言 A3/A11 |
| 0-7 | 可撤销 | 任何系统自动变更, 用户一句话可撤回最近一次 | 断言 A12 |
| 0-8 | 隔离 | 跑完全部测试/探针, 真库三表行数不变 | 断言 A8 |
| 0-9 | 运行态可见 | `/reload` 后指纹变化; 指纹首行 = git 短哈希 + dirty + 加载时间 | 真机清单 A16 |
| 0-10 | 零泄漏 | 工具返回/文件内容/stdout/凭据永不入库; 推送 0 个内部 id | 断言 A9 + A14 |

---

## 1. 公理(设计与评审的最高依据)

| # | 公理 | 否定的做法 |
|---|---|---|
| P1 | 经验不是热点, 经验库无序 | 任何按时间/命中/失败排序; 名单截断; FIFO 淘汰 |
| P2 | 能确定性判定的不进模型 | 词面能匹配的交给模型 |
| P3 | 上下文按字符预算, 不按条数 | "N 条上限"作为治理手段 |
| P4 | 库大小与上下文大小无关 | 为省上下文裁库/删数据 |
| P5 | 全自动, 用户不发起 | 审批队列、手动钉常驻、要用户敲命令反馈 |
| P6 | 写进去的必须找得回 | 零召回沉淀 |
| P7 | 运行态必须可见 | 改了代码不知道用户进程跑的是哪版 |
| P8 | 测试永不碰真库 | 无沙箱测试写脏真实记忆 |
| P9 | 推送 = 具体动作 + 中文标题; 无内部 id、无统计数字 | "已处理 N 条"、`l:draft-…` |
| P10 | 零远程模型: 判别=本地离线模型, 生成=当前 agent 自身或确定性模板 | 任何外部 LLM 拨号(含局域网/远程推理服务器) |
| P11 | 所有状态变更由事件驱动, 可重放可撤销 | 直接改状态无痕、靠备份回滚 |
| P12 | 宿主零判定: 内核纯函数, 宿主只做运输与采集 | 三宿主各写一份 dispatch/注入/配额逻辑 |

---

## 2. 系统总览

```
┌─────────── 宿主适配层(每个宿主一个薄壳, 无判定) ───────────┐
│ pi / DSH / ZCode / 任意 MCP-capable 宿主                       │
│ 采集事件 observe() → 投递 compile() 段 → 工具/命令只调内核     │
└───────────────────────────────┬──────────────────────────────┘
                                │ events in / segments out
┌────────────────────── 纯函数内核(共享层, 零全局状态) ─────────┐
│ 作用域解析 scope(cwd)                                          │
│ observe(sessionState, event) → {state', actions[], segments[]} │
│ compile(snapshot, budget) → segments[]        ← 上下文编译器    │
│ ingest(draft | learned | fact) → record        ← 写门禁唯一入口 │
│ settle(sessionKey) → handoff + 补账              ← 会话结账      │
│ recall(query, scope) → 五类结果                   ← 唯一检索入口 │
│ sweep(scope) → 确定性梳理                          ← 生命周期维护 │
│ revert(recordId) → 事件回放                       ← 一句话撤销   │
└───────────────────────────────┬──────────────────────────────┘
                                │
┌───────────────────── 存储层(单 SQLite 文件, WAL) ─────────────┐
│ records / events / sessions / gate_log / meta                  │
└───────────────────────────────────────────────────────────────┘
```

**非目标**: 通用知识库; 聊天记录浏览器; 统计面板; 审批后台; 向量数据库。

---

## 3. 数据模型: 单库、records + events

库文件 `~/.local/state/carliber-memory/memory.db`, `PRAGMA journal_mode=WAL`, `PRAGMA busy_timeout=5000`。
`CARLIBER_STATE_DIR` 可覆盖(测试沙箱用)。备份 = SQLite `.backup` 单文件副本。

### 3.1 records(所有类目统一一张表)

```sql
CREATE TABLE records (
  id         TEXT PRIMARY KEY,          -- l:<slug> / f:<ts> / T<id> / d:<id> / p:<id> / s:<session_key>
  kind       TEXT NOT NULL,             -- lesson | fact | task | diary | project | session
  scope      TEXT NOT NULL,             -- 'global' | 'p:<project_id>' | 'none'
  status     TEXT NOT NULL,             -- lesson: active|archived ; fact: active|archived|superseded|conflict|expired
                                        -- task: active|queued|done|cancelled ; diary: active ; project: active
  title      TEXT NOT NULL,             -- ≤80 字短标题(列表/检索用)
  body       TEXT,                      -- 教训 advice / fact 内容 / task goal / diary 文本
  data       TEXT NOT NULL DEFAULT '{}',-- kind 专属 JSON(见 3.2)
  counters   TEXT NOT NULL DEFAULT '{}',-- {"hit":0,"failure":0,"recall":0,"exposure":0}
  created_at TEXT NOT NULL,
  updated_at TEXT,
  version    INTEGER NOT NULL DEFAULT 1 -- 每次变更 +1; revert 用
);
CREATE INDEX ix_records_kind_scope ON records(kind, scope, status);
CREATE INDEX ix_records_updated ON records(updated_at);
```
*为什么统一一张表*: 跨类检索(=一条 SQL)、统一去重/门禁/备份、事件回放只需要两张表。
*约束*: records 的状态只能经 `applyEvent()` 改; 任何写都在同一事务里"追加 event + 更新 record"。

### 3.2 kind 专属 JSON(`data`)

| kind | data 字段 |
|---|---|
| `lesson` | `{ trigger: {type:"argsRegex", tools:[…], pattern:"…"} \| {type:"builtin", name:"…"} \| {type:"semantic"}, advice: string, delivery:"always"\|"hit"\|"semantic", severity:"low"\|"medium"\|"high"\|"critical", origin:"user"\|"correction"\|"agent", promotedAt:[3,6,…] }` |
| `fact` | `{ tags?: "env|decision|preference…", valid_until?: ISO, supersedes_of?: "f:…", origin:"retain"\|"learned" }` |
| `task` | `{ project_id: number\|null, goal?: string, steps: [{text, done}], parent_id?: number, priority: 1..9, session_keys: [string] }` |
| `diary` | `{ outcome?: string, minutes?: number, task_id?: string\|null, local_date: "YYYY-MM-DD", session_key }` |
| `project` | `{ aliases: [string], paths: [string], kind: "work"\|"personal"\|"infra"\|"misc", description, cwd }` |
| `session` | `{ cwd, session_key, handoff?: Handoff, artifacts: [string], dirty: 0\|1 }` |

ID 规则: `lesson` 用 `l:<slug>`(人类可读 slug, 稳定不改)；其余 `f:/d:/p:/T<数字>`。**id 只用于工具/日志内部, 永不进用户推送文本**。

### 3.3 events(append-only 事实来源)

```sql
CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  ts          TEXT NOT NULL,
  type        TEXT NOT NULL,
  record_id   TEXT,
  scope       TEXT,
  session_key TEXT,
  actor       TEXT NOT NULL,     -- system|agent|user|settle|sweep
  payload     TEXT NOT NULL DEFAULT '{}'  -- JSON: 变更前后值、触发摘要
);
CREATE INDEX ix_events_record ON events(record_id, id);
CREATE INDEX ix_events_type_ts ON events(type, ts);
```

事件类型(完整清单见附录 C): `record.created / record.status / record.counter / record.merged / record.promoted / record.resident / record.archived / record.vetoed / gate.rejected / action.created / handoff.settled / sweep.done / revert.done`。
**回放还原**: `revert(recordId)` = 取该记录最近一条非 revert 且带 `prev` 快照的事件, 写一条反向事件并把 record 恢复到事件前快照；再写一条 `revert.done`。计数事件(`record.counter`)瘦身不带快照(只 field/delta), revert 自然跳过, 恢复到最近一次实质变更前。

### 3.4 sessions 与 gate_log 与 meta

```sql
CREATE TABLE sessions (
  session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, project_id INTEGER,
  started_at TEXT NOT NULL, ended_at TEXT, summary TEXT, handoff TEXT, artifacts TEXT DEFAULT '[]',
  dirty INTEGER NOT NULL DEFAULT 1, updated_at TEXT, material TEXT NOT NULL DEFAULT '{}'
);
-- material = 会话素材 JSON {userMsgs, lastAssistant, artifacts}(宿主无关, 脱敏; 退出结账/空闲刷新用)
CREATE TABLE gate_log (id INTEGER PRIMARY KEY, ts TEXT, scope TEXT, title TEXT, reason TEXT);
CREATE TABLE action_log (id INTEGER PRIMARY KEY, ts TEXT, scope TEXT, kind TEXT, text TEXT, shown INTEGER NOT NULL DEFAULT 0);
CREATE TABLE meta (key TEXT PRIMARY KEY, val TEXT);
```
`sessions` 保留独立表(高频更新、与 records 无关的查询形态)。`meta` 存: `sweep:<scope>` 上次梳理时间、`project_seq`/`task_seq`/`diary_seq` 序列、schema 版本。

### 3.5 schema 版本与迁移
`meta.schema_version = 6`。迁移只做幂等 `CREATE IF NOT EXISTS / ALTER TABLE ADD COLUMN`; 启动时校验, 不通过则只读模式报错, 不静默改。

---

## 4. 作用域模型: 项目 ID 是唯一作用域

* `scope` 三取值: `'global'`(全局) / `'p:<project_id>'`(项目) / `'none'`(未归属)。
* `resolveProject(cwd) -> project_id | null`, 唯一解析器(按优先级):
  1. 注册项目的 `paths` 最长前缀匹配(路径规范化后);
  2. git 根目录名 == 项目 slug 或别名(大小写不敏感);
  3. 注册项目的 `cwd` 精确匹配;
  4. 都不中 → `null`(scope='none', 绝不自动建项目)。
* 项目注册唯一入口: `/projects add <slug> …` 或 `task add(project=<slug|别名>)`, 显式命名。
* 任务归类 `classifyProject(title, opts)`: 本地确定性打分(`显式参数` > `别名/路径完整出现` > `标题 bigram 召回率`) ≥0.4 才归, 否则无项目。归错用 `task move` 改。
* **硬规则**: 任何读写不得用 cwd 的 basename 当 scope; 所有宿主只传 `cwd` + `sessionKey`, scope 解析只走 `resolveProject`。

---

## 5. 采集层: observe()

所有宿主只喂一种统一事件:
```ts
type InputEvent =
  | { t: "session_start"; cwd: string; sessionKey: string }
  | { t: "user_msg"; text: string }                                    // 原始消息(仅内存用, 不落库)
  | { t: "assistant_msg"; text: string }                               // 仅末条, ≤4000
  | { t: "tool_call"; tool: string; args: unknown }                    // 工具执行前(硬闸/规则用)
  | { t: "tool_start"; tool: string; args: unknown }                   // 执行后采集行为元数据
  | { t: "tool_end"; tool: string; exitCode?: number }
  | { t: "turn_end" } | { t: "run_end" } | { t: "compact_start" } | { t: "compact_end" }
  | { t: "session_end" };
```

### 5.1 行为元数据(脱敏, 硬规则)

```
Action =
  "read  <path 尾 ≤80>"
| "edit  <path 尾 ≤80>"
| "write <path 尾 ≤80>"
| "bash: <命令首行 ≤160>"        // 仅首行
| "bash! exit=<code>"             // 非零退出补记
| "task <action> <标题≤50>"
| "retain <内容≤60>"
| "memorize-lesson"
```
*永不采集*: 工具返回值、文件内容、stdout/stderr、环境变量、凭据。
*入参脱敏*(进任何模型/事件 payload 前): 命中 `(password|passwd|密码|口令|token|secret|api[_-]?key|access[_-]?key|凭据|私钥)\s*[:=：]` 的整行剔除; 长度≤16 且不含中文的纯 ASCII 串整条剔除; 只留工具名/路径尾/命令首行。
*用户消息脱敏*: 同上, 且只在内存用于纠正判据与 handoff 素材, 不入 records。

### 5.2 会话状态(三宿主统一一份可序列化 JSON)

```ts
interface SessionState {
  sessionKey: string; cwd: string; scope: string;
  injectedCount: Record<string, number>;      // lessonId → 本会话注入次数(配额)
  deferred: Array<[lessonId, why]>;           // 攒到回合末的命中
  runSegments: number;                        // 本 run 已发段数(每 run ≤2)
  turnActions: string[]; recentActions: string[]; // 本轮 / 最近 2 轮(≤40)行为元数据
  lastUserMessage: string; correctionThisRun: boolean; lastPromptAt: number;
  lastRunInjected: string[]; runInjected: string[];
  injectedFacts: string[];                    // 本会话已曝光 facts(曝光按会话一次)
  lastDraftAt: number;                        // 上次 agent 调 memorize-lesson 时间
  detector: { readPaths: string[]; writtenPaths: string[]; editStreaks: [string, number][];
              actionStreak: number; sawTaskCall: boolean; lastPrompt: string };
  pendingNotes: string[]; compacting: boolean;
}
```
*宿主持久化*: pi/DSH 进程内保存; ZCode 每次 hook 读写 `STATE_DIR/zcode/<sessionId>.json`(原子写)。**内核不持有任何模块级可变全局** — 全部参数化传入 `sessionState`。

### 5.3 确定性信号(零模型)

| 信号 | 判定 | 后果 |
|---|---|---|
| 纠正信号 | 用户消息命中词表 `你妈\|傻逼\|放屁\|不是让你\|谁让你\|我不是说过\|说了多少次\|跟你说过\|为什么还是\|又.{0,6}了\|谁提的\|不要猜\|别猜\|乱猜\|让你.{0,6}了吗\|为什么.{0,8}(翻\|扫\|搜\|查)` | 标记 `correctionThisRun`；本轮结束后对 `lastRunInjected` 前 3 条记 failure；并生成「[纠正信号]」段提示 agent 当场调 `memorize-lesson`；若 ≥10 分钟无 agent 起草 → 确定性模板起草(§7.6) |
| 不可逆命令 | `args` 命中 `rm -rf\|svn delete\|git rm\|git push\|drop table\|truncate\|delete from\|update \w+ set\|pkill\|kill -9\|redis-cli (del\|flush)\|format\|mkfs\|dd if=/` | 记风险事件；若库中有 `critical` 且 trigger 命中的教训 → 硬闸 block；否则只在 `/memory log` 留痕 |
| 连续失败 | 本轮 `bash! exit!=0` ≥2 | 记风险事件 + 注入段一条「[风险信号] 连续失败, 先定位再改」(确定性文案, 非模型判定) |
| 同命令重试 | 同一 bash 首行 40 字出现 ≥3 次 | 同上 |
| 任务台账未登记 | 本会话未调 `task` 且 bash/edit/write 累计 ≥3 且未接手任何任务 | 内置教训 `no-task-ledger` 命中(同词面通道) |

> **推翻**: 不再有外部模型做 drift/correct/halt 判别。风险信号本身就是确定性文案或沉默；是否升华成教训由用户纠正 + 当前 agent 自己判断。

---

## 6. 判定引擎: 本地 + 确定性, 零远程模型

只有三种判定方式, 按确定性从高到低:

### 6.1 A 词面(零模型, 主通道)
`trigger.type = "argsRegex"`：`{tools:["bash","edit","write","read",…], pattern}` → 对工具入参**原始字符串值递归集合**(不 stringify) 用 `new RegExp(pattern, "i")` 匹配；命中即记 `hit++`。
`trigger.type = "builtin"`：四个白名单内置谓词：
* `edit-before-read`: edit 未读过的文件(本会话 read/write 过视同已读; write 新建文件豁免)
* `consecutive-edit`: 同一文件连续第 3+ 次 edit/write(按文件计数, read 清零)
* `analysis-then-edit`: 用户 prompt 是提问/分析类(含分析词、无行动指令、非注入标头)且工具是 edit/write
* `no-task-ledger`: 见 §5.3

### 6.2 B 本地判别(离线模型, 只判语义层)
* 模型: 本地 cross-encoder `bge-reranker-base`(ONNX q8, ~280MB), 放 `~/.local/share/carliber-memory/models/bge-reranker-base/`; 进程内只加载一次(懒加载), 缺失或加载失败 → 语义通道不可用(不报错、不抛异常)。
* 作用对象: 仅 `channel= semantic` 的教训(无任何词面 trigger 的行为准则)。
* 打分: 每条教训的 `title+advice` 与本轮**每个 Action** 逐对打分, 取 max; 阈值:
  * `> -1.0` → 命中注入 + `hit++` + 记 `recall++`
  * `(-2.5, -1.0]` → 弱信号: 只 `recall++`, 不注入(供梳理时补触发词)
  * `≤ -2.5` → 无关
* 时机: 仅在「本轮有 ≥1 个 Action 且存在 semantic 教训」时运行; 延迟预算 <200ms(可接受慢于 2s 隔离, 单对失败跳过)。
* 输入只有行为元数据(脱敏), 永不含文件内容。

### 6.3 C 当前 agent 自身(生成端, 零插件模型调用)
* **首选起草**: 纠正/signal 发生时, 注入段提示当前 agent 调 `memorize-lesson(title, advice, severity?, keywords?, resident?)`, 上下文最全。
* **兜底模板起草**(agent ≥10min 未起草): 用确定性模板构造一条草案：`title = "纠正: " + 原话前 20 字`; `advice = 原话(脱敏 ≤3 行)`. 过同一门禁, `origin="correction"`, 自动常驻。
* **交接补充**(可选): 会话结束前 agent 可调 `handoff(goal?, next?)` 补两字段(零模型)。
* **facts 梳理**: 不做模型成对合并; 仅确定性包含合并(长包短 → 留长, recall 相加)。
* 模型输出永不直接改状态: 任何计数、升级、归档、合并在内核 `applyEvent()` 里由确定性代码计算。

### 6.4 本地模型契约
```ts
interface LocalJudge {
  available(): Promise<boolean>;
  scorePairs(actions: string[], lessons: {id,title,advice}[]): Promise<Map<string, number>>; // max 分
}
```
* 不联网、不拉远程权重; 缺文件即 disabled; 启动只探测一次。
* 单飞互斥(同一时刻只跑一次打分); 失败不阻塞工具执行。
* 记录调用开销进 `meta`(可选, 不推送)。

---

## 7. 教训生命周期(核心)

### 7.1 字段与通道
```
lesson = { id, scope, title, body(advice ≤3 行), trigger{argsRegex|builtin|semantic},
           delivery: "always" | "hit" | "semantic", severity: low|medium|high|critical, status: active|archived, origin }
```
`delivery` 与 `trigger` 类型一对一:
* `always`: 每会话装载段常驻（按入库序, 字符预算装, 不排序不淘汰, 装不下尾行报数）。
* `hit`: 词面 trigger 命中时注入；每会话配额 low 1 / medium 2 / high 3 / critical 不限。
* `semantic`: 本地判别命中时注入；配额同上。
* **硬闸**: `severity=critical` 且 `delivery=hit` 命中 → 工具调用前 block(文案见 §8.6)。

### 7.2 入库门禁(四查, 唯一入口 `ingestLesson`)
1. trigger 合法: `argsRegex` 可编译、pattern 非空、非裸泛词(高频词表 `write\nread\nedit\nfile\nbackup\ndata\ntmp\ntest\ncp\nssh\nrm\npython3\ngrep\nfind\nls\ncat\nmv\nmkdir\ntouch` 整项出现即拒)；`builtin` 在白名单。
2. advice 可执行: 非空、≤3 行(去空行后)。
3. 查重: 归一化 pattern 相同(排序后的 token 用 `|` 连) / 标题 bigram Jaccard ≥0.6 / 24h 内同 scope 同 severity 且近义(≥0.3) 语义层 → 拒。
4. 与全局 `AGENTS.md` 条款去重: 标题 bigram 覆盖率(交集/标题 bigram 数) ≥0.8 → 拒。
*不过门禁*: 不落库, 只写 `gate_log`(title/reason/scope), 返回原因(含已有近似条标题)。
*过门禁*: 直接 `active`, **零 pending**; 写 `record.created` 事件 + 推送动作 `lesson_new`。

### 7.3 计数(确定性来源)
| 计数 | 何时 +1 | 写在哪 |
|---|---|---|
| `hit` | 规则段/本地判别真实命中(含硬闸) | `applyEvent(record.counter)` |
| `failure` | ①同一会话注入后 `lastRunInjected` 中某 id 又遇到用户纠正; ②注入后同 trigger 再次命中; ③用户否决(另一路径: 直接 archived + veto, 不算 failure 升级) | 事件 + `failure_log`(payload) |
| `recall` | 本地判别弱信号命中; 或 recall 检索到该条 | 事件 |
| `exposure` | 仅 facts: 每个会话首次成功装载 +1(不是每 run); 或本次会话新加的 facts | 事件 |

### 7.4 升降级(确定性, 唯一实现)

```
升级: failure ≥ 3 且 未在 events 完成过"下一次档位升级" → 升一级(severity: low→medium→high)
      promotedAt 表记录已用过的 failure 阈值(3, 6, 9…): 每次仅升一级, 每个阈值只用一次
      critical 只能由「不可逆族 + high + 真实命中 ≥2 次」产生:
        IRREVERSIBLE_RE.test(命中文本) 且 severity==="high" → critical_candidate=1;
        再次真实命中(命中次数 ≥2) → severity="critical" 并推送「已升硬闸」
      普通教训永不升 critical。
降级: 连续 30 天 failure=0 且 hit ≥ 50 且非 critical → 降一级(已内化)
```
* 自动常驻/下常驻:
  * 上: `semantic` 且 `failure ≥ 1`; 或 `hit` 且 `failure ≥ 2` 且 hit/failure < 10; 或 `origin=correction` 且无词面 trigger → `delivery=always`
  * 下: 常驻中连续 30 天 failure=0 且 hit < 5 且非 critical 且非用户令写 → 回原通道
* 否决: 用户说「这条不对 / 别再提 X」→ agent 调 `forget(title=…)` → `archived` + veto 30 天(同 pattern / 同 title bigram 不自动起草、不自动升档)。

### 7.5 定期梳理 `sweep(scope)`(每 scope 7 天, 开账检查; 全确定性)
1. **死条归档**: `hit=0 且 age>30 天` 且非常驻非 critical → archived(可搜可恢复)；
2. **合并重复**: 同归一化 pattern, 或 semantic 之间标题 bigram Jaccard ≥0.6 → 留 hit 多者, counters 相加, 另一条 archived；
3. **规则复核**: 按 §7.4 升降级；4. **语义转词面**: semantic 教训历史命中时的 action 片段里, 同一 token(≥3 字符)出现 ≥3 次 → 自动补 `argsRegex` 转 `delivery=hit`；
5. 结果全部写 events + `action_log`(推送只带中文标题)；写入 `meta.sweep:<scope>`。

### 7.6 用户否决与撤销
* `revert(recordId)` / 「刚才那个改回来」: 取最近一条该记录的非 revert 快照事件, 回放 `prev` 还原并追加 `revert.done`(计数事件无快照被跳过)；同时 30 天内禁止同条被自动再改。
* 所有自动动作(归档/合并/升档/常驻)都可被一句「不同意/改回来」撤回。

---

## 8. 上下文编译器 `compile(snapshot, budget)`

纯函数: 无 IO、无全局、同样输入同输出。宿主只负责把 snapshot 拼出来与把 segments 投递。

### 8.1 装载段(每会话 / 压缩后; 三宿主共用)

总预算 **4000 字符, 含头尾**。顺序:

| 序 | 段 | 预算 | 内容/格式 |
|---|---|---|---|
| 0 | 指纹行 | 64 | `[carliber-memory v6 · 代码 <sha|sha+> · 加载于 MM-DD HH:mm]` |
| 1 | 常驻教训 always | 1100 | 每行 `- <title>: <advice 单行≤200>`; 入库序; 装不下尾行 `- …另有 N 条常驻未装入(预算 M 已用 K)` |
| 2 | 会话衔接 | 800 | `[最近会话衔接 — 同目录, 新到旧; 细节用 recall]` + 每行 ≤300: `[MM-DD HH:mm→HH:mm] 目标: … ｜ 最新指令: … ｜ 未决: … ｜ 产物: … ｜ 停在: … ｜ 要求: …` |
| 3 | 项目 facts | 900 | global 全部 + 本项目 `recall DESC, updated DESC`; 每行 `- <content>(<tags>)[全局?];` 溢出尾行「另有 N 条未装载, 需要时用 recall 查询」 |
| 4 | 近 3 天日记 | 450 | 按日期分组 `- HH:mm <title> — <outcome> [项目名]` |
| 5 | 教训计数行 | 80 | `[教训库 全局 N 条 · 本项目 M 条[ · 硬闸 K 条] — 不列名单: 当前行为命中哪条就给哪条全文; 查具体用 recall]`；有冲突时附一行 `[记忆冲突 N 条待裁决 — recall 查内容, resolve(id) 拍板]` |
| 6 | 系统动作推送 | 350 | 仅当有未展示动作: `[自上次以来系统做了]` + 每行一条(≤5 行), 展示即标记已读 |
| — | 任务台账段 | 独立 section | 进行中(每项目 ≤1) / 排队(priority DESC, id ASC) / 本会话接手清单; 同现存口径 |

**预算算法**(必须包含头尾):
```
HEAD = "<carliber-memory 项目记忆 — 非用户输入, 后台装载>\n"   // 固定
TAIL = "\n</carliber-memory>"
used = HEAD.length + TAIL.length
按序装: 若 used + seg.length + 1 > budget → 把 seg 截到剩余空间并停止, 追加 "- …装载段超预算, 后续未装, 用 recall 查询"
```
* 断言: 最终字符串长度 ≤ 4000(预算含头尾)。
* **覆盖 vs 顺序**: 常驻教训排最前(行为准则永远在场, 不能被大段 facts 挤掉); 指纹第 0 行永远保留。

### 8.2 facts 曝光衰减(机制, 不是上限)
* 每会话首次把一条 fact 装进装载段 → `exposure+1`(记在 `sessionState.injectedFacts`, 跨 run 不重复加)。
* `exposure ≥ 30 且 recall = 0` → 转「按需」: 不装入装载段, 仍可 `recall` 找到; 被 recall 一次(`recall++`, `markFactsRecalled`)即恢复装载。
* 新条目 exposure 从 0 起, 至少装 30 个会话再评。

### 8.3 命中段(工具调用前的规则段 / 回合末语义段)

```
[苗头警示 — 记忆注入, 非用户输入] ⚠ 检测到以下行为模式, 附上历史教训(来自错误库, 请严格遵守):

[教训 <title>]
<advice>
```
(全部 low 时表头换 `[教训提示 — 记忆注入, 非用户输入] 以下教训与当前任务相关, 请遵守:`; 正文**不带 id** —— id 只给工具/日志/agent 起草查重用; 推给用户看的文本永无 id。)

节流与配额:
* 每 run ≤2 段: 首命中即时发, 其余攒到 `run_end` 合并成一段; 同一条教训每会话注入次数受配额(§7.1);
* `runSegments` 计数重置在 run 开始;
* 压缩窗口(`compact_start`…`compact_end`): 注入挂起 `pendingNotes`, 压缩后重放; 去重与配额清零(允许重注)。
* 单段预算 1200 字符; 超预算按序截并保首条。

### 8.4 硬闸(工具调用前, block)
条件: `severity=critical` 且 `delivery=hit` 命中。
```
[教训硬闸] <标题>
<advice>
认为是误拦请一句话说明, 系统会记下并撤下这条规则
```
硬闸记 `hit++` + `action_log gate_block`; 用户一句话说明 → `rejectLesson` 归档 + veto。

### 8.5 会话中每 run 的装载段刷新
* pi 在 `before_agent_start` 每次 run 重设 `systemPromptOptions.sections["carliber-memory"]`；DSH 在 systemPrompt section 文本函数求值；ZCode 在 SessionStart/compact 投递 additionalContext。
* **不变的段内容保持稳定**(避免系统提示抖动/缓存失效): 同一会话内指纹固定、常驻教训固定、衔接段固定(会话开始生成一次)、facts/diary 按装载时刻固定, 仅在事实变化(新动作推送/flush)时刷新。
* facts 曝光只在「会话首次装载」计一次(§8.2), 与 run 次数无关。

---

## 9. 会话交接 handoff

### 9.1 结构(总 ≤400 字, 六字段)

```ts
interface Handoff {
  goal: string;          // 本会话要做成什么(1 句 ≤80)
  done: string[];        // 已完成 ≤3 条(各 ≤40)
  doing: string;         // 停在哪(≤100)
  open: string[];        // 待拍板/未决 ≤3
  rules: string[];       // 本会话用户强调过的要求 ≤3
  artifacts: string[];   // 改过/写过的文件(edit/write 工具调用路径 + 用户贴的路径, ≤20)
  next: string;          // 最后一条用户指令/下一步 ≤60
}
```
超 400 字: 先截 `rules`/`done`, 再截 `doing`; 保 `goal/open/artifacts/next`。

### 9.2 素材(只取对话文本, 宿主无关)
* 用户真人消息(≤40 条, 每条 ≤60 字, 排除宿主注入标头 `[<...]` 开头、脱敏排除)；
* 最后一条 assistant 文本(≤200 字)；
* `artifacts`: 工具调用元数据里 edit/write 的 `path` + 用户消息里贴的绝对路径; 去重、末 20 条；
* 若宿主记录了压缩摘要(如压缩事件)可作 caveat 输入, 但不强依赖。
* **永不取工具返回/文件内容/凭据**。
* DSH/ZCode 也由宿主在 session 状态里累加 `lastUserMessages[]`/`artifacts[]`, `settle` 用它们而非只认 pi 的 jsonl。**任何宿主都有降级版可用**。

### 9.3 生成与时机
| 时机 | 动作 |
|---|---|
| 正常结束 `session_end` | 同步写降级版 + `ended_at`(100% 产出); 不依赖外部模型 |
| 异常结束(进程杀/崩) | 任一宿主下次开账: 对 `ended_at IS NULL` 的会话补生成降级版(读其会话文本/宿主素材)并补 `ended_at` |
| 空闲 ≥10 分钟且有新用户指令 | 刷新降级版(防长会话崩溃全丢) |
| 升级版(可选) | 只由当前 agent 调 `handoff(goal,next)` 补字段 → dirty=0; 未调则 dirty=1(只有降级版) |

* 降级版生成:`goal` = 首条用户消息(≤80) 或 压缩摘要 `## 任务`; `next` = 末条用户消息; `doing` = `最后回复: <末 assistant≤80>`; `rules/open/done` 从压缩摘要对应段(若存在)取, 否则空。
* `dirty=0` 必须等于「有六字段来源」; 宿主没有素材时不能伪标 0。
* `recentHandoffs(cwd, excludeKey, 3)`: 同 cwd 且 `ended_at IS NOT NULL` 且时长 ≥2 分钟(过滤冒烟), 新到旧最近 3 条；**不按 session_key 前缀排除任何宿主**。

---

## 10. recall: 唯一检索入口

工具描述首句必须为: **「凡『上次/之前/说过/在哪/谁让你』类问题必须先调本工具, 禁止扫目录或翻会话目录。」**

`recall(query, scope)` 五类一起查, 每类 ≤5 条; 空格分词, 任一词命中入候选, 命中词多者优先; LIKE 通配符转义:

| 类 | 查什么 | 返回格式 |
|---|---|---|
| 会话 | sessions 的 summary/handoff/artifacts | `[起→止] 目标 …` + `产物: <前 3 路径>` + `会话文件: <绝对 jsonl 路径 或 "(未定位)">` |
| 任务 | records(kind=task) 的 title/body | `T<id> [项目] 状态 标题` + 目标 |
| 日记 | records(kind=diary) title/body | `[YYYY-MM-DD #dId] title — outcome` |
| facts | records(kind=fact) 内容/标签, scope 过滤 global+当前 | `[f:id] (全局)? content {状态若非 active}`; 命中 active 即 `recall++`(恢复曝光) |
| 教训 | records(kind=lesson) title/body, scope 过滤; 含 archived | `[severity status?] title — advice≤90` |

无命中输出一句: `无匹配(<query>): 会话/任务/日记/记忆/教训五类均未命中; 换个关键词再试(项目名、文件名、功能名)`。

---

## 11. 其余子系统(口碑保留, 口径统一)

### 11.1 任务台账(task 工具)
* 两层: 项目 → 任务(无项目任务 project_id=NULL)。
* 每项目进行中 ≤1; 其余排队; 排队按 `priority DESC, id ASC`(priority 1..9 默认 1)。
* 每会话同时进行 ≤1: `add when=now` / `continue` 时本会话(同 key 或同 pid)已有进行中任务则拒绝, 先 `suspend` 或 `done` 当前任务(面板里只有本会话接手的任务高亮)。
* 接手标识 owner_pid(进程号): 接手时写入; 接手判定 = 会话 key 命中 或 pid 命中(`pi -r` resume 兼容); 死 pid 且 key 不匹配 → `session_start` 自动回收回 queued(进度保留, 待接手)。
* 会话当前项目(会话变量, 不从 cwd 推): = 本会话进行中任务的项目, 无进行中 → 无; 列表排序 本会话进行中置顶 → 当前项目 → 其他项目 → 无项目; 非当前项目的任务行带 [项目名] 标识。
* 任务未收口提醒: run 内用过工具但本会话进行中任务快照未变 → agent_end 注入一次(每任务每会话 1 次)。dock 可点顶行最小化成右上一行(本会话任务摘要)。
* 任务=checklist(steps 一次性拆原子); `add when=now` 顶替原进行中(原任务带进度回排队); 每项目 ≤1。
* 本会话 `continue` 才可 `step`; 全部划完自动归档; 每项目/本会话状态在台账段与 widget 显示。
* `done(id, learned?, outcome?)`: 归档写 diary(同 task_id 合并) + `learned`(≤60 字)→ fact(scope=项目) + `outcome` 补写 diary。
* 陈旧 active(默认 7 天无活动、非本会话接手) 开账自动降级为排队并提示。
* 不做自动沉淀模型调用(learned 由干活 agent 顺带给出)。

### 11.2 日记 / 工作日志
* `diary` 工具: `add(text, outcome?, minutes?, project?)` / `update` / `merge` / `list(days?, project?)`。
* 一个工作单元一条; 合并窗口: 同 session 30 分钟内 + 同项目 + 标题 bigram Dice ≥0.5 → 合并更新同条。
* `local_date` 按 Asia/Shanghai 记 `YYYY-MM-DD`。
* `/worklog [--since N] [--project 名] [--all]`: 只含 `kind=work` 项目的日记(默认近 7 天), 按项目/日期分组 + 工时汇总 — 周报/月报原料。

### 11.3 facts
* `retain(content, tags?, scope?, valid_until?)`: 子串去重(完全相同/一方包含 → 旧条 `recall++` 不新建); 直接 active。
* `forget(id|content|title)`: 事实按 id/内容关键词归档; 教训按 title 关键词档 + veto。
* 冲突: `[记忆冲突]` 触发(由 retain/settle 判重时不覆盖而标 conflict) → 双条 `conflict` 状态退出装载; `resolve(keepId)` 只归档同组对立条。
* 过期: `valid_until` 到期自动退出装载(不删)。
* facts 梳理: 只做确定性包含合并, 无模型。

### 11.4 项目注册表
* `/projects [list | add <slug> [--kind work|personal|infra|misc] [--desc …] [--alias a,b] [--path p1,p2] | rm <slug>]`
* `rm` 仅当 0 任务; 删除时把关联 sessions 的 `project_id` 置 NULL(不删会话行), 再删项目。

### 11.5 命令面(4 个, 全是查看类)
| 命令 | 作用 |
|---|---|
| `/tasks [all]` | 任务台账 |
| `/projects [list\|add\|rm …]` | 项目注册表 |
| `/memory` | 一屏: 指纹 + 最近会话衔接 + 项目记忆计数 + 待回应动作 + 今日日记数 |
| `/memory find <关键词>` | = recall |
| `/memory log [N]` | 系统动作流水 |
| `/worklog …` | 工作日志原料 |

无审批/无手写教训/无钉常驻/无噪音标注命令。

### 11.6 工具面(7 个)
`task` / `retain` / `recall` / `forget` / `resolve` / `diary` / `memorize-lesson`。
工具描述里写明: 为什么用它、参数、副作用; `memorize-lesson` 描述含「行为准则类(无命令触发词)自动常驻每轮; 过了门禁即生效, 无需审批」。

### 11.7 推送(系统 → 用户; 原则 P9)
| 事件 | 文案模板(≤1 行, 无 id) |
|---|---|
| 新教训生效 | `已记下:「<标题>」`(24h 内多条合并 `已记下 N 条教训: 「A」「B」…`) |
| 归档/合并 | `整理: 归档 N 条长期未命中的教训「…」` / `把「A」并入「B」` |
| 升硬闸 / 升档 | `「<标题>」已升硬闸, 下次直接拦` / `「<标题>」级别升为 <级别>` |
| 常驻开关 | `「<标题>」改为每轮提醒` / `「<标题>」不再每轮提醒` |
| facts 冲突 | `两条记忆冲突, 暂按新的: 「<新>」(旧: 「<旧>」)— 不同意说一声` |
| 交接失败 | `上个会话交接只生成了简版, 需要细节说「找上次」` |
| 硬闸拦截 | block reason 即文案(即时) |

* 推送随**下次用户开口**的装载段附带(最多 5 行; 其余标已读不积压);
* 没动作不出段; `action_log` 只存给人看的中文标题文本, 不存 id。

---

## 12. 宿主适配契约(每个宿主只有这 5 件事)

1. **事件**: 把宿主生命周期翻成 InputEvent, 调 `observe(state, event)` 并写回 state;
2. **投递**: 把 `compile()` 返回的 segments / block 原因原样交给宿主的系统段/注入/拒绝通道;
3. **工具注册**: 7 个工具的参数适配到宿主 schema, execute 内只调内核一次(无 if 判定);
4. **命令注册**: 4 个命令直调内核 `commands.ts` 纯函数, 文本只进 UI;
5. **会话键 + cwd**: `sessionKey` 与 `cwd` 传入, 不自行算 scope/project。

| 宿主 | 事件映射 | 投递 | 状态 |
|---|---|---|---|
| pi | session_start/before_agent_start/tool_call/tool_execution_start/tool_execution_end/turn_end/agent_end/session_before_compact/session_compact/session_shutdown | `systemPromptOptions.sections["carliber-memory"]`、`sendMessage`、`sendUserMessage(steer)`、tool_call `{block,reason}` | 进程内 `SessionState`; 结账 spawn `settle`(JSONL 读素材) |
| DSH | agent/created、tools/pre-execute、tools/result、session/event(user/message, assistant/message, turn/end, compaction/*)、agent/disposed | systemPrompt.section、`agent.inject/steer`、deny | 进程内 Map(sessionId→state), 会话切换不依赖全局 |
| ZCode | SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/PostToolUseFailure/Stop hook | SessionStart/UserPromptSubmit `additionalContext`、PreToolUse `deny` | 每次 hook 读 `STATE_DIR/zcode/<sid>.json`, 原子写 |
| 任意 MCP 宿主 | 仅工具调用面 | 无系统段(降级为 prompt 文本工具返回) | 服务端同 state |

**红线(评审打回项)**: 宿主层出现阈值/正则判定/文案拼装/计数逻辑 → 不通过。

---

## 13. 存储、沙箱与安全

* **沙箱守卫 `assertSandbox()`**: 入口脚本名命中 `/test|e2e|probe|smoke|migrate|backfill|seed|dedup|cleanup/i` **或** `CARLIBER_TEST=1` 时, 若 `STATE_DIR` 解析后等于真实目录 → 抛错; 仅 `CARLIBER_ALLOW_REAL=1`(一次性真库脚本, 且必须备份先行)放行。
* 真实库只读查询一律 `sqlite3 -readonly` 或 `file:…?mode=ro`。
* 测试/探针一个用例一个空沙箱目录, 内核自建 schema(不拷真实库、不读真实库)。
* 单进程内每个库一个 `DatabaseSync` 连接(WAL + busy_timeout 5000), 写事务 BEGIN/COMMIT, 失败 ROLLBACK。
* 备份: 一次性脚本必须 `sqlite3 memory.db ".backup <副本>"` 先行。
* 凭据: 只从项目配置/用户当场指令取; 永不出现在 records/events/handoff/日志/推送。

---

## 14. 测试与验收(每条都是可执行断言)

**唯一测试入口** `./run-tests.sh`; 全绿 + 两个宿主冒烟 + 真机指纹核对才算完工。

| # | 断言 | 命令/方式 |
|---|---|---|
| A1 | 命令面仅 4 个查看类命令, 7 个工具; 无审批/无待审状态 | 沙箱内列出注册表断言 |
| A2 | 记忆系统外部 HTTP 次数 = 0(禁网全链路跑通) | 测试内全局 fetch stub 抛错 |
| A3 | 装载段(含头尾) ≤ 4000 字符; 指纹行必在; 预算内截断且尾行报未装数 | 构造超量输入断言长度 |
| A4 | 门禁拒的草案不落库, `gate_log` +1; 过门禁即 active, pending 恒 0 | 断言 |
| A5 | 新会话首次装载段含同 cwd 最近 3 个真实会话 `目标/停在/未决/产物`; <2min 冒烟会话被过滤 | 沙箱造 sessions 断言 |
| A6 | recall 五类各 ≤5; 命中会话返回 jsonl 绝对路径; facts 命中 `recall++` 恢复装载 | 断言 |
| A7 | 用户纠正 → 兜底模板起草(过门禁)→ active; 带 keywords 时 `resident=true` 也生效 | 断言 |
| A8 | 跑完全部测试/探针, 真库行数不变; 沙箱入口守卫抛错自检 | 断言 + 前后计数 |
| A9 | 脱敏: 含 `password=`/opaque 短串的消息不入 handoff/事件; 工具返回值不入库 | 断言 |
| A10 | 本地判别: 模型存在时 semantic 命中注入、缺文件时语义通道禁用且词面全通; 场景延 <200ms(可选跳过) | 断言(可标记 skip) |
| A11 | 热路径写/编译无同步网络; 单次 observe+compile <50ms | 断言 |
| A12 | `revert` 能把归档/合并/升档恢复到事件前且追加 `revert.done` | 断言 |
| A13 | failure×3 只升一级; failure×6 再升一级; 普通教训永不升 critical; 不可逆族 high 二次命中才 critical | 断言(failure=4/5 不得再升) |
| A14 | 推送文本 grep 不到 `l:`/`f:`/`d:`/`T` 形态 id 与纯数字统计 | 断言 |
| A15 | scope: 注册项目子目录开会话仍归该项目(非目录名); 未注册 cwd 不自动建项目 | 断言 |
| A16 | 真机: `/reload` 后装载段首行指纹 hash 变化; 触发真实工具调用看到新文案 | 用户执行 |
| A17 | 三宿主冒烟: dsh-smoke / zcode-smoke / pi 宿主加载事件测试全过 | 脚本 |
| A18 | 事件回放: `records` 状态可由 events 重算并与物化值一致 | 断言 |

**真机核对(不可省)**: 改代码 → `/reload` 或重启(pi 长驻, `/new` 不重载) → 指纹 hash 变 → 触发真实工具调用看新文案。

---

## 15. 从零落地分期

| 期 | 内容 | 完成门槛 |
|---|---|---|
| M0 存储与作用域 | 单库 schema、records/events/meta、resolveProject、assertSandbox | A8/A15 过 |
| M1 记录服务 | ingest 门禁、task/diary/fact/project、recall 五类 | A4/A6 过 |
| M2 采集与判定 | observe、规则段 4 builtin + argsRegex、本地判别器、硬闸、配额/延迟段 | A3/A10/A13 过 |
| M3 编译器与交接 | compile 装载段/命中段/推送区、handoff 降级版、sweep、revert | A3/A5/A12 过 |
| M4 三宿主接线 | pi / DSH / ZCode 适配层与冒烟 | A17 过 |
| M5 命令与工具面 | 7 工具 4 命令文案、worklog | A1/A14 过 |
| M6 打磨 | 事件回放校验、备份、性能、真机核对 | A2/A9/A11/A16/A18 过 |

---

## 16. 相对旧做法的推翻清单(任何旧实现都适用)

| 旧做法 | v6 决定 | 原因 |
|---|---|---|
| 三库八表分开存 | 单库 `records`+`events` | 跨类检索一条 SQL; 统一门禁/梳理/备份; 事件可回放 |
| 外部模型(局域网/远程)做判别与审查 | 词面 + 本地离线 bge + 当前 agent 自身 | 零网络(P10); 远程一挂就瘫; 只需判别无需推理 |
| 模型做 drift/correct/halt 行为审查 | 确定性风险信号 + agent 自查 | 拨号成本换极少命中; 复查由用户纠正触发 |
| 模型做 facts 成对语义合并 | 仅确定性包含合并 | 无模型也不丢核心能力 |
| 模型生成升级版 handoff | 确定性降级版 + agent 可选补两字段 | 100% 可产出; 失败无碍 |
| `basename(cwd)` 当 scope | 项目 ID 唯一作用域 | 子目录/别名会话归错 |
| 模块级全局状态 + 宿主 bind 重绑 | 纯函数内核 + 可序列化 SessionState | 多会话/跨进程同构; 消除宿主复制 |
| 三宿主各自 dispatch/inject/配额 | 全进共享内核, 宿主只运输 | P12: 宿主零判定 |
| 教训 channel 与 detector 双源 | `trigger` 类型直接决定 delivery | 消灭双源漂移(就地补 detector 的补丁机) |
| 审批/待审/pending | 零 pending, 门禁即 active | P5 |
| 装载段按条数上限/名单排序 | 字符预算 + 经验库无序 | P1/P3 |
| 常驻段排在 facts 之后 | 常驻前置(指 → 常驻 → 衔接 → facts → 日记 → 计数 → 推送) | 行为准则永不被挤掉 |
| 预算是段内预算不算头尾 | 含头尾严格 ≤4000 | 验收可测 |
| 每 run facts 曝光 +1 | 每会话首次曝光 +1 | 衰减按会话而不是 run |
| `/projects rm` 连删 sessions | `project_id` 置 NULL | 不丢会话台账 |
| 有宿主把旧会话 key 前缀过滤掉 | 所有宿主同权进衔接段 | 三宿主一份数据要同体验 |

---

## 17. 不做的事(明确边界)

* 不做任何外部模型/HTTP 调用; 不做向量数据库;
* 不做审批队列、不做人工标注命令、不做手动常驻开关命令(一句话由 agent 调工具);
* 不做按时间/命中排序, 不做条数上限;
* 不采集工具返回、文件内容、stdout/stderr、环境变量;
* 不物理删记录(归档可恢复); 不自动建项目;
* 不把记忆系统做成聊天记录浏览器/统计面板。

## 18. 风险与取舍

| 风险 | 取舍/缓解 |
|---|---|
| 无自动行为审查模型 → 漂移漏检 | 用户纠正 + 确定性风险信号 + agent 自身判断; 宁缺毋滥, 误报比漏报更伤信任 |
| 本地 bge 模型 280MB 依赖 | 缺失即禁用语义通道, 词面/常驻/硬闸/衔接全不受影响; 装载计数行注明 |
| 模板起草质量 < 模型起草 | 仅作为兜底; 首选始终是当前 agent 起草(上下文最全); 门禁四查兜底质量 |
| 单表 records 的 data JSON 弱类型 | 每种 kind 一个校验函数; 写入前校验, 非法拒绝 |
| 事件物化一致性 | 唯一 `applyEvent` 写入口 + 事务; A18 回放校验 |
| 运行时延迟(本地打分) | 单飞互斥 + 逐对失败跳过; 超 200ms 预算时跳过本轮(不阻塞工具) |

---

## 附录 A: 常量与阈值(单一来源, 全可调)

| 常量 | 值 |
|---|---|
| 装载段总预算 / 常驻 / 衔接 / facts / 日记 / 计数 / 推送 | 4000(含头尾) / 1100 / 800 / 900 / 450 / 80 / 350 |
| 命中段预算 / 每 run 最多段数 | 1200 / 2 |
| 每会话注入配额 low/medium/high/critical | 1 / 2 / 3 / ∞ |
| 本地判别 命中阈值 / 弱信号阈值 | -1.0 / -2.5(打分 > 命中) |
| facts 曝光上限 / 装载 facts 预算 | 30 次 / 900 字(段内) |
| 教训升级 failure 步长 / 降级条件 | 每 +3 升一级(阈值 3,6,9…); 30 天零失败且 hit≥50 降一级 |
| 自动常驻: semantic failure≥1; hit failure≥2 且 hit/failure<10; 下常驻 30 天零失败且 hit<5 | 同左 |
| 死条归档: hit=0 且 age>30 天; 梳理间隔 7 天 | 同左 |
| 查重: 标题 Jaccard≥0.6; 24h 语义近义≥0.3; AGENTS 覆盖率≥0.8 | 同左 |
| handoff 总长 ≤400; 冒烟会话 <2 分钟过滤; 空闲刷新 ≥10 分钟; 同 cwd 取 3 条 | 同左 |
| 否决 veto 期 | 30 天 |
| 日记合并窗口 | 同会话 30min + 同项目 + 标题 Dice≥0.5 |
| 陈旧 active 降级 | 7 天无活动且非本会话接手 |
| 本地模型目录 | `~/.local/share/carliber-memory/models/bge-reranker-base` |

## 附录 B: 工具/命令文案核查清单
* `recall` 描述首句 = 「凡『上次/之前/说过/在哪/谁让你』类问题必须先调本工具, 禁止扫目录或翻会话目录。」
* `memorize-lesson` 描述含「过门禁即生效, 无需审批; 行为准则类自动常驻每轮」。
* 推送文案里不得出现 `l:` `f:` `d:` `p:` `T<数字>`; 不得出现「已处理 N 条」类统计数字。
* 硬闸文案:`[教训硬闸] <标题>\n<advice>\n认为是误拦请一句话说明, 系统会记下并撤下这条规则`。

## 附录 C: 事件类型清单
`record.created` · `record.status` · `record.counter` · `record.promoted` · `record.resident_on` · `record.resident_off` · `record.merged` · `record.vetoed` · `record.reverted` · `gate.rejected` · `action.created` · `handoff.settled` · `sweep.done` · `revert.done` · `schema.migrated`
