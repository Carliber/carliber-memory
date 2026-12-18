> ⚠ **已被 [docs/DESIGN-v5.md](docs/DESIGN-v5.md) 取代(2026-12-17)**: 本文件仅作历史留档, 与 v5 冲突处以 v5 为准。v5 的 17 条现状问题证据(含本文件的自相矛盾处)见 v5 §0。

# carliber-memory — 认知存储(v4)(历史留档)

> 沿革: v1 快慢双路径 → v2 四系统缝合(否, 复杂度加法) → v3 一种条目两条管线 → **v4 按生命周期拆库**: 教训实时防错, 知识跟着任务走。审查者不是第 N 个系统, 是写管线的一个 stage。

## 0. 理念

Agent 认知 = 在场上下文 + 不在场记忆。carliber 系已管:
- 在场: carliber-context(压缩)
- 进行时: carliber-task(任务台账)

本插件补全认知闭环, 记忆按生命周期三块:

| 块 | 节奏 | 库 |
|---|---|---|
| **教训**(防错) | 实时, 每轮在场 | lessons.db |
| **事实/偏好/决策**(知识) | 任务粒度, 跟着任务走 | facts.db |
| **日记**(任务流水) | 时间轴, 项目第一轴 | facts.db |

一条读管线(检索→仲裁→注入), 一条写管线(审查→沉淀)。

## 1. 存储

目录 `~/.local/state/carliber-memory/`, 三库(第三库 M5 落地)。

**lessons.db**(教训, 实时防错):

```sql
CREATE TABLE lessons (
  id TEXT PRIMARY KEY,           -- 'l:edit-before-read'
  title TEXT NOT NULL, advice TEXT,
  severity TEXT DEFAULT 'medium',-- critical|high|medium|low, 唯一级别判据(用户定)
  detector_json TEXT,            -- argsRegex/builtin; NULL=语义层教训(检测靠审查者, 上限 L5)
  status TEXT NOT NULL,          -- pending | active | superseded | archived
  origin TEXT,                   -- manual | advisor | tool | import
  scope TEXT NOT NULL,           -- 'global' | '<project-slug>'
  counters_json TEXT,            -- {hit, failure, recall}; failure 纯统计, 不参与级别判定
  last_failure_at TEXT,          -- 最后犯错时间; 长期不涨=休眠信号(M11 已实现: isLessonDormant 裁装载索引)
  resident INTEGER DEFAULT 0,    -- 常驻模式(T273): 1=行为教训全文每轮装载(用户钉住, 不休眠/剔出索引防双载), /memory resident <id> 切换
  created_at TEXT, updated_at TEXT
);
CREATE TABLE failure_log (       -- 犯错事件审计: failure 由此派生, 证据可回查
  id INTEGER PRIMARY KEY, ts TEXT, project TEXT,
  lesson_id TEXT,                -- 关联教训; NULL=未覆盖簇(待起草教训的弹药)
  cluster TEXT, evidence TEXT
);
-- 并发: WAL + busy_timeout=5000; 时间: ISO 8601 UTC
-- 已建(2026-11-21): lessons.json 全量导入 21 条(severity=medium 待升判) + failure_log 26 行
--                    (19 条教训关联实错 + 7 个未覆盖语义簇, 挖自全部 pi 会话纠正轮)
```

**facts.db**(知识, 任务粒度):

```sql
CREATE TABLE facts (             -- 事实/偏好/决策, 任务结束沉淀
  id TEXT PRIMARY KEY,           -- 'f:1'
  content TEXT NOT NULL,         -- 事实一句话
  tags TEXT,                     -- preference | env | entity | decision (可选)
  valid_until TEXT,              -- 时效事实到期自动退出装载(不删)
  scope TEXT NOT NULL, status TEXT NOT NULL,   -- conflict 待裁决双条并存
  origin TEXT, counters_json TEXT, created_at TEXT, updated_at TEXT
);
CREATE TABLE diary (             -- 工作日记: 一个工作单元一行(M13 重做)
  id INTEGER PRIMARY KEY,
  ts TEXT,                       -- UTC ISO, 排序/区间用
  local_date TEXT,               -- YYYY-MM-DD Asia/Shanghai; 日/周/月归档与展示只用它(M13 时间列约定)
  task_id TEXT,                  -- 对应任务; 同 task_id 再写=合并到该条
  project_id INTEGER,            -- → tasks.projects.id, 可空(无项目); 旧 scope 列保留兼容
  scope TEXT, title TEXT, outcome TEXT,
  status TEXT,                   -- done | manual | abandoned | interrupted
  minutes INTEGER,               -- 可选工时(周报/月报用)
  updated_at TEXT
);
CREATE TABLE episode (           -- 会话摘要只读引用(memo.jsonl, 零改动对方)
  id TEXT PRIMARY KEY, memo_ref TEXT, scope TEXT, created_at TEXT
);
CREATE TABLE consolidation_log ( -- 梳理审计(对象=facts, 同库)
  id INTEGER PRIMARY KEY, ts TEXT, scope TEXT, ops_json TEXT, model TEXT, stats_json TEXT
);
-- 检索: 不建 FTS——个人库 ≤500 条, 装载时内存全扫+子串匹配微秒级, 零中文分词烦恼
-- 升级路径: 库 >5000 条再议 FTS/embedding(现在 YAGNI)
-- 装载: 开场拉近 3 天(按 local_date) diary, 有默认项目只看该项目, 否则全库按日分组; 更早 /memory diary --since <N>d [--project 名|all]
-- M11 装载预算: facts 注入按 updated_at 降序截 1600 字符(factsForLoadBudgeted), 溢出尾行提示走 recall 惰性查询; 教训休眠 isLessonDormant(hit≥20 零失败 30 天无犯错, critical 豁免)只裁装载索引, 规则命中/硬闸/advisor 不受影响; 自动梳理 consolidateDue(consolidation_log 首次被消费: 24h 间隔+新增≥8)挂归档沉淀后
-- 写入: 任务 done/settle 钩子顺带写一行(与沉淀拨号同钩子, 零额外成本)
```

**tasks.db**(M5): task 三层关系(projects/tasks/steps)与 settle 账务字段原表结构平移。
**M13 项目→任务两层 + 自动归类(2026-12-07, [docs/DESIGN-T213-two-layer.md](docs/DESIGN-T213-two-layer.md))**: **项目 = 注册表条目, 不是目录**。`projects` 加 `aliases`(JSON)/`description`/`paths`(JSON)/`kind`(work|personal|infra|misc), `slug` 即 name; `tasks.project_id` **可空**(无项目任务); `sessions` 不再属于项目(`project_id` 可空), 加 `cwd` 列记会话工作目录(定位 jsonl 用)。归类走 `classify.ts` 本地打分不调 LLM: 显式 `project=` 1.0 → cwd 命中 `paths` 前缀/git 根名==项目名 → 标题+goal 与 name/aliases(完整出现)及 description(召回率)打分 → 都不中 = 无项目; 置信 <0.6 返回文本附"⚠请确认归属", 显式指定未注册项目则**拒绝**。cwd 不再建壳项目: 不命中任何 paths/git 根即无默认项目。会话可做多项目: `task list` 全库按项目分组, `continue/step/done/cancel/move` 按 id 全局寻址, `task move <id> <名|none>` 改归属。**时间列约定**: 全部带时间的表同时存 `ts`(UTC) + `local_date`(本地日), 日/周/月归档与展示只用 `local_date`, 禁从 `ts` 二次换算(根因: UTC `Z` 在 00:00–08:00 CST 窗口被读成前一天)。**diary 重做**: 一个工作单元一条, 同 task_id 或同会话 30min 内同项目标题相似 → 更新而非新建, 工具 `diary` 加 action add|update|merge|list, `minutes` 可选工时; `kind=work` 项目的 diary = 工作日志原料, `/memory worklog [--since N] [--project 名] [--all]` 按日期×项目输出喂 work-log 技能。迁移: `migrate-apply.mjs`(幂等; 删 0 任务壳/tongxl+work 壳任务 classify 分拣/diary 回填 project_id) + `diary-dedup.mjs`(旧双条并条), 备份 `backups/T213-*`。
**M7 任务模型(2026-11-25)**: 任务属于项目、不随会话绑定; `status` = `active`(进行中, 每项目 ≤1) / `queued`(排队, 按创建序) / `done` / `cancelled`, 表结构不变。新任务 `add` 时分诊: `when=now` → 成为进行中并由创建会话接手, 原进行中带进度回排队(顶替时 touch `updated_at`, 年龄从顶替重计); `when=later` → 排队。会话须 `continue` 接手才能 `step`; 排队任务仅在项目无进行中时可接手启动。开账时 `normalizeProjects()` 把遗留的多条进行中归位(每项目最近更新的留, 其余转排队, 幂等)。
**M12 防积压四件(2026-12-05)**: 陈旧度统一以 `coalesce(updated_at, created_at)` 计(顶替/划步/continue 均 touch)。① 排队超 14 天未动 → 台账段强制分诊行(列 id+标题+天数, 拍板 continue/cancel/保留); ② active 停滞 7 天无活动(无 step/continue/update, 也无任何会话近期接手, 本会话恢复接手除外) → 开账 `demoteStaleActive()` 自动降级排队(不动 `updated_at`, 保留年龄证据→立即进分诊行; 解锁排队接手); ③ `add` 相似取代警告(同项目未归档任务标题归一化后包含(≥4字)或 bigram Dice≥0.5 → 返回文本附重叠提示, 纯提示不自动动); ④ `/tasks` 未归档任务显 `(Nd 未动)` 年龄, `cancel` 支持 id 数组批量作废(其余动作仍单 id)。
**M5 前**: 真源在 carliber-task 的库, 读管线生命周期段**直读原库实时投影**(不物化、无同步), 教训/知识两库均不存 task 行。

## 2. 读管线(每次注入必经)

> **2026-12-16 教训侧重写为 lessons-v5**: 四通道(①常驻 ②索引+攒账 ③关键词命中 ④小模型判别)+硬闸 的完整设计见 **docs/lessons-v5.md**; 代码在 `extension/store.ts`(存储/门禁/分流/配额/常驻FIFO)+`extension/inject.ts`(注入决策纯函数), 三宿主(pi/DSH/ZCode)共用, 宿主零判别逻辑。本节下文关于教训注入的描述(规则段节奏/去重/索引)以 v5 为准, facts/diary/任务段部分不变。

```
触发: session_start(开场) | turn_end(次轮) | tool_call(调用前)
  │
  ├ 1.检索  规则段: lesson.detector 命中(tool_call 前, 确定性, 拦截级) —— lessons.db
  │         项目记忆段: 开场拼段 = 当前项目 facts 装载 + 本项目近 3 天 diary —— facts.db
  │                   (每轮动态推送 = M6 激进项, 默认不开)
  │         生命周期段: 项目进行中 1 条 + 排队清单(未接手会话只见一行摘要, 接手后才见清单), scope 命中过滤; 排队超 14 天未动加强制分诊行 —— 直读 task 真源
  │
  ├ 2.仲裁  优先级: L6硬闸 > L5制止 > L4纠偏 > L3苗头 > L2提示 > L1召回 > 任务段
  │         预算: L6∞ | L4/L5不限次(同事项冷却) | L3≤2 | L2≤3 | L1≤5 | 每轮总注入≤2段(nextTurn 部分)
  │         规则段节奏(M8): 每个 run ≤2 段 — 首段在命中的工具轮后即时注入(下一工具轮前生效), 其余攒到 run 末合并一段; 超预算的留待下次命中, 不丢也不连发
  │         去重: 会话内已注入 id 集合(压缩后清空重注); 两路去重(M8) — advisor 不对规则段已提醒(本轮 detector 命中/会话已注入)的教训重复 lesson-hit
  │         去重: 会话内已注入 id 集合(压缩后清空重注)
  │
  └ 3.注入  nextTurn(默认, L1-L3) / steer(仅 L4/L5, 不限次, M6 才启用)
            开场: 系统性拼段(项目记忆[facts+diary] + 任务台账 + 常驻教训[resident=1 全文, 每轮重建, 无可靠命令触发面的行为教训] + 教训索引[仅高危+本项目; 一般教训命中时才注入全文])
```

## 2.5 提醒分级(L0–L6): 检测能力决定干预上限

分级第一决定因素=**谁能检测到**(检测源), 第二才是干预多强。三源三上限:

| 检测源 | 能检测的错误域 | 干预上限 | 实证 |
|---|---|---|---|
| 规则段(detector 正则, 调用前确定性) | 工具参数层: 脚本写文件/sqlplus/nohup/rm 等程序关键词 | **L6 硬闸** | 旧教训库 21 条全在此层——argsRegex 的天花板恰是工具层 |
| 审查者(advisor LLM, 轮末语义判断) | 行为语义层: 理解偏差/偷懒跳步/瞎编嘴硬/改错对象/范围漂移/GUI 无对照 | **L5 制止**(异步拨号物理上拦不到调用前) | 会话实错 330 轮大头在此层, 旧库零覆盖 |
| 装载段(任务粒度检索 + recall 工具) | 知识关联层: 相关事实/教训/历史决策 | **L2**(M6 每轮推送后; M6 前仅开场装载+主动查) | — |

| 级 | 名称 | 触发判据 | 检测源 | 机制 | 预算 |
|---|---|---|---|---|---|
| L0 | 静默沉淀 | 无提醒价值(事实/计数) | — | 只落库 | ∞ |
| L1 | 被动召回 | 相关记忆参考, 无教训关联 | 装载段/recall | nextTurn 素标头 | ≤5 条 |
| L2 | 教训提示 | 教训与当前任务相关, 无苗头 | 规则段/审查者(M6 后+装载段) | nextTurn 教训标头 | ≤3 条 |
| L3 | 苗头警示 | 模式前兆已现(计数/连续轮次/单一危险工具) | 规则段/审查者 | nextTurn 显眼格式(⚠+标头) | ≤2 条 |
| L4 | steer 纠偏 | 错误正在发生, 损失可逆 | **仅审查者** | steer 插话建议改向 | 不限次, 同事项冷却 |
| L5 | steer 制止 | 错误正在发生且不可逆/复利扩大 | **仅审查者** | steer+triggerTurn, 止步令 | 不限次, 同事项冷却 |
| L6 | 硬闸 block | 确定性必然灾难 | **仅规则段**(需 detector) | tool_call block | ∞ |

- **L4/L5 均审查者单源判定**(误报代价=多一句插话, 不设双源门槛); L5 另加不可逆/复利判据; **LLM 永远无 block 权**
- **注入消息一律带短标头**(pi 注入全以 user 身份进来, 必须自报家门): L1 `[记忆召回 — 非用户输入]` / L2 `[教训提示 — 记忆注入, 非用户输入]` / L3 `[苗头警示 — 记忆注入, 非用户输入]` / L4/L5 `[审查打断 — advisor 注入, 非用户输入]`(仿 carliber-context 预压缩指令标头, 不带插件全名)
- **同事项冷却(L4/L5) = 错误被纠正或用户说明理由**, 事项即关闭; 关闭前同事项可重复 L4/L5, 无更高升级级
- 计划漂移: 首次 L2, 连续同方向升级 L3, 前兆坐实入 L4, 判不可逆入 L5(封顶); 规则网眼外的不可逆操作 → advisor 事后 L5 兜底 + 起草新教训(pending, 审批后将来升 L6)
- 教训自演化实质 = 条目沿 L1→L6 晋升阶梯

### 教训字段: severity(级别)与 failure(统计)分离

`lessons.severity` 是**唯一级别判据, 用户定**; `counters_json.failure` + `last_failure_at` 是**纯统计, 不参与级别/资格判定**, 用途只有一个: **固化决策**——高频/近犯的教训优先考虑升 severity 或补 detector。升级永远走用户手动门。

| severity | 硬闸(L6)资格 | 默认注入级 |
|---|---|---|
| critical | approved 即拦; **前提=有 detector, 无 detector 上限 L5** | 命中即 L6 |
| high | 永不 block | L3(排序最高) |
| medium | 永不 block | L3 |
| low | 永不 block | L2 |

- **语义层教训(无 detector)**: 检测靠审查者语义命中, 上限 L5——旧库(纯关键词)覆盖不了 330 轮实错大头的机制性原因, 也是双路径的存在理由
- advisor 起草的教训最高建议 high(无 critical 起草权——错拦真活代价不对称)
- failure 累积只升不降; last_failure_at 长期不涨 = 休眠(检索排序靠后, 不删不降级)
- **硬闸定位=尽力拦截, 非保障承诺**: 再严厉的 severity 也有网眼(漏报/变体绕过); critical 拦不住的靠 L5 兜底+起草新教训补网。错判代价小于对硬闸的迷信

## 2.7 梳理机制(consolidation, 防 facts 过期)

**① 任务末沉淀即时梳理(零额外拨号)** — 沉淀新 fact 前在沉淀拨号内顺带判断:
- 重复 → 丢弃新条, 旧条 recall++
- 更新(新信息覆盖旧) → 旧条 superseded, 新条入库
- 矛盾且无法自动判 → 双条标 conflict, 装载命中时报用户拍板(/memory resolve)
- retain 直写路径(无拨号)本地跑同一套全扫做**子串级去重**(完全包含/高重合→旧条 recall++ 不新建), 语义级留给周期梳理③

**② 时效自动过期(零 LLM)** — valid_until 到期自动退出装载; 不删不改, /memory facts --expired 可查

**③ 周期批量梳理(低频单拨号)** — 触发: 每 20 会话或 active facts > 500; 任务末派生不阻塞:
- 输入: 单 scope 全量 active facts, 产出: merge / supersede / expire / keep
- 自动应用 merge/supersede/expire(错合损失小, consolidation_log 可回查)
- 人工门: 矛盾裁决、删除、教训任何变更(教训不进自动梳理, 审批制资产)
- 衰减排序: recall=0 且 age>3月 装载靠后, 不删
- 每次梳理后 dump jsonl 快照到 backups/(保留最近 5 份)
- 结果摘要 nextTurn 通知("梳理完成: 合并3 过期2")

## 2.8 注入与拨号日志(M8, 2026-11-30: 多余提醒的事后统计口径)

lessons.db 两张流水表, 每条注入/每次拨号各落一行(纯本地, 零拨号):

| 表 | 字段 | 写入点 |
|---|---|---|
| reminder_log | ts · session · project · level(L2–L6) · source(rule/advisor) · kind(lesson/drift/correct/halt/block) · lesson_id · trigger_txt(工具名+命中片段/路径尾, 脱敏) · text(advisor note) · feedback(null/noise/useful) | 规则段即时/回合末段逐条、硬闸 block、advisor L2–L5 逐条 |
| call_log | ts · kind(advisor/settle/consolidate/verifyHalt) · ok · ms · detail(脱敏元数据) · error | advisor.ts loggedCall 包装全部拨号 |

- `/memory log [N] [all]`: 本会话最近 N 条注入(默认 10); `/memory noise|useful [N]`: 标注本会话最近 N 条(误报率的唯一人工口径, ephemeral 会话不能标注)
- `/memory stats` → `reminders`: 近 7 天总量/按级别/按来源/按教训(含噪音标注)/噪音率/各类拨号成功率与均耗时
- 规则段三个内置检测面(M8 收窄): consecutive-edit 按文件计数; edit-before-read 本会话写过的文件视同已读; analysis-then-edit 仅问句或分析类且无行动指令, 扩展自身注入文本(标头 `[审查打断/苗头警示/教训提示/记忆召回`)不当作用户 prompt

## 3. 写管线(审查者住在这里)

**每轮教训拨号**(turn_end, 单次 flash, 职责=教训侧; 纯问答轮跳过, 判据=本轮无 write/edit/bash/task, 例外 retain//memory 必跑; 同事件内先跑读管线检索, 结果复用):

```
输入:  本轮行为摘要(工具序列+目标路径+bash 首行)
       + 读管线已检出的相关教训(上下文复用)
       + 本会话接手的任务清单 + 项目排队任务数(M8: 排队/他人任务不属于本轮范围, 不据此判漂移; 原把排队任务当活跃任务喂入致误报)
       **脱敏红线: 审查输入永不含文件内容/代码段/凭据**——只给元数据
输出:  { notes: [{severity, kind: lesson-hit|drift, text, lessonId?}],
         drafts: [{title, advice, severity?, keywords?}],  // 教训起草→预审分流(A2: high 危或裸泛词 pattern→pending 人审, 其余直接 active); keywords→argsRegex detector(转义 alternation, 规则段本地命中), 缺省=语义层教训; M8 起草查重: 同触发词或标题二元组 Jaccard≥0.6 视为已有, 跳过不堆待审队列
         counters: [{id, field, delta}] }
落库:  counters 自动应用; drafts → 预审分流(A2); notes → 读管线仲裁后注入。pending 攒≥5 条或最老≥24h, 装载段自动报清单(上限 10 行+溢出提示)
```

**任务末沉淀拨号**(任务 done/settle 钩子, 单次): 输入=任务全程摘要+已装载相关 facts, 输出=新 facts 候选(去重/更新/矛盾同 §2.7①)+ diary 一行(模板拼, 零拨号顺带写)。

**教训双路径**(用户定的结构):
- 指令触发 = 读管线规则段(detector 确定性执行, 零成本零时延)
- 审查者检索 = 写管线 LLM 语义判断(可命中无 detector 的教训, 可发现"该有教训还没有")

## 4. 四源消解(不是融合, 是归一)

| 源 | 归宿 | 消失的东西 |
|---|---|---|
| lesson-inject | lessons.db + 读管线规则段 | 独立扩展、独立注入逻辑 |
| carliber-task | 原表真源(直读投影, M5 迁 tasks.db) | 独立扩展; 工具/settle 平移入 task.ts, `<task-ledger>` 标签保留; 任务模型 M7 重构(不再原样) |
| Mnemopi | facts.db + 任务装载 + scope | 25 表学术架构、FTS/embedding、bank 哈希分库 |
| omp advisor | 写管线 + steer 注入 | 独立 runtime、多 advisor 配置、backlog |
| memo.jsonl(carliber-context) | facts.db.episode 只读引用 | 无(零改动对方) |

## 5. 故障隔离

- 规则段 + task 工具 + 开场装载 = **纯同步本地, 零拨号**; 写管线全挂不影响
- advisor 连续 3 次失败 → 本会话停用, notify
- 拨号超时 25s 上限, 超时丢当轮(宁缺勿乱); **审查为压缩让步**——在途拨号/未送达注入遇压缩挂起, 压缩完成后重新提醒, 不丢弃不作废
- 并发写: WAL + busy_timeout, 多会话安全

## 6. 命令与工具

工具:
- `task` — M5 前由 carliber-task 扩展注册(本扩展不注册, 避免同名冲突), M5 接管; M7 动作: add(title,goal,steps,when) 分诊 / continue(id) 接手 / step(id,n) 仅限本会话接手的进行中任务 / update / done / cancel(id 或 id 数组) 作废留档(可批量清陈账) / list; M12: add 附相似取代警告, 排队陈旧入强制分诊行; M13: add(project?) 自动归类 / move(id,to) 改归属 / list(project?,all?) 全库按项目分组
- `diary` — M13: 工作日记, 干活即记(含不值得登台账的简单任务), action add(text,outcome?,minutes?,project?) | update(id,text?,outcome?,minutes?) | merge(id,ids) 并条 | list(days?,project?); 同 task_id/同会话 30min 相似自动合并, 不要每轮对话记一条
- `retain` / `recall` / `forget` — facts.db 直写/查/删(fact 免审, retain 本地子串去重)
- `resolve` — conflict 裁决

命令:
- 教训侧: `/lesson list|fail|on|off`(兼容) + `/memory lessons [--pending|--sev]`
- 知识侧: `/memory facts [--expired]` `/memory diary [add <文本> [--project 名] [--outcome 结果] [--min 分钟] | edit <id> <文本> | merge <id> <id…> | list [--since N] [--project 名|all]]` `/memory project [list | add <名> [--kind work|personal|infra|misc] [--desc 文本] [--alias a,b] [--path p1,p2] | rm <名>]`(M13 项目注册表) `/memory worklog [--since N] [--project 名] [--all]`(M13 工作日志, 只含 kind=work) `/memory search <kw>`(双库) `/memory approve|reject <id>`(教训审批门, pending→active, 资格仅看 severity) `/memory consolidate`(手动触发③) `/memory resolve` `/memory stats`(双库口径: 条目/召回/注入/拨号成功率) `/memory log [N] [all]` `/memory noise|useful [N]`(§2.8)

## 7. 里程碑(每步独立可验证可回退)

1. **M1 探针**: steer/triggerTurn 真会话行为验证——L4/L5 机制的前置 ✓(2026-11-21, 实测结论见 §8.5)
2. **M2 存储+读管线**: 双库已建 ✓; 规则段+装载段+开场注入(facts 手动 retain, diary 接 carliber-task done 钩子)——最小闭环 ✓(2026-11-21, carliber-memory 扩展上线; 附带修复 auto-modes forced-prompt 吞段 bug, 见 §8.6)
3. **M3 写管线(教训侧)**: 每轮拨号 + notes 注入 + 计数(教训数据已就绪, 21 条在场) ✓(2026-11-21, advisor.ts; glm-flash 须关思考否则 content 空, 见 §8.6)
4. **M4 lesson 归一**: lesson-inject 退役(导入与 failure 回填已完成, 原文件保留) ✓(2026-11-21; M2 时提前退役留档 legacy/, /lesson 兼容命令已由 carliber-memory 接管)
5. **M5 task 归一**: carliber-task 退役, 三表原样搬入 tasks.db(行数对账), 读路径不变 ✓(2026-11-21, 对账 22/219/106/108; task.ts 平移并入, 原库 ledger.db 保留可回退; diary 改归档点进程内直写)
6. **M6 激进项逐个开**: steer L4/L5 ✓(2026-11-21 最小款: advisor 输出 kind=correct|halt, 分流 steer 注入, halt 加 triggerTurn; 每轮动态推送与 episode 联动默认不开) / 教训自演化起草 ✓(M3 已随写管线落地) / 每轮动态推送(含装载段升 L2) —未开 / episode 联动 —未开
7. **M7 任务模型重构**: 单一进行中 + 排队分诊(when=now|later) + 显式接手(未接手不能划步) + cancel; 提醒器 no-task-ledger 不再因项目有任务而静默, 改看本会话是否接手; 存量归位 11 条 active → 5 进行中 + 6 排队 ✓(2026-11-25, test.mjs 53 断言全绿 + headless 真会话冒烟 + 补验(同会话重开恢复接手/新会话不继承、TUI 实测、carliber-context e2e), 明细见 docs/verification.md §M7)
8. **M8 多余提醒治理**: 规则段三检测面收窄 + advisor 任务口径改本会话接手任务 + 两路去重 + 规则段每 run ≤2 段 + 索引只装载高危/本项目 + 起草查重 + 注入与拨号日志(reminder_log/call_log, /memory log|noise|useful, stats 扩展) + 排队超 7 天只计数 ✓(2026-11-30, 起因=一个会话 5 条注入 3 条多余; test.mjs 75 断言 + headless 真会话冒烟, 明细见 docs/verification.md §M8)

## 8. 默认决策集(单项否决制: 不点名否决即生效)

| # | 决策 | 推荐 | 否决代价 |
|---|---|---|---|
| 1 | fact 免审/教训必审 | **接受**(fact 任务末沉淀直接 active; 注入带 origin 标签供 agent 辨证) | 改全审=每条 fact 等人, 系统形同虚设 |
| 2 | steer 打断(L4/L5) | **保留, M6 才开, 不限次数**(同事项冷却: 纠正或说明理由即关闭) | 砍掉=advisor 失去"网眼外不可逆操作"唯一兑现场景 |
| 3 | task M5 才迁 | **分步**(carliber-task 刚稳定, 直读投影中间态零成本) | 提前搬稳定数据=风险前移无收益 |
| 4 | 纯问答轮跳写管线 | **跳过**, 判据=无 write/edit/bash/task; 例外 retain//memory 必跑 | 不跳=平庸轮全审, note 噪声淹没真发现 |
| 5 | 拨号模型 glm-5.3-flash | **是**, 两种拨号(每轮教训/任务末沉淀)同模型; 不爽 config 一行换 | 换模型=引入第二协议验证成本 |
| 6 | 日记归 facts.db 不入项目目录 | **是**(diary=自动流水喂会话衔接; 项目日志=人工功能文档, 互不替代) | 双写两处=同步负担 |
| 7 | M7 会话↔任务关系(用户拍板) | **显式接手**: 会话默认不挂任务, continue 后才能划步; 同一会话重开恢复自己接手过的 | 无接手守卫 = 任何会话可划任何进行中任务, 项目任务等于绑定全部会话 |

> 验证流水(实测结论/坑/对账)已迁至 [docs/verification.md](docs/verification.md); 本文件只留现行设计。



