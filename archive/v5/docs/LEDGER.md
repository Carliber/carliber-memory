# carliber-memory 项目总账

> Agent 认知存储 pi 扩展: 教训/事实/任务三库 + 读写管线。设计文档=[DESIGN.md](../DESIGN.md)

## 2026-12-17

### M14 记忆系统 v5 整体重做(用户授权「全做」; 设计 [DESIGN-v5.md](DESIGN-v5.md), 含教训模块 v6 口径)
- 需求: 用户 08:26–10:25 五十七条指令(教训按四注入方式分类/零 pending/模型只判语义层/经验无序/机制非上限/少命令/三宿主)+ 新会话对上会话失忆 + 「为什么还要翻会话记录」。授权范围 = v5 §14 八项全按建议执行
- 证据(只读实测, v5 §0 Q1–Q17): advisor 拨号 12349 次换 265 条注入; facts 355 条 354 零召回; sessions 1508 行 1232 行为无沙箱测试污染 + 23 个 tmp 壳; 1 条摘要含口令明文; **用户 pi 进程 20h38m 未重启, 当天 5 个 commit 从未在用户进程运行**
- 改动(共享层重写, 三宿主零判别逻辑): 新增 gate.ts(沙箱守卫) / build.ts(运行态指纹) / actions.ts(系统动作推送) / handoff.ts(会话交接六字段, 脱敏, 产物登记) / recall.ts(五类检索) / paths.ts; 重写 store.ts(channel 分类/零 pending/门禁四查+全局规则去重/否决/自动常驻/无模型定期梳理/二次命中升硬闸) / inject.ts(装载段 4000 字符预算: 指纹→衔接→facts→diary→常驻→计数→推送) / advisor.ts(全程判别模型: 语义层判别/信号触发审查 ≤8/纠正起草兜底/facts 成对梳理) / commands.ts(21→4) / index.ts / settle.mjs; db.ts(自建 schema/曝光衰减/召回即恢复/取消自动沉淀拨号) / task.ts(自建 schema/priority/learned·outcome/stale 不写占位); dsh-plugin 4 文件与 zcode-plugin(lib+5 hook+mcp-server+commands, 去「两宿主之外的旧移植副本」)同步; test.mjs/e2e-t213 适配沙箱
- 真库(备份 backups/v5-cleanup-20261217034914): 删 22 个 tmp 壳/1210 行污染 sessions/call_log 47 脏行; tongxl 19 条任务→无项目并删壳; 1 行含口令摘要清理; lessons pending 2→active, channel 回填(keyword 66/resident 14); 271 个存量会话回填交接; 全局 AGENTS.md 增「先 recall 再找」「改扩展必核指纹」
- 验证: `./run-tests.sh` 10 组 327 断言全绿(沙箱, 0 碰真库; 新增 pi 宿主层加载测试用 pi 自己的包原生加载 index.ts); dsh-smoke 12/12; zcode-smoke 28/28(真实 hook 子进程 + MCP 协议 + 本地 bge 兜底 ok=1); 真机 `pi -p` 三会话: 无 Extension error, 装载段首行指纹 `代码 2925ef0+`, 衔接段给出上个会话目标/最新指令/产物, 结账 dirty=0(67 升级链通); hmisService 首次教训梳理落 meta 并产生 2 条自动常驻 + 2 条自动升级动作
- 过程中修的真 bug(全部由测试/冒烟/真机暴露): 升级函数数组序与 rank 相反(low 升级跳 high) / logCall 少传 kind / buildSegment 把 DueItem 当 Lesson(三宿主规则段会变「[教训 undefined]」) / recall 在 tasks.db 查 diary / 时间格式化截掉日期 / 不可逆族按 pattern 字面判漏 `rm\s+-rf` / facts 梳理拨号失败连确定性合并一起丢 / task.ts 开库不建目录 / 空闲刷新误结账 / 别的会话开账把活会话标「异常结束」/ index.ts 裸调 recentHandoffs(pi 吞异常, 只有真机加载测试抓得到)
- 已知未做: 行为审查(drift/correct/halt)的真实命中率待日常观察; 67 不可达时语义层靠本地 bge(阈值 -1 沿用); 升级版交接质量待观察; 旧文档已加「已被取代」横幅未删; `/tmp/cm-sandbox-probe`、`/tmp/cm-sandbox-probe2`、`/tmp/cm-guard-selftest.ts` 为本会话探针残留未删(守卫未放行)
- 用户侧生效前提: **/reload 或重启 pi** 并核对装载段首行指纹(当前长驻进程仍是 12-11 版代码)

## 2026-12-07

### M13 项目→任务两层架构 + 自动归类 + 日记重做(T213, 用户驱动重设计)
- 需求: 用户指出三病: ①项目身份用 cwd 推导是错的(`basename(cwd)` 造出 46 个"项目", `~` 挂 42 条成第二大项目, 13 条 Windows 路径壳 + 20 个子目录碎片) ②会话不该从属项目, 应项目直接关联任务、任务记哪些会话做过, 一个会话可做多项目 ③日记不该只在任务归档时记, 干活就记但不要每轮一条, 可改; 另: 工作项目要记工作日志喂周报月报; 时间经常错(UTC Z 在 00:00–08:00 CST 窗口读成前一天)
- 设计: [docs/DESIGN-T213-two-layer.md](DESIGN-T213-two-layer.md) 四项拍板: tongxl 42 条 classify 自动分拣低置信挂 NULL / 删 Windows 壳 / diary 加 minutes / 时间三道修法
- 改动(内核 + pi 宿主层): **新建 classify.ts**(~150 行纯函数: 显式→paths 前缀/git 根名→name/aliases 完整出现+description 召回率, CONFIRM 0.6/FLOOR 0.35) / **task.ts** 大改: migrateProjects 幂等迁移(projects 加 aliases/description/paths/kind; tasks.project_id 可空重建表; sessions.project_id 可空重建+加 cwd 列; FK 关+legacy_alter_table+孤儿自检), 去 projectId 单例语义(defaultProjectFor 只作默认不作键, 不再 ensureProject 建壳), actAdd 调 classify, 全局 id 寻址, +actMove/+upsertProject/+listProjects/+diaryAction, 注入段/widget/sessionTaskContext 跨项目, localDate/localTime(Asia/Shanghai) / **db.ts** diary 段重做: ensureDiaryColumns 幂等加列+回填 local_date, writeDiaryEntry(同 task_id 或同会话 30min 同项目标题相似→合并), updateDiary/mergeDiary/diaryRecent(按 local_date), 旧 writeDiary/diarySince 保留为兼容壳 / **index.ts**: sessionSlug 只给 facts/lessons 用, diary 工具改 action 四件, 开场段 diary 按本地日分组 / **commands.ts**: +/memory project add|list|rm, +/memory worklog(只含 kind=work), /memory diary 重写 add/edit/merge/list / **test.mjs** +14(classify 11 含两条回归 + diary 合并 3) / 新建 e2e-t213.mjs(37 项假 pi 桩跑全链路) migrate-preview.mjs(只读预览) migrate-apply.mjs(幂等数据迁移) diary-dedup.mjs(旧双条并条)
- 测出并修的 bug: ①描述归类用 dice 短标题 vs 长描述被稀释永远 0.10 → 改召回率 ②git 根被塞进每个项目候选, 排前的项目以 1.0 抢走所有子目录任务 → root 只走"根名==项目名" ③`task add project=未注册` 静默落无项目 → 拒绝 ④ensureDiaryColumns 列名索引数错 [2]→[5] 导致二次跑重复加列
- 真库迁移: 备份 backups/T213-apply-20261207-105120(三库快照) → migrate-apply: 项目 46→12(7 work+5 personal, 全带 kind/aliases/description/paths), 删 13 Windows 壳+tongxl+work 本体, tongxl 42 条归 16/NULL 26, diary 165 条回填 project_id; 自检 211 任务 0 孤儿 0 FK 违规, 幂等重跑无副作用; T25 错分(预览抽查发现) move 到 HmisRtk; diary-dedup 23 条旧双条并入(排除 2 组非同事件), 184→161 条
- 验证: test.mjs 115/115 两遍幂等; e2e-t213.mjs 37/37(项目注册/自动归类 4 路径/move/跨项目 list/同会话接手 2 项目/diary 合并·update·merge·list/三个 /memory 子命令/worklog 过滤+工时/rm 守卫); **zcode-smoke ALL PASS**(修两处: openLedger 无默认项目时 projectSlug 退回 basename(cwd) 给 facts/lessons scope, 否则 detector 装不到宿主按 cwd 名插的教训; smoke 的 task list 正则随跨项目分组格式改); dsh-smoke ALL PASS; /reload 后真库只读核: 默认项目 null, 注入段 3 进行中分属 3 项目, /memory project list 12 条, worklog 按本地日×项目分组; 明细 docs/verification.md §M13
- 已知未做: dsh/zcode 宿主侧 diary 仍走旧 scope(宿主无 cwd→项目解析入口, 记收尾项); classify.bigrams 与 task.bigrams 同源 10 行未去重

## 2026-12-05

### M12 任务台账防积压四件(T193, 排队堆积根治)
- 需求: 用户反馈“之前堆积很多排队任务”; 真库实证 9 条 cancelled 里 6 条是 12-04 手工批量作废的陈账(建→废 1~16 天), done 任务平均 2 小时完成——积的不是慢, 是永不消化; 根因四条: 排队无老化出口(7 天只藏标题不促决策)/active 卡死阻塞 continue/顶替取代无痕(T190 死于 T191 取代零提示)/清理只能单条 cancel
- 改动(内核 task.ts + 三宿主接线): 陈旧度统一 `coalesce(updated_at, created_at)`(顶替补 touch) / ①分诊行: 排队超 14 天未动 → 台账段强制分诊行(列 id+标题+天数, 拍板 continue/cancel/保留) / ②自动降级: active 停滞 7 天无活动(无 step/continue/update/近期接手, 本会话恢复接手除外) → 开账 demoteStaleActive 转排队(不动 updated_at 保留年龄证据→立即进分诊行, 解锁排队接手) + pi notify / ③取代警告: add 时同项目未归档任务标题归一化(去标点)后包含(≥4字)或 bigram Dice≥0.5 → 返回文本附重叠提示, 纯提示不自动动 / ④批量+年龄: /tasks 与 task list 显 `(Nd 未动)`, cancel 支持 id 数组(其余动作仍单 id); pi index.ts+DSH tools.js+ZCode mcp-server.mjs 三处 schema 同步 id Union/anyOf
- 验证: test.mjs 101/101(+8: 分诊行/降级+解锁/取代警告 bigram+包含两路径/批量 cancel/数组拒绝/年龄); zcode-smoke 28/28 无回归(含 mcp task add/list 真调用); dsh-smoke 11/11 无回归; pi -p 真实工具调用(action=list 走新 schema)返回正常; 真库只读核注入段文案(T193 进行中行+无排队无分诊行)+ /tasks 年龄; 明细 docs/verification.md §M12
- 过程纠错: 首轮直接在 ~/.pi/agent/extensions 路径下编辑, 用户纠正“应该改项目”——实际 symlink 同文件无半写事故, 但流程纪律已改为一律走项目真源路径

## 2026-12-01(晚)

### M11 记忆系统优化三件套(T158, 文献对标驱动)
- 需求: 用户要求调研记忆相关论文/权威实现并对比找改进点; 调研 20+ 来源(Mem0/Zep/A-MEM/MemGPT-Letta/MemoryBank/HippoRAG/ExpeL/Anthropic agent memory/MemOS), 结论=骨架正确, 落三个 P1: ①装载段 facts 无预算全量注入(实测单会话 ~2500 token, 全局服务器 facts 占大头) ②教训 hit/failure/last_failure_at 数据齐但无休眠消费(M8 已记录候选名单) ③consolidate 纯手动, consolidation_log 只写不读
- 改动(内核三块 + 三宿主接线): db.ts +factsForLoadBudgeted(1600 字符预算, updated_at 降序, hidden 计数; Fact/Lesson 接口补 updated_at/created_at 映射) / +isLessonDormant(hit≥20 且零失败且 30 天无犯错, critical 豁免; 只裁装载索引, 规则命中/硬闸/advisor 全不受影响, 记 failure 即苏醒) / +consolidateDue(首次消费 consolidation_log: 无 log 看 active≥12, 有 log 看 24h 间隔+新增≥8); advisor.ts +maybeAutoConsolidate(闸门→callConsolidate→applyConsolidation→L0 流水, 失败静默); 三宿主 buildOpenSection(pi index.ts/dsh state.js/zcode lib.mjs)接预算尾行+休眠过滤; 四处归档挂点(pi/dsh/zcode settleTaskFacts + mcp-server onArchived)追加自动梳理; pi/dsh /memory dormancy 命令
- 未采纳(明确出界): 知识图谱/向量检索(个人规模收益负, 守 5000 条阈值纪律)/Mem0 式自动 DELETE(矛盾是信号, 人工裁决是特性)/MemOS 参数记忆(场景不符); P2-4 recall 分词 OR 检索留观
- 验证: test.mjs 95/95(+13: 预算 3/休眠 5/闸门 4; 预算断言用相对式——factsForLoad 含 global, 真实库 global 条数不固定); zcode-smoke 28/28(+4: 预算尾行+旧条被截/自动梳理真实拨号落 log+L0 流水); dsh-smoke 11/11 无回归; 明细 docs/verification.md §M11

## 2026-12-01(下午)

### M10 ZCode 插件移植 + 通用 MCP 层: 三宿主一份数据
- 需求: 用户拍板"让它适配所有智能体"——本机在用宿主即 pi/DSH/ZCode 三家; ZCode 内置记忆(memoryEnabled)与三库职能重叠, 适配后由三库接管(抽查通过后关内置记忆)
- 改动: 新增 `zcode-plugin/`(hooks: lib+session-start/prompt/pre-tool/post-tool/stop · mcp-server.mjs 裸 JSON-RPC 7 工具 · commands 3 薄命令 · .zcode-plugin 清单)+ 仓库根 marketplace.json; 内核 detector.ts 纯增量 +snapshotDetector/restoreDetector(ZCode hook 逐事件起进程, detector 状态须跨进程持久化——计划外小改, 无既有行为变更)
- 形态差异: hook 无常驻内存 → 会话状态落 `STATE_DIR/zcode/<session_id>.json`; 注入通道=Stop 攒 pendingQueue, 下次 UserPromptSubmit additionalContext flush; 工具唯一通道 MCP; 结账无 SessionEnd, 走跨宿主 settleStaleSessions
- 顺手修: test.mjs reminderStats 环境性 flake(M9 记录的"74/75"同因: 全局统计+真实库当日流水)改基线相对断言
- 验证: test.mjs 82/82; probe/zcode-smoke.mjs 24/24(hook 真子进程伪造 stdin + MCP 真协议 initialize/tools/list/tools/call + advisor 真实拨号 ok=1); dsh-smoke 11/11 复跑无回归; 明细 docs/verification.md §M10
- 未验(需用户 UI 配合): 市场安装后真实会话抽查(mcp 工具出现/装载段/命令) → 通过后关闭 ZCode 内置记忆(memoryEnabled=false)

## 2026-12-01

### M9 DSH 插件移植: pi 扩展双宿主化(T150)
- 需求: 把这套记忆装进 DeepSeek Harness(用户拍板"移植成 DSH 插件, 让当前 DSH 会话也有三库")
- 改动: 新增 `dsh-plugin/`(index.js 事件编排 / state.js 多会话状态层 / tools.js 7 工具 / commands.js 5 命令) + 仓库根 bundle 四件套(package.json/cordis.patch.yml/locale/icon/docs/DETAIL.md); `extension/db.ts` STATE_DIR 支持 CARLIBER_STATE_DIR 覆盖(缺省不变); `extension/detector.ts` no-task-ledger 把 DSH 的 todo_write 视同已登记(用户拍板 b)
- 事件映射: session_start→agent/created | tool_call+tool_execution_start→tools/pre-execute(critical 硬闸=deny) | turn_end×2+agent_end→session/event turn/end | 压缩族→compaction/* | session_shutdown 结账→agent/disposed(就地, 免 zstd 解析) | 装载段→agent-scoped systemPrompt.section
- 简化(v1): injected 去重不跨 Host 重启重建(允许重注入一次)/结账摘要取末条 assistant 文本/UI 通知降级为流水/多会话共用进程靠 bind() 重绑模块全局
- 安装: `~/.dsh/profiles/desktop` bundle `@local/carliber-memory`(link 仓库根, HMR applied)
- 验证: probe/dsh-smoke.mjs mock 全链路 11/11(含 advisor 真实拨号 ok=1); 安装后本会话真实 `recall` 调用返回 3 条 facts; 明细 docs/verification.md §M9

## 2026-11-30

### M8 多余提醒治理 + 注入日志(T141)
- 需求: 一个会话 5 条注入 3 条多余, 复盘根因后全部修复并加日志便于统计
- 改动: detector(三检测面收窄) / index(任务口径·两路去重·每 run ≤2 段·索引范围·日志) / advisor(prompt 口径·起草查重·拨号日志) / task(sessionTaskContext·排队折叠) / db(reminder_log·call_log·stats) / commands(/memory log|noise|useful)
- 清理: pending 精确重复归档 18、thb 去 detector、归档 1 条被取代 fact(备份 backups/pre-fix-20261130-0927xx)
- 验证: test.mjs 75/75; headless 真会话冒烟(规则段注入+advisor 拨号均落日志); 明细 docs/verification.md §M8

## 2026-11-25

### M7 任务模型重构(T132): 单一进行中 + 排队分诊 + 显式接手
- 需求: 每项目只有 1 个进行中任务; 新任务出现时判断立刻做(when=now, 原进行中带进度回排队)还是排队(when=later); 任务属于项目但不绑定会话, 会话须 continue 接手才能划步
- 改动: task.ts(状态机/动作/注入段/widget)、detector.ts(no-task-ledger 改看本会话是否接手)、index.ts(工具 schema 增 when/cancel; 开账归位提示)、test.mjs(+26 断言; 修 2 条探针撞全局事实的误报)、settle.mjs(注释更正)
- 存量: 11 条 active 归位为 5 进行中 + 6 排队(幂等, 可回退)
- 联带: carliber-context `ledger.ts` 改读 tasks.db 并带 [进行中]/[排队] 标签(原读 11-21 停更的 ledger.db)
- 验证: test.mjs 53/53; headless 真会话冒烟(预置 2 条 active → 开账归位; add when=now 顶替; step; list); 补验: 同会话重开恢复接手/新会话不继承(真会话)、TUI 实测(widget / `/tasks` / `/memory stats` / 归位提示)、carliber-context auto-off 6/6 + m4 5/5; 明细 docs/verification.md §M7

## 2026-11-21(下午)

### 项目重写: 真源入库+结构重构(T112, git fbd9c3f)
- 项目目录成为源码真源(symlink 安装到 ~/.pi/agent/extensions/), 首次 git 提交(20 文件 3245 行)
- index.ts 拆 detector.ts+commands.ts; DESIGN 验证流水迁 docs/verification.md; probe/ 归拢; 新建 AGENTS.md
- 工具面补齐: diary 手写(工具+命令) + memorize-lesson 教训手写(T111)
- 实战: 重启后六检测面全弹(guard 硬拦/detector 软注入×4/advisor 语义×3/hit 计数/drafts 克制)

### 审查修复+旧会话实战验证(T109)
- 全库审查 9 finding 修 7: 组裁决(supersedes_of 列)/攒轮 hits/拨号公共层复用/settle 事务/test.mjs 20 断言固化
- 关键词入 detector + bash exit code 入元数据 + 攒轮重拨 + halt 双模型复核(四项审查增强)
- 实战: 226 旧会话提取 240 骂点场景喂审查拨号 — 27% 报告率, halt/correct 全真阳性
- 明细: 日志周报/日志/carliber-memory/2026/2026-11/2026-11-21/审查修复与实战验证.md

### 此前(同日上午)
- T108 写管线知识侧: 任务末沉淀拨号 + conflict/resolve + /memory consolidate(见 DESIGN 验证结论段)
- M1–M6 全里程碑: steer 探针/读管线/教训侧拨号//lesson 接管/task 归一/L4L5(见 DESIGN)
