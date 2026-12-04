# carliber-memory 项目总账

> Agent 认知存储 pi 扩展: 教训/事实/任务三库 + 读写管线。设计文档=[DESIGN.md](../DESIGN.md)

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
