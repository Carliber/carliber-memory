# 项目-任务两层架构 + 自动归类 — 重设计 (T213)

> 状态: **草稿待拍板**。实施前不动代码。本文只讲要改成什么, 现状证据见 §0。

## §0 现状问题 (实测 `~/.local/state/carliber-memory/tasks.db`, 210 任务)

| # | 问题 | 证据 |
|---|---|---|
| P1 | 项目身份 = `basename(cwd)` (`index.ts:197`, `task.ts openLedger`) | cwd=`~` 落成 slug `tongxl` 挂 **42 条**, 第二大"项目"; 13 条 Windows 路径壳 0 任务 |
| P2 | 会话↔项目 1:1 绑死 | 一个会话只能看/做一个项目的任务; `projectId` 模块级单例 |
| P3 | 日记按 slug 存, 无项目归属判断 | `diary.scope` = cwd 名; 非 git 目录(`~/work`, `~`)的流水归"项目" |
| P4 | 日记=追加流水, 不可改不可并 | 同一工作单元双条(T210 归档 1 条 + 手写 1 条, ts 相同); 无 update/merge |
| P5 | 工作项目(公司)无工作日志 | 周报/月报靠 `/memory diary` 流水凑, 无"工时/日期/项目"结构 |

## §1 新模型

```
projects (注册表)  ──1:n──  tasks ──n:m──  sessions (接手流水, 仅"谁做过")
     │
     └──1:n── diary (工作单元条目, 可改可并)
```

**项目 = 注册表里的一个条目, 不是目录。** 识别靠三样: `name`(唯一) / `aliases` / `description`。`cwd` 只是**线索之一**, 不是键。

### projects 表 (tasks.db)

| 列 | 含义 |
|---|---|
| `id` | 主键 |
| `name` | 唯一短名 (= 旧 slug, 兼容) |
| `aliases` | JSON 数组, 别名/旧名/路径片段, 如 `["列检", "zhpt"]` |
| `description` | 一句话做什么的, 自动归类的语义依据 |
| `paths` | JSON 数组, 已知路径前缀 (git 根/常用目录), 强线索 |
| `kind` | `work`(公司) / `personal` / `infra`(工具链/技能/pi 配置) / `misc` |
| `cwd`, `created_at`, `last_active_at` | 保留, `cwd` 降级为"最近一次活动目录" |

### 时间列约定 (全部表)

每张带时间的表**同时存两列**: `ts`(UTC ISO, 排序/区间用) + `local_date`(`YYYY-MM-DD`, Asia/Shanghai, **日/周/月归档与展示只用这列**)。`local_date` 由 `now()` 同一次调用产出, 不允许从 `ts` 二次换算。根因: UTC `Z` 时间戳在 00:00–08:00 CST 窗口被读成前一天(实测 2026-12-07)。

### 任务归属

- `tasks.project_id` 不变 (两层架构: 项目→任务, 已是对的)
- `task_sessions` 不变 (任务记哪些会话做过)
- **去掉**: `sessions.project_id` 的强绑定语义 — 会话不属于项目, 会话只是"一段时间", 期间可碰任意项目。`sessions` 表保留做会话结账/摘要, `project_id` 列改为可空(迁移置 NULL, 兼容期后删)

## §2 自动归类 (核心)

### 输入线索 (按权重)

1. **显式**: `task add(..., project="xxx")` — 100% 采用
2. **路径**: cwd 命中某项目 `paths` 前缀 → 该项目; 否则 cwd 向上找 git 根, 根目录名匹配 name/alias
3. **语义**: 任务 title+goal 与各项目 name+aliases+description 做关键词/bigram 打分, top1 且 ≥ 阈值 → 归它
4. **兜底**: 都不中 → `kind=infra` 若线索是工具链关键词, 否则 **无项目**(`project_id` 可空)

`project_id` **可空** — "简单任务不值得记录台账"的那类直接不建任务只记日记; 但也允许建无项目任务(如"导入 ssh config 到 Motty"这种)。

### 实现位置

新建 `classify.ts` (~120 行): `classifyProject(cwd, title, goal, explicit?) → { projectId | null, reason, confidence }`。`task.ts actAdd` 调它, 返回文本带 `→ 项目 X (路径/语义 0.8)`, 归错了用户一句话改(`task move`)。

**不做 LLM 归类** — advisor 拨号已有, 但归类是每条任务都要跑的高频路径, 走本地打分。置信度 < 0.6 时注入段提示"请确认归属", 不猜。

## §3 会话多项目

- 去掉模块级 `projectId` 单例 → `curProjectId: number | null` 仅作**默认值**(当前 cwd 推的)
- `task list` 默认列**全部项目**未归档任务, 按项目分组; `task list --project x` 过滤
- `task continue/step/done/cancel` 按 `id` 全局寻址, 不再校验"属于当前项目"
- 注入段 `<task-ledger>` 列: 本会话接手的任务(跨项目) + 各项目进行中一行 + cwd 默认项目的排队
- widget: 本会话接手的任务列表, 不再按项目

## §4 日记重做

### 语义变化

| 旧 | 新 |
|---|---|
| 任务归档追加 1 条 + 手写再加 1 条 | **一个工作单元 = 一条**, 多次动作更新同一条 |
| 只有 scope+title+outcome | 加 `project_id`(可空) `kind`(task/manual) `local_date` `minutes`(可选工时) `updated_at` |
| 不可改 | `diary` 工具支持 `action: add\|update\|merge` |
| 展示 `ts.slice(5,16)` 带 UTC | 展示一律 `local_date + 本地 HH:mm`, **UTC 原始值不出现在给人看的文本** |

### 写入规则

- **干活即记**: 任务 add/step/done/cancel、diary 工具、`/memory diary add` 都是写入口
- **合并**: 同 `task_id` 或同会话 30 分钟内同项目且标题 bigram 相似 ≥0.5 → 更新那条(追加 outcome/延长 minutes), 不新建
- **装载段**: 近 3 天 = `local_date >= today-3`, 按 `local_date` 分组再按项目分组展示, 不再是平铺流水

### 工作日志 (work 项目)

- `projects.kind='work'` 的 diary 条目 = 工作日志原料, `/memory log [--since N] [--project x]` 按日期×项目输出, 格式直接喂 work-log 技能
- 每条 diary 对 work 项目多一个字段 `log_text`(给人看的完整一句话, 可与 title 不同; 默认=title)
- 周报/月报生成走现有 work-log 技能, 数据源换成本表 — 不另建日志系统

## §5 迁移 (幂等, 备份先行)

1. 备份 `tasks.db` + `facts.db`(diary 在 facts.db)
2. `projects` 加列 aliases/description/paths/kind
3. 现有 slug → name; `paths` 回填: `work/project/*`→work 类, `personal-project/*`→personal 类
4. **删除 13 条 Windows 路径壳项目** (0 任务, 已授权)
5. **`tongxl` 42 条 → classify 自动分拣** (已授权): 置信 ≥0.6 归入目标项目; 低于则 `project_id=NULL`(无项目, 允许); 完成后输出分拣清单(id/标题/去向/置信)写入 `docs/T213-triage.md` 供核对, 分错的用 `task move` 改
6. `tasks.project_id` 允许 NULL (SQLite 需重建表: 新表→拷→改名, 事务内)
7. diary 加列 + 回填 `project_id` (scope→name 匹配, 不中→NULL) + 回填 `local_date` (`ts` +8h, **仅迁移这一次**, 之后由写入侧直出)

## §6 改动清单

| 文件 | 改动 | 量级 |
|---|---|---|
| `classify.ts` (新) | 路径/语义打分归类 | ~120 |
| `task.ts` | projects 表迁移; 去 projectId 单例; actAdd 调 classify; 全局 id 寻址; `task move`; list 跨项目 | 大改 |
| `index.ts` | session_start 不设 slug; diary 工具加 action; 注入段跨项目 | 中改 |
| `db.ts` | diary 表加列+merge 逻辑; `diaryForLoad` 按项目分组 | 中改 |
| `commands.ts` | `/memory project add/alias/describe`; `/memory log` | 小改 |
| `test.mjs` | classify 打分/合并/迁移 用例 | +60 行 |
| `DESIGN.md` | §台账 章节重写 | 文档 |

`advisor.ts/detector.ts` 不动。`retain` 的 `scope` 暂仍用 slug(name), 后续可切 projectId — 本轮不扩。

## §7 已拍板 (2026-12-07)

1. `tongxl` 42 条 → **classify 自动分拣**, 低置信挂 NULL/无项目 ✓
2. 13 条 Windows 壳项目 → **删** ✓
3. diary 加 `minutes` → **加**, 可选填 ✓
4. 时间混乱 → 三道修法见 §1 "时间列约定" + §4 展示规则 ✓
