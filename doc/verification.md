# carliber-memory 验证流水(从 DESIGN.md §8.5+ 迁入, 2026-11-21)

## 8.5 M1 探针方案
一次性最小扩展 poc-steer.ts 部署验证, turn_end 后 `sendUserMessage("[probe]", {deliverAs:"steer", triggerTurn:true})`:
- 空闲时是否真触发新回合(而非排队)
- 流式中 steer 无 triggerTurn 的排队行为
- 压缩边界让步验证: 在途注入遇压缩挂起, 压缩完成后是否仍送达(已拍板: 为压缩让步, 压缩后再提醒)

验证完脚手架代码直接进化成 advisor.ts 的注入层, 探针不浪费。

**M1 实测结论**(2026-11-21, headless `pi -p --no-session` 真会话两轮, 事件日志全量落盘; 探针留档 `poc-steer.ts`):

- **A 空闲注入 ✓**: `agent_settled` 时 `sendUserMessage(..., {deliverAs:"steer", triggerTurn:true})` → 4ms 后 `agent_start`、新 turn 真实触发, 非排队。L5 制止/L2 提醒的注入机制成立。
- **B 流式排队 ✓**: 流式中 steer 无 triggerTurn → 消息立即入队, 本轮工具执行完的 `turn_end` 后 ~11ms 送达、下一 LLM 调用前生效, 同 run 内继续不起新 run。
- **C 压缩窗口注入 ✗ 不可靠, 扩展须自建让步**: 压缩中注入行为两跑不一致——一轮同步抛 `Cannot submit a prompt while compaction is in progress`, 二轮竞态窗口内被接受但压缩随即 `compact_failed{aborted}`。TUI 交互层有现成让步件(`queueCompactionMessage` → 压缩完 `flushCompactionQueue` 重放), **扩展层没有**——advisor 注入层必须自建: 注入 try/catch + 压缩标志 + `session_compact`/`session_compact_failed` 事件后重放(重放=空闲注入, 机制 A 已验证)。§5 "在途注入遇压缩挂起"由扩展自觉实现, pi 不代劳。
- 附: headless -p 模式 idle 即 quit, 会 abort 在途手动压缩——后续验证压缩相关行为须用交互/rpc 会话。

## 8.6 M2 验证结论 + auto-modes 吞段 bug(2026-11-21)

**carliber-memory 上线**(extensions/carliber-memory/, db.ts+index.ts), headless 真会话全链路验证:

- retain 入库+子串去重 ✓(同文二次 retain → 旧条 recall++ 不新建, 实测)
- recall 子串检索 ✓
- 规则段 detector 命中 → turn_end 软注入 ✓(echo 伪 python 命中 l:python-file-write, hit 计数+1, 模型下轮看到教训并主动表态)
- diary 接 task 归档 ✓(tool_result 监听归档文本 → 查 ledger.db → 写流水, 两会话两行与 ledger done_at 对齐)
- 开场装载段 ✓(修复 auto-modes 后) — 修复前 <task-ledger> 与 <carliber-memory> 均到不了 provider
- L6 硬闸路径就绪未实发(当前 21 条全 medium, 永不 block, 符合设计)
- 未验: /memory 命令族需 TUI 交互, 留用户抽查; lesson 双注入已消除(lesson-inject 退役留档 legacy/)

**auto-modes 吞段 bug(重要, 影响所有 sections 注入扩展)**: 旧实现 `return { systemPrompt: event.systemPrompt + ACTIVATE }` 在 before_agent_start 里强制 forced prompt——**forced 会固化调用时的快照, 字母序在后的扩展(carliber-task/memory)再写 sections 全部无效**。即 carliber-task 的 <task-ledger> 段自 2026-11-20 上线以来一直被吞。修复: 改写 `sections["always-on-modes"]`(与 carliber 系同机制, 顺序无关)。教训: **pi 扩展永远不要用 systemPrompt 返回值注入内容, 只用 sections**。

**M3 验证结论**(2026-11-21, headless 真会话三轮):

- 拨号链路 ✓: turn_end 行为采集(脱敏元数据: 工具名+路径尾 80 字/bash 首行 120 字)→ glm-5.3-flash 进程内 fetch → JSON 解析(容忍围栏)→ 落库
- 命中场景 ✓: python 写文件 → advisor 报 `notes[lesson-hit l:python-file-write] + counters[hit +1]`, hit 3→4 落库; failure_log 不误写(仅 field=failure 时记)
- 纯问答轮跳过 ✓: 无 bash/edit/write/task/retain 的 turn_end 不拨号(实测 qualifies=false); 在途单飞改为**攒轮重拨**(inFlight 时新轮行为存 pendingActions, 拨完自动合并重拨, 消审查真空)
- bash 非零退出补记 ✓: tool_execution_end 监听, 仅记 `bash! exit=N`(状态码不携输出), 给审查的关键事故信号
- halt 双模型复核 ✓: flash 报 halt → glm-5.3 独立复核(证据坐实才插话; 复核通道失败保守保留)。**坑: max_tokens 勿给太小**——glm 即使 thinking disabled 仍产 reasoning 前缀, 20 token 被吃光致 content 空误判 no, 需 ≥200
- 空报告 ✓: 无事轮输出全空数组, 零注入零落库
- **glm-5.3-flash 必须关思考**: `thinking:{type:"disabled"}`, 否则响应 content 空(思考吃掉输出); 兼容读 reasoning_content 兜底。此条适用于一切 glm 拨号(settle.mjs 未关思考, 简单 prompt 恰好没触发, 属潜在隐患)
- 未验: drafts 起草落 pending(无自然触发场景, insertLessonDraft 与 counters 同 applyAdvisorResult 路径); /memory approve 审批与 notes 的 nextTurn 送达(需多轮 TUI 会话), 留用户抽查

**审查修复+实战验证**(2026-11-21, ponytail-review 全库审查后):
- 修: resolveConflict 组裁决(原清场式误伤跨项目/跨组, facts 加 supersedes_of 列)+攒轮丢 hits+callAdvisor 复用 flashChat+settle 两步写事务+test.mjs 固化 20 断言
- 实战: 旧会话 226 文件提取骂人场景 240 个(用户骂点前一回合工具序列, probe-advisor.mjs 留档项目目录)喂 advisor — 报告 64(27%), halt×4/correct×1 全真阳性(rm 未授权/ssh 生产 rm/未读即编+commit/disql 灌 DDL/scp 超时未重传跑 e2e), drafts×5 带 keywords, 覆盖 18 个教训
- **结构性盲区确认**: 骂点中内容质量类错误(GUI 写乱/需求理解偏)元数据不可见, 非 flash 失职——脱敏红线的代价, 语义层只能拦行为模式类

**M5/M6 验证结论**(2026-11-21, headless 真会话):

- M5 迁移对账 ✓: ledger.db→tasks.db 四表 22/219/106/108 行数一致; 原库保留未动可回退。源库 tasks 表实际 schema 含 parent_id/priority 演进列, 建表脚本以真实 schema 为准(设计文档的 CREATE 不含)
- M5 全流程 ✓: headless 会话 task add T107→step 归档→sessions 开账(219→220)→diary 直写(ts 与 done_at 毫秒一致); diary 从 tool_result 监听改为归档点进程内直写(同进程免跨库查询)
- M6 steer L4/L5 ✓ 代码就绪: advisor kind 扩 correct|halt; halt=止步令+triggerTurn(空闲触发新回合, M1 机制); 会话内同事项去重≈冷却简化版。行为验证需真犯错场景, 留 TUI 实战抽查
- settle.mjs 顺带修: 拨号加 thinking disabled(M3 发现的 glm 思考吃输出隐患)

**写管线知识侧验证结论**(2026-11-21, headless 真会话+node 直测):

- 沉淀拨号 ✓: 任务归档(自动关闭/done 两路径)→异步单次拨 glm-flash(输入=任务行元数据+已装载 facts, 天然脱敏)→facts 候选(new/update/conflict 三动作)落库(origin=settle)+diary outcome 补写。实测 T110: 候选「记忆库三库存放于 ~/.local/state/carliber-memory/」(tags=env)入库 active, outcome='已确认记忆库三库路径'
- 子串去重双居兜底 ✓: 拨号判重+settleFact 本地去重再拦一道
- conflict/resolve ✓(node 直测): 双条 conflict 退出装载, resolve 保一条 active 其余 archived; resolve 工具+/memory resolve 命令就绪
- consolidate 三 op ✓(node 直测 merge/supersede/expire 状态流转); /memory consolidate 命令就绪(单拨号+快照 backups/ 保留 5 份+consolidation_log 审计); TUI 触发留抽查
- 踲坑: INSERT 占位符漏 scope 列(sqlite 报 N values for M columns 需逐列数), 首验失败于落库层非拨号层——拨号 OK 与落库 OK 要分开验证
