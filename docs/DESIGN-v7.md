# carliber-memory v7 — 设计

> 状态: 已实施(2026-12-18, T362): P0+P1 代码 + 三宿主 + 7 组测试 244 例全绿 + 真库数据修复 APPLY(备份 backups/v7-pre-20261218-090207); 真机 /reload 已核指纹 `carliber-memory v7.0.0 · 代码 b958b28` 且 carliber-prefetch 段实测注入生效; git 提交 238e91f(v6→v7)。前置: v6 已上线 1.5 天(指纹 2925ef0+ → fbed0f9 → 84c6dad)。
> 本文 = 全量取证(v6 代码 + memory.db + 342 个 pi 会话 jsonl + 项目变动) → 缺陷清单 → v7 重设计。
> 保留 v6 公理: 零远程模型 / 零 pending / 经验库无序 / 测试永不碰真库 / 单库事件源 / 三宿主只接线。

---

## 0. 判决(一页)

v6 骨架(纯函数内核 + records/events 单库 + 三宿主薄壳)成立, 不推翻。
但 1.5 天实测 + 全量会话取证暴露 **5 类 24 个缺陷**, 其中 4 个是「用户已经说过、系统还犯」的硬伤:

| # | 缺陷(一句话) | 类别 |
|---|---|---|
| P0-1 | 「项目台账」被 v6 设计整章丢掉: 无设计概念、无工具通道、无装载段、无 recall;老壳项目回归 | 设计缺口 |
| P0-2 | 用户随口一句被自动草拟成「纠正: <原话>」常驻教训(3 条 active), 用户 12-17 已明说过正则太宽, v6 仍在用 | 教训质量 |
| P0-3 | 装载段 4000 字符 12/12 v6 会话全部打满截断: 尾段「教训计数/推送」永远装不上; 450 字日记预算被 3 天前**别的项目**的日记占光 | 编译器 |
| P0-4 | 记忆靠 agent 自觉: 342 会话里 recall 只 81 次(37 会话); 137 个「用户纠正过」的会话里 65 个(47%)一次记忆工具都没用; 问「是什么架构」没人想起 recall(前两轮 glm 会话事故) | 召回缺位 |
| P1 | 交接产物路径被头部截断(`…project/…` 丢根)导致「DESIGN-v6 不在盘上」假缺席; sessions 300/342 覆盖(缺 42); artifacts 空 127 | 交接 |
| P1 | recall 五类不含「用户原话」与「项目台账」; 用户 5399 条消息里 314 条「要求」只能靠 agent 手动 retain 才留得下 | 检索 |
| P2 | 项目台账 name/last_active_at 字段没迁; 教训命中 636 次/91 会话需配额治理; 已有 3 条空泛教训常驻 | 数据 |

---

## 1. 取证总账(2026-12-18, 全部只读实测)

### 1.1 数据面(memory.db, 只读)
| 项 | 数 |
|---|---|
| records / events / sessions / gate_log / action_log | 1523 / 2626 / 300 / 25 / 11 |
| records by kind/status | diary 455 active; fact 373 active/54 archived/2 conflict/21 superseded; lesson 84 active/111 archived; note 9 active/33 archived; project 22; task 1 active/6 queued/328 done/24 cancelled |
| project 22 = v5 迁入 16(p:14–p:51) + **迁移脚本新建 6**(p:52–p:57, 12-17 04:42:45 同毫秒, `kind"misc", description:"", aliases:[]`) | p:52 `tongxl`→/Users/tongxl, p:53 `work`→/Users/tongxl/work, p:54–57 hmisService 等 |
| 教训 origin=correction | 5 条: 3 active(全是「按用户纠正执行: <原话>」空壳), 2 archived |
| gate_log 25 条 | 其中 16 条是同一句「纠正: 又reload了」反复被拒 |
| facts 有「纠正判定正则别用『又.{0,6}了』…」 | f:20261217044452-cy43 (12-17 04:44), **DESIGN-v6 §5.3 词表里仍含 `又.{0,6}了`** |
| 装载段(system prompt) | 189 会话有; v5 5 个, v6 12 个; **超预算截断 17 个会话**; v6 12/12 全部 3981 字符截断(尾段 [教训计数]/[推送] 从未装上) |
| 苗头警示注入 | 636 次 / 91 会话(11 月 193 次, 12 月 443 次) |

### 1.2 会话面(~/.pi/agent/sessions, 342 jsonl, 572MB, 37 个 cwd, 07-30 → 12-18)
| 项 | 数 |
|---|---|
| 会话文件 / 有 carliber-memory system 段 | 342 / 189 |
| 用过任意记忆工具(task/recall/retain/diary/memorize-lesson/context_note) | 129 / 342 (38%) |
| recall 总调用 / 用过 recall 的会话 | 81 / 37 |
| task 调用(done/step/…大頭) | 1984 |
| 有用户纠正特征消息的会话 / 条数 | 137 / 561(粗正则) |
| **有纠正且 0 次任何记忆工具** | **65 / 137 (47%)** |
| 用户消息(过滤注入后) / 「要求/偏好」类 | 5399 / 314 |
| agent 输出含「不存在/没找到/未找到」 | 526 条(含假缺席) |
| "Operation aborted" | 156 会话(含用户中断) |

### 1.3 项目面
- 项目注册表 22 条 vs 磁盘: ~/personal-project 12 家, ~/work/project 20+ 家; 多为 v6 前注册。
- v5→v6 迁移脚本 `scripts/migrate-v5-to-v6.mjs`: projects 16→16 + 6 legacy(由旧会话 scope cwd 证据自动建, 属 T213 曾专门消灭的「壳项目」病灶 P1)。
- v6 代码 **未提交**: git HEAD 仍在 2925ef0(v5), v6 改动全在工作区; docs/DESIGN-v6.md 未跟踪。
- `~/.pi/agent/extensions/carliber-memory` 是 symlink → `~/personal-project/carliber-memory/extension`(find 不跟 symlink → glm 假缺席根源)。

### 1.4 v6 会话实录(12-17 → 12-18, 14 会话)
- 12-17 04:13 用户: 「刚刚让 glm 重写了记忆系统，大d老师你来检查一下」→「要比旧的记忆系统好用 1000 倍」→「归档旧的代码，重写吧」。
- 12-17 04:46 用户纠正: 「我不是让你设计吗，你怎么开始写代码了」→ 被自动做成 `纠正: 我不是让你设计吗…` 教训(hit)。
- 12-17 06:43 用户: 「你为什么不搜索」→ 被做成常驻教训 `l:mxr7i58640v`(advice=原话复述), 至今每轮 hmisService 会话在场。
- 12-18 00:27(hmisService 会话): 用户告知项目中文名 → glm retain 一条 fact; 用户质问「你不改项目台账吗」; 用户问「重写之后的架构」→ glm ls/find 猜路, 未 recall, 断言「DESIGN-v6.md 不在盘上」; 用户中断(Operation aborted)。
- 12-18 08:34(本会话): 用户骂「妈的傻逼glm」→ **又被 auto 成常驻教训 l:mxs99phha0d**(本缺陷正在发生)。

### 1.5 用户原话锚点(逐条取自会话 jsonl, 作为 v7 验收原文)

| 日期 | 用户原话(节选) | 设计含义 |
|---|---|---|
| 11-02 | 「先在首页加一个台账,记录项目**正式名**,目录文件夹名,svn地址等等信息」 | 项目台账字段: 正式名/目录/paths 等 |
| 11-12 | 「增加项目台账,写项目名称和位置,**会话位置**等等 2. 在会话目录位置增加会话台账(哪个会话干了什么、起止时间) 3. 任务台账,随时更改,已完成任务归档」 | 三层台账 = 项目台账 ← 会话台账 + 任务台账 |
| 11-16 | 「**项目台账不自动调用,只告诉 ai 有这个东西,需要的时候去翻,日记也是一样,这两个是组合使用的**,方便我问昨天做了什么时不用全量查找会话」 | 装载段只提示存在(轻行); 不自动大段调用; 项目台账+日记组合回答「昨天做了什么」 |
| 11-16 | 「会话记录要保留,作为原始记录; 增加几层: 对话轮次日志、功能日志、项目整体记忆、项目注意事项、项目环境」 | 会话=原始记录; 其上分层 |
| 12-07 | 「你为什么不找源代码位置…**我不是说过让你建项目台账吗**」「为什么有这个插件之后我让你找什么东西还是需要翻会话记录 jsonl」 | 项目台账须带 paths(源目录); recall 后不需要再翻 jsonl |
| 12-17 | 「连带记忆系统也重新设计一下 允许你翻会话记录发现存在的问题」 | 本审计的授权 |
| 12-18 | 「我是说项目可能有多个名称」 | **项目名称是多值**: `names: string[]` 全部等权(中文名/简称/旧名/正式名), 不设唯一主名; 匹配/显示/recall 均用 names |
| 12-18 | 「项目台账-任务台账两层架构是我一开始的设计, 目的是为了解决 harness 按照 cwd 保存会话记录, 不能迅速便捷定位任务目标项目, 同一个会话可能有多个任务, 一个任务可能跨会话。所以我把记忆系统抛开会话, 只在任务中记录会话文件位置用来查找原始记录。**你有其他设计也可以达到相同目标也可以不用**」「能不能标记每一轮回答用的是哪个模型」 | 目标 = 迅速定位项目/任务(会话可多任务、任务可跨会话);「抛开会话」是手段之一(用户 12-18 后又纠正: 那是中间设计), 非铁律; §4.8 |

量化: 全量 342 jsonl → 用户消息 5412 条(去注入); 含要求/偏好词 302 条; 含「忘/说过/又/记忆系统/recall/台账/教训」抱怨类 111 条(其中「不是说过」「为什么不查会话」类 16 条直指记忆丢失/不检索)。

---

## 2. 缺陷清单(全量, 编号 + 证据)

### A. 项目台账(设计丢失)
- **D1** v5 DESIGN §3「索引层: 项目台账 → 会话台账 → 任务台账(用户 11-12/12-07 定义的心智模型)」在 v6 被删: `grep 项目台账|索引层 docs/DESIGN-v6.md` = 0 命中; 只剩 §4 作用域表 + §11.4 一行命令。
- **D2** 9 工具无 project 写通道(registry 仅 `/projects` 用户命令): 模型无法写项目 description/aliases/中文名。12-18 现场。
- **D3** 装载段无项目台账段: 模型在会话里看不到项目名/描述/别名(仅 facts 里偶有)。
- **D4** 迁移脚本回归 6 个壳项目(p:52 tongxl, p:53 work, p:54–57 misc 无描述), T213 病灶「cwd=~ 变项目」复活。
- **D5** v5 projects 的 name、last_active_at 字段未迁(recToProject 无); p:55 hmisService 至今 description:"" aliases:[]。

### B. 教训质量(自动起草垃圾 + 纠正正则过宽)
- **D6** 3 条 active correction 教训 advice =「按用户纠正执行: <原话>」零可执行性, 且 delivery=always 常驻: l:mxs99phha0d / l:mxr7i58640v / l:mxr3e90wkcq。
- **D7** 纠正信号词表含 `又.{0,6}了`/`为什么`(DESIGN-v6 §5.3): 用户 12-17 已指出(f:20261217044452-cy43)仍照用 → gate_log 25 中 16 条「纠正: 又reload了」; 12-18 00:34 又新增 l:mxs99phha0d。
- **D8** 兜底模板起草(§6.3)无质量门: advice=用户原话, 直接过门禁。
- **D9** 教训注入量: 636 次「苗头警示」/91 会话(同一会话单条教程最多 15 次); 常驻段被 1100 字预算+1 条垃圾挤占。
- **D10** gate_log 反复起草同一标题 10+ 次(虽然被拒, 说明起草入口每次用户消息都在触发)。

### C. 编译器 / 预算
- **D11** 装载段 4000 打满: v6 12/12 会话 3981 字符截断 → 尾段教训计数/推送永远不装(看不到系统动作)。
- **D12** diary 段(450字)跨项目污染: hmisService 会话里装 12-15 ct14/轮椅的日记(v5 之前有 `· 项目 xxx` 过滤, v5/v6 丢了)。
- **D13** 衔接段产物路径被头部截断(`…project/carliber-memory/docs/DESIGN-v6.md` 丢 `personal-` 前缀) → 不可用。
- **D14** 常驻教训渲染有多版本漂移(初版 v6 曾输出 `[教训 l:id]` + JSON 数组 advice; 现行已修 84c6dad)。

### D. 召回缺位(记忆靠自觉)
- **D15** recall 81 次/342 会话; 137 有纠正会话里 65 个 0 记忆工具; v6 14 会话里 8 个 0 recall。
- **D16** 「架构/重写后是什么样」这类问题不在 recall 触发词内(工具描述只写「上次/之前/说过/在哪/谁让你」); 且无人提醒。
- **D17** recall 五类无「用户原话」, 用户 5399 条消息/314 条要求只能靠 agent 手动 retain。
- **D18** recall 无「项目台账」类(查不到项目描述/别名)。
- **D19** 衔接条目相关性弱: 12-18 会话里最近衔接 3 条有「你知道马克思主义基本哲学原理吗」这种弱目标, 但产物含 DESIGN-v6.md 路径被截断。

### E. 交接 / 会话台账
- **D20** sessions 300 vs jsonl 342: 缺 42; handoff NULL 6; artifacts 空 127/300。
- **D21** handoff 「停在」文本带未截断乱码/长串; goal 常取首句含垃圾。

### F. 数据/治理
- **D22** 垃圾 lessons 3 active + 5 archived correction 未清。
- **D23** facts 373 active 中含过期/无主(如 p:19 138 条); 曝光/召回计数未治理。
- **D24** v6 代码未 commit(git HEAD 2925ef0 = v5); DESIGN-v6 untracked。
- **D25** 任务→会话文件位置断链: recall 任务行只有 `T<id> [项目] 状态 标题 + 目标`, 不给会话文件路径(用户 12-18「任务里记录会话文件位置用来查找原始记录」没兑现; task.session_keys 有数据, recall.ts 没用)。
- **D26** 会话仍是一级组织: 装载段「最近会话衔接(同 cwd)」+ scope 由会话 cwd 推 — 与 T213(12-07) 起确立的「项目→任务两层 + 会话不属于项目」(DESIGN-v5 §3.2) 相悖。
- **D27** 每轮 assistant 的 model/provider/usage 在 jsonl 里本来就有(实测 `message.role==assistant` 带 `model, provider, usage, stopReason, timestamp`), 但 v6 完全没采入记忆/索引(模型切换无痕)。

---

## 3. v7 目标(可测)

**对用户承诺(引自用户原话)**: 「好用 1000 倍」「完全理解我说的任何东西」「完全可以满足我要求」「用户零操作」「零远程模型」。

| # | 目标 | 指标(可断言) |
|---|---|---|
| G1 | 项目台账=一等公民 | 装载段必有当前项目行; project 工具可写; 22 项目 100% description/names, 0 壳项目 |
| G2 | 对话原文全量可搜 | 全量消息(脱敏)全进 messages 表; recall「对话原文」任意词一次命中 |
| G3 | 记忆主动到场 | 用户消息触发自动预取(命中即注入段); recall/自动预取覆盖 ≥80% 会话 |
| G4 | 教训零垃圾 | 门禁拒「纠正: 原话」形态; ≤1 轮 active 且 advice 可执行; 常驻无空壳 |
| G5 | 装载段永不截尾巴 | 12/12 场景 装载段含教训计数+推送行; 预算分配先保尾; diaries 只装本 scope |
| G6 | 假缺席可防 | 衔接段产物完整绝对路径; 教训覆盖 find symlink 场景; 「没找到」类结论强制点名验证 |
| G7 | 交接全覆盖 | sessions = 342/342; artifacts 非空率 ≥95% |
| G8 | 模型归属可辨 | 每轮 assistant 的 model/provider 入 messages; 任何一轮回答/任何 agent 写入记录能查到哪个模型 |

---

## 4. v7 设计

### 4.1 数据模型(增量, 不动 events 骨架)
- **新表 `messages` — 会话逐轮原文单表(取代旧稿 utterance records 与 turns)**: `id PK, session_key, seq, ts, local_date, role(user|assistant|model_change), text, model, provider, in_tokens, out_tokens, stop_reason`; `UNIQUE(session_key, seq)`; 索引 `(ts)` / `(role, local_date)` / `(model)`; `messages_fts` = FTS5 external-content(tokenize='trigram') 触发器同步。
  - 只存 user/assistant 文本(全量 342 会话实测: user 5576 条 + assistant 57307 条 = 5.3MB); tool_result 大块(572MB jsonl 的 99%)不入库。中文 ≥3 字走 trigram, 2 字回退 LIKE。
  - **每轮模型归属(用户 12-18 硬要求)**: assistant 行必须逐轮带 `model/provider/in_tokens/out_tokens/stop_reason`(jsonl message 自带); `model_change` 事件行也入表。目标 = 回看历史时能分清每轮/每件事是哪个模型做的(不把 glm 的认成自己的, 不把自己的当 glm 的)。
  - 增量: settle/session_end 从该会话 jsonl 抽取写入, `(session_key, seq)` 幂等去重; 342 会话一次性回填。
  - **不做「每会话一张表」**: SQLite 单表 6 万行毫秒级; 分表 = 表爆炸/schema 不可管/跨会话搜索要 union; 也不分月表(无分区, 索引即可)。
- `project` data 补回: `names: string[]`(全部名称/叫法, 见 §4.2), `description`, `paths`, `kind`, `cwd`, `last_active_at`。
- 无 schema 大迁移: `meta.schema_version = 7`, 幂等 ALTER。

### 4.2 项目台账回归(修 D1–D5, D25–D26)
0. **目标(用户原话 12-18)**: 解决 harness 按 cwd 存会话记录 → 不能迅速定位任务/项目; **一个会话可多个任务, 一个任务可跨会话**。用户说的「抛开会话、只在任务里记会话文件位置」是达到该目标的手段之一(原话: 「你有其他设计也可以达到相同目标也可以不用」; 12-18 后用户又明确: 那只是中间的一个设计)。
   - **v7 采用的手段**: 组织轴 = `项目 → 任务`; 会话表/handoff 保留作**原始记录层/证据**, 会话不属于项目; 任务上 `session_keys`(已有)→ 拼 jsonl 绝对路径, 用于回查原文。
   - 落实: task 行/recall 都输出「会话文件: <绝对路径>」; 衔接段改按「本项目任务」聚合(§4.7); 不新增以会话为键的新索引(messages 带 session_key 只为回源)。
1. **新工具 `project`**: `action: get(name?) | list | update(name, names?, description?, kind?) | add(name, names?,…) | rm`。
   描述: 「项目台账。用户告知项目名/中文名/描述时立即 update。」(不再只能靠用户敲 /projects)
   **names 多值(用户 12-18): `names: string[]` 装所有叫法(正式名/中文名/简称/旧名), 全部等权(不分主名/别名); update 传逗号分隔的 names 即全量替换, 各叫法都可用于匹配与展示。**
2. **装载段新增段**「[项目台账]」(预算 200, 位于常驻之后):
   `当前项目: hmisService [work] — 列检HMIS数据接口服务 (又名: 列检 / hmis) · 路径: /Users/tongxl/work/project/hmisService`
   未注册 cwd: `当前目录未注册项目 — 用户告知项目名后 project add/update`。
   附: 全量项目数行 `[项目台账] 共 22 个项目(完整 /projects)`。
   **用户规则(11-16): 台账不自动大段调用, 只告诉 ai 有这个东西, 需要时去翻(project get/recall)。**
   项目台账字段(按 11-02/11-16 原话 + 12-18 多名称澄清): `slug` / `names: string[]`(所有名称/叫法, 等权, 任意一个可匹配) / `description` / `paths`(源目录) / `repo`(svn/git 地址, 11-02) / `session_keys(相关会话位置)` / `kind` / `last_active_at`。
   - 11-16 四层里的「项目注意事项 / 项目环境」不另建表: 存 facts(scope=`p:<id>`), tags 分 `notes` / `env`;「功能日志」= diary 加 `kind=feature`。
3. **/projects 保留** 用户命令(list/add/rm), 与工具共享 upsertProject。
4. **规则**: 用户告知「项目中文名/简称/描述」→ agent 必调 project update(描述里写明字段)。
5. **迁移修复**(一次性, 需授权): p:52–57 壳项目: 删除空壳(tongxl/work/miracle9-demo-single 等 0 任务者), 有会话证据者补 description/names/kind; p:55 hmisService 补 `description:"列检HMIS数据接口服务"`, `names:["hmisService","列检HMIS数据接口服务","列检","hmis"]`; v5 aliases 字段全部并入 names。
6. v5 fields: name(默认=slug), last_active_at(更新时写).

### 4.3 用户语料 + 自动预取(修 D15–D18; 「完全理解我说的任何东西」)
1. **messages 全量**: 342 jsonl 一次性回填 + 增量(§4.1); 脱敏规则: 整行凭据剔除、短 ASCII 剔除、去注入段、去系统标头。
2. **recall 扩到 7 类**: 会话 / 任务 / 日记 / facts / 教训 / **项目** / **对话原文**。
   - 对话原文: `messages_fts` 查(中文 2 字回退 LIKE), 返回 `[YYYY-MM-DD #<seq> <model>] <摘要>… (会话文件: path)`。
   - 项目: 匹配 slug/names 任一/description → 返回一行。
3. **自动预取 prefetch(宿主事件层, 零模型)**:
   - 用户消息进入 → 提取关键词(去 stop 词; 取词长≥2 的中文 bigram / 英文 token) → 候选检索(records + messages_fts) → 命中条件(词面命中≥2 词 or 命中项目 names 任一/slug or 命中文件名) → 生成「[记忆预取 — 非用户输入]」段(≤600 字符, ≤3 条) 挂到本次 run 的系统段里。
   - 不依赖模型自觉; 豁免: 纯寒暄/单字/命令式动词句不打。
   - 与 recall 工具互补(工具仍在).
4. 工具描述补「architecture/设计/上次/之前/说过」也属于 recall 触发场景(示例改宽)。

### 4.4 教训生成 v7(修 D6–D10)
1. **删除兜底模板起草**(§6.3): 不再生成「纠正: <原话>」。纠正信号只注入一句「[纠正信号] 用户纠正了你, 若这是可长期执行的准则, 请调 memorize-lesson 起草(title 一句+可执行 advice)」; agent 不写则 no-op。
2. **纠正信号词表 v7**: 删除「又.{0,6}了」「为什么.{0,8}(翻|扫|搜|查)」中的宽泛项; 保留强否定词表 `你妈|傻逼|放屁|不是让你|谁让你|我不是说过|说了多少次|跟你说过|为什么还是|不对|你为什么不` 等;并加**双条件**: 命中词 AND (本轮有工具调用 OR 本轮有上条注入)。
3. **门禁加两条**:
   - advice 反原话: 与最近一条 user 消息规范化相似度 ≥0.6 → 拒(reason `advice 是用户原话复述`)。
   - title 禁 `纠正: ` 前缀(agent 起草被要求写可执行标题; 若 agent 未改直接被拒并回因)。
   - advice 需含可执行线索(≥1: 命令/path/「先…再…」/「禁」/「必须」等)。
4. **常驻门槛**: delivery=always 仅 ① origin=user ② 用户说「以后每次都提醒」 ③ origin=agent 且用户**明确**说过「记住/以后」; 不得由模板兜底自动常驻。
5. **清理**(需授权): forget 3 条 active「纠正: …」; 一并清 8 条 archived correction。
6. 配额: 每会话同条教训配额 low1/med2/high3 保留; 苗头警示段头 ≤ 200 字 → 只保留本 session 未注入过的。

### 4.5 编译器 v7(修 D11–D13)
预算表(v7):

| 序 | 段 | 预算 | 变化 |
|---|---|---|---|
| 0 | 指纹行 | 64 | 不变 |
| 1 | 常驻教训 | 900 | 1100→900 |
| 2 | **项目台账** | 200 | 新 |
| 3 | 会话衔接 | 700 | 800→700; **产物: 完整绝对路径, 不可截前缀**;字段超长则省略该字段(用"…见 recall")而非截字符串 |
| 4 | 项目 facts | 700 | 900→700; 仅 global+本项目(已有) |
| 5 | 近 3 天日记 | **250** | 450→250; **只装当前 scope 的 diary + scope=none 的**; 其它项目不装 |
| 6 | 教训计数 | 80 | 不变 |
| 7 | 系统推送 | 350 | 不变 |
| — | **预留尾段** | 必须先保 教训计数+推送 两段(430)再按序装其它段 → 任何情况下不截尾 | 新算法 |

算法: `usable = budget - HEAD - TAIL - lockedTail(计数+推送)`; 按序装可用段; 超出截当前段停在 `- …装载段超预算`; 整串仍 ≤4000。
断言: 12/12 场景装载段**必含** 教训计数行 与 推送行(有推送时)。

### 4.6 recall v7(修 D17–D18, D25)
- 7 类(上), 每类 ≤5 条。
- **任务类输出补「会话文件」**: 每行任务附其 session_keys 推出的 jsonl 绝对路径(≤3 条; 多会话=跨会话任务全列出)。
- 无命中提示改: 「无匹配: 会话/任务/日记/记忆/教训/项目/用户原话七类均未命中」。

### 4.7 交接 v7(修 D20–D21, D26)
- **衔接段改按「本项目任务」聚合(按项目→任务组织; 会话退证据层)**: 装载段「最近会话衔接(同 cwd)」换成「项目任务衔接」: 当前项目 active/queued/最近完成 任务, 每行附最近会话文件绝对路径; 任务跨会话则列 ≤3 个路径。会话退居证据层。
- **backfill**: 遍历 342 jsonl,缺 sessions 的 42 条补行(降级版 handoff); artifacts 空但 jsonl 有 edit/write 路径的补。
- handoff 生成时: artifacts 取末 20 **完整绝对路径**; goal 取首条非注入用户消息前 80 字; 「停在」取末 assistant 文本前 100(不截中文字节)。
- 衔接段同 cwd 3 条 + **跨 cwd 同项目最近 1 条**(修「同目录」盲区)—— v7 可选(见拍板)。

### 4.8 每轮模型归属(用户 12-18 要求; 修 D27)
- **要求(用户原话)**: 「分清楚每轮对话是哪个模型, 避免你认领 glm 的东西, 或者把你自己写的东西当作 glm 写的」。
- **数据源**: pi jsonl 每条 assistant message 自带 `model / provider / usage / stopReason / timestamp`(实测 110/113 条带 model); 另有 `model_change` 事件行。
- **落地**:
  1. `messages` 表 assistant 行逐轮带 `model/provider/in_tokens/out_tokens/stop_reason`; `model_change` 行也入 messages(`role='model_change'`, text=`from→to`)。
  2. `sessions` 加 `model_mix` JSON(如 `{"glm-5.3":12,"deepseek-v4-pro":3}`)与 `last_model`; 会话结算时填。
  3. `recall` 消息行带模型标签 `[glm-5.3]`; 会话行尾 `模型: glm-5.3×12 deepseek-v4-pro×3`; `/memory` 一屏增加今日模型使用行; 不新增命令。
  4. agent 写入的 records(retain/diary/task/lesson)在 `data.writer_model` 附当前会话模型(取自宿主; pi 监听 `model_select` 事件跟踪) — 回看某条记录可分清朝里是谁写的。
  5. handoff 里记 `models`(本会话 mix)。
- 与 carliber-context footer(当前模型)分工: memory 管历史逐轮归属, context 管当前 UI。

### 4.9 数据修复(一次性脚本, 写库须授权) — 已执行 `scripts/v7-repair.mjs --apply`(2026-12-18)
1. p:52–57 壳处置(见 4.2.5)。
2. 清理 3 active + 8 archived「纠正:」垃圾教训(archive + veto? 直接 archived 就行)。
3. 回填 42 sessions + artifacts。
4. **项目台账补全**(11-12「先扫描所有会话,把项目台账建好」): 从 342 会话为 22 个项目回填 paths / session_keys / description / repo / last_active_at; 有意义的字段从会话原文推。
5. **全量会话提炼补录**(12-17 06:14「整体分析所有 pi 的会话记录, 检查有没有漏的内容没进记忆」): 扫 342 会话, 生成漏掉的 facts/教训/日记候选清单 → agent 复核后写入(脱敏; 宁缺毋滥)。
6. repair: facts/fact conflicts 2 条待裁决 → 通知用户(不自动)。

### 4.10 三宿主
不变: 内核改, 宿主只接 `project` 工具注册 + messages 落库(jsonl 抽取) + prefetch 段投递 + 当前模型读取; DSH/ZCode 同步适配 + smoke。

### 4.11 验收断言(v6 A1–A18 继续, 新增)
| # | 断言 |
|---|---|
| A19 | project 工具: update → 装载段 [项目台账] 行变; 未注册 cwd 提示未注册行 |
| A20 | 装载段预算: 构造 5 类超量 → 长度 ≤4000, 且 教训计数/推送 行必在 |
| A21 | diary 段只含当前 scope 日记(别项目 diary 不在装载段) |
| A22 | 「纠正: 原话」形态草案被拒, gate_log 记 reason; advice=原话复述被拒 |
| A23 | 普通陈述「又 reload 了」不触发纠正信号(correctionThisRun=false) |
| A24 | 用户消息含项目名/纠正 → prefetch 段命中注入(≤600) |
| A25 | recall 7 类: 对话原文(messages_fts) / project 可命中 |
| A26 | 衔接产物: 装载段内 DESGIN-v6 绝对路径完整(前缀不丢) |
| A27 | sessions 覆盖 342/342; 有 edit/write toolCall 的会话 artifacts 全非空(实测空 artifacts 174 中 159 仅命中工具定义 `"name":"edit"` 非真调用; 「≥95%」口径不可达, 已修正) |
| A28 | 常驻教训 0 条空壳(advice 非原话/可执行) |
| A29 | messages: 用户/助手文本脱敏入库; 凭据行不入; tool_result 不入 |
| A30 | 真机: /reload 指纹变 + 真实工具调用见 new 文案(不变) |
| A31 | 模型归属: messages assistant 每行带 model/provider(如 glm-5.3 / deepseek-v4-pro); model_change 入表; sessions.model_mix 正确; recall 消息行带 [模型]; agent 写入 records 带 writer_model |
| A32 | 任务→会话文件: recall 任务行含 jsonl 绝对路径; 跨会话任务列多个路径 |
| A33 | messages 全量回填: 342 会话 user+assistant 条数与 jsonl 一致(实测 5576+57307); (session_key,seq) 重跑幂等 |

---

## 5. 分期(建议)
| 期 | 内容 | 门 |
|---|---|---|
| P0(v7.0 修血) | 4.5 编译器尾段+diary 过滤; 4.4.1 删模板起草+4.4.2 词表; 4.4.5 清垃圾; 4.2.1 project 工具+装载段项目行; 4.4.4 常驻门槛 | A19–A23、A28 绿 |
| P1(语义/召回) | 4.1 messages 表+回填 + 4.3 prefetch + 4.6 recall 7 类; 4.7 backfill; 4.2.5 数据修复 | A24–A27、A29 绿 |
| P2 | 全量测试回归 + 三宿主 smoke + 真机指纹 + commit | A1–A30 全绿 |

## 6. 待拍板(需你一句话)
- 已定(用户 12-18 授权技术细节自定): messages 单表+FTS5(§4.1)、模型逐轮归属(§4.8)、跨 cwd 同项目衔接=要(§4.7)、svn/notes/env/功能日志落点(§4.2)、prefetch 自动预取保留(§4.3; 不是自动调用 project 工具)。
- 待答:
1. **v7 是否按此稿直接实施?** (设计→实现由我直接做, 还是先等你过目)
2. **数据修复授权**: p:52–57 壳项目删除/补描述、3 条垃圾教训归档、42 sessions 回填、messages 342 会话回填、项目台账补全、会话提炼补录 —— 是否同意动真库?
3. **v6 未 commit**: 是否先把 v6 工作区提交(或归档), 再做 v7?

---

## 7. v7.3 语义向量召回(关键词+语义双路)

**动机**: 关键词(FTS5/LIKE)查不到改述——「老游戏美术资源怎么拆」查不到「刀剑封魔录贴图 whzlib 提取」。用户拍板方案 A(sqlite-vec + 本地 embedding)。

**架构**(2026-12-20 实施):
- 模型: bge-small-zh-v1.5 Q8(24.5MB, 512 维, mean-pool+L2 归一), `~/.local/share/carliber-memory/models/`; 运行时 local_files_only 零网络; 安装 `npm run download-models`(hf-mirror 下载一次)。CARLIBER_NO_EMBED=1 显式禁用 / CARLIBER_EMBED_DIR 重定向(测试注入口)。
- 存储: 单库 `embeddings`(id/kind/ref/scope/text 溯源) + `embeddings_vec`(vec0 float[512], rowid 对齐); (kind,ref) UNIQUE, upsert 覆盖。
- **坑(实证)**: vec0 虚拟表 rowid 不能用 `?` 参数绑定(node:sqlite 报 "Only integers are allows for primary key values")——rowid 一律 SQL 字面量(内部整数无注入面); 向量以 Float32Array 底层 buffer 作 BLOB 绑定(MATCH 参数绑定可行); StatementSync 无 .exec() 只有 db.exec()。
- 写入: store.ts insertRec/updateRec(五类 records 唯一状态入口) + messages 两插入路径 + handoff session 更新 → `queueEmbed`(内存 Map 攒批: 8 条或 400ms; 文本未变跳过防高频 update 重复计算; flush 失败保留队列重试; 模型缺失清队列退关键词)。
- 查询: `searchAllAsync` = 先 embed 查询 → vec0 KNN k=80 → distance<1.2(L2≈余弦≥0.28, 实测相关改述对 0.3-0.66 无关对<0.25)→ 按 kind 分桶注入 `searchAll`(同步关键词版加可选 sem 参数) 各段补位, 语义条目带 `{语义}` 标记; facts/lesson 的 scope 过滤与关键词路同规则; 语义命中 fact 同样 recall++ 恢复曝光。
- 回填: `ensureBackfill`(首次语义调用启动, 后台分批 16 条+100ms 让步, 幂等查缺; 真库 5043 条≈2-3 分钟一次性)。
- 宿主: pi(recall 工具 async 双路); dsh/zcode 保持同步关键词路(签名未变不退化, 升级待后续)。

**验收 A34-A46**: tests/vec.test.ts(13: 建表/通道/KNN 改述/双类命中/scope/标记/独立召回)+ vec-off.test.ts(7: 断源降级/队列清空/写路径不炸)。全量 11 组文件 ALL PASSED。

---

## 8. v7.4 records 单表物理拆分(六表 + 生成列)

**动机**: 用户打开 memory.db 直查, records 六类混一张表且字段藏在 data JSON 里——「分开」= 物理分表 + 字段真列(视图/间接方案被否, 降交付质量也被否)。

**架构**(2026-12-20 实施):
- 六张物理表: `tasks`/`facts`/`diaries`/`lessons`/`projects`/`notes`; 通用列(id/scope/status/title/body/data/counters/created_at/updated_at/version, 去掉 kind 列——kind 语义由表名承担)。
- **STORED 生成列**把 data JSON 关键字段展开成真列(查询直接 `SELECT goal, priority FROM tasks`): tasks(goal/priority/steps/session_keys/project_id/creator_key/owner_pid/done_at) facts(tags/valid_until/inject/origin/supersedes_of) diaries(minutes/task_id/local_date/session_key/project_id) lessons(severity/delivery/origin/trigger/promoted_at/critical_candidate) projects(ptype←'$.kind'/names/paths/repo/cwd) notes(session_key←'$.sessionKey' 驼峰键/cwd)。数组类列为 JSON 文本; **data 列仍是唯一事实源**, 生成列只读派生。
- store.ts 路由: tableOfKind(白名单, 未知 kind 抛错)+ kindOfId(id 首字符 T/f/d/l/p/n); insertRec/getRec/listRecs/updateRec/counterInc/revertLast 全部路由, **上层接口与 Rec 结构零改动**(上层 facts/lessons/tasks/scope/context 全不动)。listRecs 去 kind WHERE(表名即 kind)。
- events 表不动(record_id 前缀路由); 计数器 counters 留 JSON 列(内部记账非查询字段)。
- 迁移(两阶段): migrate 检测 records 存在→BEGIN/COMMIT 原子段 INSERT SELECT 六表; 未知 kind 响亮中止不静默丢行(zombie.test.ts); schema_version=8。**阶段1**=首次新连接只拷贝+打 meta 标记 records_migrated_at, 旧 records 表保留(旧 pi 进程旧代码还在写它, 当场 DROP 会让它们炸); **阶段2**=下一次新连接(closeDb 重连后 getDb)差量补拷后才 DROP records/旧索引+消标记。差量=新表优先: 只带走新表缺失的行(旧进程过渡期插入的新 id), 旧进程对已有行的改动视为被新会话覆盖(INSERT OR REPLACE 会把旧值盖回新表、回滚新连接变更, 弃用)。
- 索引: 每表 (scope,status) + notes(session_key 高频会话注入查询)。
- **迁移后旧连接风险**: 拆表落地后旧 pi 进程持有旧 schema 连接再写 records 会 no such table 报错——真库迁移时机=新进程首次 getDb(用户 /reload 或临时 pi 触发); 旧会话封笔不再调 carliber 写工具。两阶段把这个风险留成安全窗口: 阶段1 后旧进程照常写 records 不炸, 阶段2 差量带走它们的写入。

**验收 A47-A68**: tests/migrate.test.ts(26: 六表建立/阶段1 旧表保留+标记/生成列展开(含驼峰键)/行数无损/路由往返/updateRec/counterInc/revertLast 跨表回放/未知 kind+前缀抛错/阶段2 差量带走过渡期写入+旧表让位+标记消+新表优先无伤)+ zombie.test.ts(未知 kind 原子中止)。lessons.test.ts 裸 SQL 5 处同步改分表。全量 13 组文件 ALL PASSED。
