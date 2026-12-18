# carliber-memory 验证流水(从 DESIGN.md §8.5+ 迁入, 2026-11-21)

## v5 验证结论(2026-12-17, 用户授权「全做」)

- **测试入口唯一化**: `./run-tests.sh` — 每组一个空沙箱目录(内核自建 schema, 不再拷真实库), gate.ts 守卫双保险(测试入口名 + 真实库路径 → 抛错; 自检 PASS)。10 组 327 断言 ALL PASSED: test-lessons-v5(教训 40) / test-v5-load(装载与注入 20) / test-v5-rule(规则记账·推送·守卫·指纹) / test-v5-e2e(交接·五类检索·活会话不结账) / test-v5-conso(facts 闸门·曝光衰减·召回恢复) / test-v5-dsh(优先级·learned·命令纯函数) / test-v5-advisor(死端口链·行为信号·落库) / **test-v5-pi-host(用 pi 自己的包原生加载 index.ts + 假 ExtensionAPI 真触发事件; 抓到裸调 recentHandoffs — pi 吞异常照常跑工具, 真机 `echo hi` 输出正常但装载段其实没生成)** / test.mjs 121(沙箱化: 老教训在测试内造) / e2e-t213.mjs 38(命令 21→4)
- **冒烟**: dsh-smoke 12/12(硬闸二次命中 deny 文案无 id / 命令 4 个 / /memory 一屏); zcode-smoke 28/28(hook 真子进程 / MCP 协议 / 通道④语义判别拨号落 call_log 且本地 bge 兜底 ok=1 / facts 确定性合并在拨号失败时照常应用)
- **真机**: `pi -p` 三会话无 Extension error; 装载段首行 `[carliber-memory v5.0.0 · 代码 2925ef0+ · 加载于 12-17 11:55]`; 衔接段列出同目录最近 3 会话(目标/最新指令「全做，」/未决/产物路径尾); 退出 spawn settle.mjs → sessions 行 ended_at 补齐、dirty=0(67 qwen4 升级成功)
- **真库**: 清理脚本先 dry-run 再 apply, 三库 .backup 备份(backups/v5-cleanup-20261217034914); 271 会话交接回填 2 秒; hmisService 首次教训梳理(sweep:hmisService)产生 resident_on×2 / lesson_promote×2 进 action_log
- **未验(需日常观察)**: 行为审查真实命中率; 推送段在真实长会话里的信噪比; 升级版交接质量; 曝光衰减 30 次阈值的实际效果
- **踩坑**: ① node 原生 strip-types 对嵌套泛型 `>>>` 报语法错(测试里类型走别名) ② ESM 不支持目录 import, 测试用 resolve hooks 把 pi 的包重定向到入口文件 ③ 测试造数教训标题互相近似会被门禁互拒(门禁生效的副作用, 造数用互不相似的标题) ④ `pi -p` 冒烟会话开账会把活着的本会话结账 → 已按会话文件 mtime 判存活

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

## M7 任务模型重构验证结论(2026-11-25)

- 基线对账: 改前 test.mjs 24 断言 22 过 2 败 — 败因是用例拿单字母 `x`/`y` 当探针, 撞上全局事实的子串去重(factsForLoad 含 global; 11-23 新增的全局事实含这两个字母), 返回 dup 而非 rejected; 探针改 `__reject_probe_1/2__` 后 24/24
- 改后 test.mjs 50/50(+26: add 分诊/顶替保留进度/排队与未接手不能划步/接手启动/归档写流水/cancel/注入段摘要与清单/归位(带 pid 与全库分支)/提醒器)
- headless 真会话冒烟(临时项目预置 2 条 active, 模拟旧模型遗留): 开账归位 → 模型回显系统提示段「▣ 进行中 T135 冒烟任务 [1/2] 本会话未接手 / ▦ 排队 2(按创建序)」; 真实工具调用 bash `echo hi` + task add when=now(顶替 T135 回排队且保留 [x]) + step + list 全部符合; 日志无 error; 测后临时项目行与文件已清
- **踩坑**: 给 normalizeProjects 加 pid 参数做测试隔离时, 全库分支漏了 `.all()`, 单测只测了带 pid 的分支 → 全绿; 真会话开账即抛 `rows is not iterable`(pi 吞 handler 异常继续跑, 工具照常可用, 但归位没执行, list 里出现两个进行中)。修法: 两个分支都补用例。教训: **拆分支后每条分支都要有用例; 改动流程第 3 步(真工具调用冒烟)不可省**
- 存量归位实测: 11 条 active → 5 进行中(T132/T122/T80/T130/T127) + 6 排队(T115/T119/T74/T77/T123/T126), 每项目 ≤1, 被降级者 updated_at 未动
- 联带修复: carliber-context `src/core/ledger.ts`(及部署副本)改读 tasks.db + `[进行中]/[排队]` 标签; node 直测 zhpt-ju 返回 1 进行中 + 4 排队, carliber-context 返回 T132, 不存在的项目返回空; `npm run typecheck` / `npm run build` 通过
- **补验(同日, 用户指出验证没走完不得提交后补做)**:
  - 同一会话重开恢复接手 / 新会话不继承(临时项目, 真会话 3 次): 会话 A `continue` → 会话 B `pi -p -c` 续接同一会话文件, 直接 `step` 成功(task_sessions 只记 A 的会话键) → 新会话 C `step` 返回「Error: T134 本会话未接手; 先 task continue 134」✓
  - TUI 实测(本机无 tmux, 用 `script` 伪终端起真 TUI 两轮): 开账提示「台账归位 1 条进行中任务转排队」; widget 未接手「▣ 进行中 T135 TUI预置B · 本会话未接手 / ◇ 项目 进行中 1 · 排队 1」, 接手后「▣ T135 TUI预置B / [ ] b1 / [ ] b2」; `/tasks` 输出标题+目标+清单; `/memory stats` 正常输出; `/quit` 退出码 0 ✓
  - test.mjs 补 widget 3 断言(未接手摘要行 / 接手后清单 / 被顶替者清出), 53/53
  - carliber-context 端到端: `auto-off-test.mjs` 6/6、`m4-test.mjs` 5/5(预热注入 → memo_submit → in-context 接管 → 六字段 → 未拨 flash); m4 摘要的「进行中」段带出台账 T133, 说明 ledger.ts 改读 tasks.db 在真实压缩链路生效; config/settings 已恢复(autoCompact 仍为 false)
- 未验: 无

## M8 多余提醒治理验证结论(2026-11-30)

- 起因与实证: 2026-11-29/30 一个日志周报会话收到 5 条注入, 逐条对照会话 jsonl 复盘, 3 条多余 — ①规则段 consecutive-edit+edit-before-read 假阳性(周报是 write→read→edit 合规; 命中来自后面 codemode 里两次重写自己刚建的 /tmp 脚本: 计数跨文件累计 + 自写文件当未读) ②advisor drift 误报(任务 T140 刚归档, listTasks 只剩排队 T80, 被当"活跃任务"判范围漂移) ③ls|head 词面命中但并未下"不存在"结论(词面提醒合理, 不计缺陷)。另查实: analysis-then-edit 旧正则含"检查/分析"等词, "检查一下并修复"这类指令句也命中; advisor 的 steer 消息以 user 身份触发 before_agent_start 会覆盖 lastPrompt(按 pi 文档推断, 本会话未实际触发)
- 改动(6 文件): detector.ts(editStreaks 按文件 Map / writtenPaths / isAnalysisPrompt: 注入标头排除 + 行动指令与分句祈使排除 / matchDetail 返回脱敏触发摘要) · index.ts(sessionTaskContext 替代 activeTaskLines; dropDuplicateHits; emitLessons: 即时段 + agent_end 回合末合并段, 每 run ≤2 段; 索引只装载 high/critical/本项目; reminder_log 写入) · advisor.ts(prompt 任务口径 + drift 说明; 起草查重; loggedCall 包装四类拨号) · task.ts(sessionTaskContext; 排队 >7 天只计数) · db.ts(reminder_log/call_log + reminderStats + findDraftDuplicate) · commands.ts(/memory log|noise|useful)
- test.mjs 75/75(原 53, +22: 三检测面 6 + isAnalysisPrompt 7 + 两路去重 1 + 起草查重 2 + 任务口径与排队折叠 3 + 日志 3)
- headless 真会话冒烟(`pi -p --no-session`, 临时目录, 新代码): 让模型执行 `ls … | head -3` → 规则段即时段注入并落 reminder_log(L3 rule, trigger=`seg=即时 bash «ls …»`) → advisor 拨号 1500ms 成功落 call_log, 未重复 lesson-hit; 输出无 error, 退出码 0; 冒烟产生的 reminder_log 行与 hit 计数已回退(call_log 保留 1 条)
- 命令层 node 直测: /memory log、noise、stats.reminders 正常。**踩坑**: 首版 listReminders 用真值判断, 空串(ephemeral 会话)被当"全部会话", `/memory noise` 会误标全部 — 改为 `=== null` 才取全部, ephemeral 会话拒绝标注
- 库内清理(备份 backups/pre-fix-20261130-0927xx/): pending 精确重复(同 scope 同 pattern)归档 18 条 68→50(如 sleep×13 留最早 1 条); l:draft-20261129155408-thb 去 detector(原 pattern `周报|work-log` 过宽); facts 归档"已固定 -t 48"(被绑核实测取代) 75→74
- 未验: /reload 后 TUI 实战(漂移误报率、回合末合并段在流式会话的送达、/memory 命令显示)
- 未做(待拍板): 67 服务器相关 10 条 facts 未改 scope(recall 工具只查 global+当前项目, 改后其它项目会话查不到); severity 未动(设计规定手动门; 高命中零失败候选: sleep-long-wait 243/1、edit-before-read 195/0、ls-head-false-absence 82/0、consecutive-edit 73/0、nohup-silent-launch 76/1、rules-file-edit-guard 44/0); no-task-ledger 的 sawTaskCall 会话级永久静默(范围外); 同一目录多会话并行时 add when=now 互相顶替(T141 做到一半被另一会话的 T142 顶回排队, 本会话无法划步)

## M9 DSH 插件移植验证结论(2026-12-01)

- 目标与拍板: 用户拍板"移植成 DSH 插件让当前 DSH 会话也有三库"(与 pi 共用同一份 `~/.local/state/carliber-memory/`); todo/task 双轨问题拍板 b(no-task-ledger 把 DSH todo_write 视同已登记)
- DSH API 调研(读 app.asar 内 0.2.2-rc.5 源码, 子代理产出): 工具=ctx.tools.register(parameters=受控 JSON Schema 子集, **output.schema+render 强制**, render 产出模型可见 content) / 系统提示=systemPrompt.section(order 排序, 文本函数每次组装求值) / 每轮注入=agent.inject(不唤醒)与 agent.steer(唤醒), 消息= user 角色+source.kind 自标 / 工具拦截=tools/pre-execute waterfall(**只 allow/deny/cancel/ask, 参数不可改写**) / 持久事件(含 turn/end、compaction/*、user/message)只有 session/event 总线 / 斜杠命令=ctx.commands.register(Host-only 即可, 文本只进 UI) / 存储=插件进程内 node:sqlite 可直接用(Electron 44/Node 24, 发行版自用先例) / 会话 cwd=session.header.cwd
- 映射决策: pi session_start→agent/created(开账+归位+结算异常会话); tool_call(L6 硬闸)+tool_execution_start→tools/pre-execute(先 next() 再 deny, gate→行为采集→noteToolStart); turn_end×2+agent_end→session/event 的 turn/end(软注入→合并段→advisor 拨号); session_shutdown 结账→agent/disposed(就地取末条 assistant 文本写 sessions 表, 免解 zstd 会话日志); before_agent_start 的 sections→agent-scoped systemPrompt.section(每 agent 一份, 文本闭包该会话 slug); 压缩族→compaction/start|end(挂起重放)
- 多会话架构: DSH 单 Host 进程多会话, extension 模块全局(detector/task)靠 bind() 会话切换时重绑(resetDetector+openLedger); DSH 层状态(injected/advisorNoted/turnActions…)按 sessionId 入 Map
- 验证:
  - 模块加载: Electron RUN_AS_NODE 原生跑 .ts(Node 24 类型剥离, extension 模块间 .ts 后缀显式 import 天然合规), index.js→extension/*.ts 直通
  - mock 全链路 probe/dsh-smoke.mjs 11/11: 7 工具注册/5 命令注册/装载段+台账段 section/普通工具放行/真实 advisor 拨号(call_log ok=1)/软注入 1 条/会话状态 slug/结账落库/`/memory stats`/`/tasks`; (rm -rf / 探针未被硬闸——库内无 critical+detector 教训, 与 pi 行为一致)
  - 安装: plugin_manager install_bundle(仓库根为 bundle 包, link 安装)→application=applied(HMR); 本会话(装前已开的会话)工具面即时出现 7 工具, 真实调用 `recall` 返回 3 条 facts——真宿主进程+真库端到端 ✓
  - todo_write 视同登记: node 直测 noteToolStart('todo_write') 后 3 次 bash 不再 nag; test.mjs 74/75(唯一 FAIL 为 reminderStats 既有环境耦合: 测试假设库内无近 1 天注入, 真实库 11-30 晚间 21 条落在窗口内; 与本次改动无关, 11-30 当天跑为 75/75)
- 未验(需用户配合): 新会话的系统提示装载段与 /memory 斜杠命令显示(本会话 agent 先于安装创建, 无 sections; 命令在 Web 斜杠菜单); detector 的 todo_write 改动需重启 Desktop 生效(模块根不在 HMR root)
- 已知简化(v1): injected 去重不跨 Host 重启重建(重启后允许教训重注入一次); 结账摘要=末条 assistant 文本截断(非拨号概括); 起草/跳过通知降级为 reminder_log L0 流水; 并发会话交替时 detector 的编辑追踪互相重置(精度损失不影响正确性)

## M10 ZCode 插件移植验证结论(2026-12-01)

- 目标与拍板: 用户拍板"让它适配所有智能体"; 宿主盘点(pi/DSH/ZCode 在用, claude/codex/gemini 等本机未装)→ 本期=ZCode 全量宿主 + 通用 MCP 接入层, 三宿主一份数据; ZCode 内置记忆(memoryEnabled, 目录当时为空)与三库重叠, 插件抽查通过后关闭
- ZCode API 调研(官方 zcode-guide 6 篇 SKILL + plugin-creator 规范 + zcode.cjs bundle 交叉验证, 子代理产出): 插件=.zcode-plugin/plugin.json+hooks/hooks.json+commands/+.mcp.json, 本地市场 marketplace.json+UI 安装(user 级); **hook 恰 7 事件**(SessionStart[matcher: startup|resume|fork|clear|**compact**]/UserPromptSubmit/PreToolUse/PermissionRequest/PostToolUse/PostToolUseFailure/Stop), **无 SessionEnd/PreCompact**; deny=PreToolUse 输出 hookSpecificOutput.permissionDecision:"deny" 或 exit 2; additionalContext=SessionStart/UserPromptSubmit 注入通道; **自定义工具唯一通道 MCP**(命名空间 mcp__carliber__*); hook 逐事件起独立 shell 命令(无内存状态); 输出 JSON strict(多一键整体作废); 模板变量 ${ZCODE_PROJECT_DIR} 仅插件级 MCP 展开
- 内核唯一改动(计划外小改, 已向用户报备): detector.ts 纯增量 +snapshotDetector()/restoreDetector()——hook 逐事件进程没有内存状态, readPaths/editStreaks 等模块私有集合不导出就无法跨进程恢复, 不恢复则 edit-before-read 每轮误报; test.mjs 固化 7 断言。其余内核零改动(工具词表归一在宿主层: TodoWrite→todo_write/Task→agent/ApplyPatch→edit/file_path→path, 同 DSH pushAction 先例)
- 设计决策: ①台账 key=zcode:<项目slug>(项目级, M7"任务归项目"口径; 同项目并发会话共行, 精度损失同 DSH 先例) ②hook 状态文件 STATE_DIR/zcode/<session_id>.json(detector 快照+injected 去重+pendingQueue+turnActions, 原子写 tmp+rename)——injected 去重持久化**优于 DSH v1 的不重建** ③注入通道: Stop(≈turn_end)攒 queue, 下次 UserPromptSubmit flush(urgent 审查打断在前; L4/L5 无 steer 通道降级为下轮开头注入) ④hooks.json/MCP args 用**仓库绝对路径=活源**(与 pi symlink/DSH link 纪律一致; 缓存副本只装清单壳; 仓库挪位需重装) ⑤PreToolUse matcher 限 Bash|Read|Write|Edit|Grep|Glob|TodoWrite|Agent|Task|ApplyPatch(控每次工具调用 ~百 ms 级 node 进程开销), PostToolUse 只挂 Bash ⑥结账: 无 SessionEnd→Stop 机会性落 summary, ended_at 由任一宿主下次 settleStaleSessions 收账(与 DSH 异常结束同路径) ⑦mcp-server.mjs 裸 JSON-RPC stdio 零依赖(~180 行, initialize/tools/list/tools/call/ping, 逐行帧+串行 promise 链), 沉淀拨号 onArchived 异步同款
- 验证:
  - extension/test.mjs 82/82(75+7 快照断言); **顺手修环境性 flake**: reminderStats 全局统计, 真实库近 1 天 50 条流水使 total===2 绝对断言必炸(M9 记录的"74/75"同因)→ 改基线相对断言(pre/post 差值)
  - probe/zcode-smoke.mjs 24/24: 缺省自拷真实库→清数据留 schema(内核不建 lessons/facts 表, 同"临时副本"惯例)→造数; session-start 装载段+台账段 additionalContext / pre-tool 放行+critical 硬闸 deny+L6 流水 / edit-before-read 命中经状态文件跨进程 / post-tool 退出码补记 / prompt 空队列无输出 / stop 软注入入队+**advisor 真实拨号 call_log ok=1**+sessions 摘要 / prompt 队列 flush / compact 清去重 / mcp initialize+tools/list 7 工具+recall/task add/list/diary/retain 真调用
  - dsh-smoke 11/11 复跑(临时副本): 内核增量无回归
  - 踩坑三则: ①lib.mjs 漏 import writeFileSync→saveState ReferenceError 被 try/catch 静默吞(hook fail-open 放大静默性, spawnSync stderr 必须显式看) ②insertLessonDraft severity 钳到 high(起草上限纪律)→critical 造数须 SQL 直升 ③内核不建表, 冒烟临时库必须拷真实库取 schema
- 未验(需用户 UI 配合): 市场安装(仓库根路径)+重启后真实会话抽查——mcp__carliber__recall 返回真数据 / SessionStart 装载段可见 / /memory /tasks /lesson 命令可用; 通过后设置里关闭 ZCode 内置记忆(memoryEnabled=false, `~/.zcode/cli/memories/` 弃用不改删)
- 已知简化(v1): 无 SessionEnd(结账靠跨宿主收账+摘要机会落); L4/L5 降级下轮注入; 装载段会话级一次性(中途新增 facts 不热更); 台账 key 项目级(并发会话共行); advisor 凭据沿用 ~/.pi/agent/*; sessions/projects 两命令不做; 命令/清单改动需 bump version+市场刷新(缓存副本), hooks/MCP 活源即时生效

## M11 记忆系统优化三件套验证结论(2026-12-01)

- 起因: 用户要求"找记忆相关论文/权威项目对比分析能否优化"; 8 方向 20+ 来源调研(Mem0 arXiv:2504.19413 两阶段 ADD/UPDATE/DELETE/NOOP、Zep arXiv:2501.13956 双时态 KG、A-MEM arXiv:2502.12110 Zettelkasten、MemGPT/Letta 自编辑+分页、MemoryBank arXiv:2305.10250 艾宾浩斯衰减、HippoRAG arXiv:2405.14831、ExpeL arXiv:2308.10144 跨轨迹教训、Anthropic agent memory 组件论、MemOS arXiv:2507.03724)。对标结论: 骨架(CoALA 四类记忆/读一条管线/写一条管线)与领域同构, 五个差距取 P1 三件, P2 两件(recall 分词 OR / failure_log 簇批量开采)留观
- 设计决策:
  - 预算只裁装载段注入, 不动 factsForLoad(settle/consolidate 的拨号入参是给 LLM 的参考资料, 非注入预算问题); 排序键 updated_at 降序(recall++/settle 触碰会浮起); 首条必收(即便超预算); FACTS_LOAD_BUDGET=1600 字符
  - 休眠纯计算不落库(零新状态); 判据 hit≥20 && failure===0 && severity!=="critical" && (last_failure_at ?? created_at)≥30 天; critical 豁免=用户钉死的最 hot 层; 苏醒=记 failure(bumpLessonCounter 刷 last_failure_at)或 /lesson fail; 只裁装载索引——规则段/软注入/L6 硬闸/advisor 教训索引全不变(行为真发生照常命中, 这本身就是"休眠教训还有用"的证据)
  - 闸门口径: consolidateDue 用 scope 精确(与 diarySince 同口径); 无 log → active≥12 首触; 有 log → 24h 间隔外且 created_at>last 的新增≥8; maybeAutoConsolidate 挂归档沉淀后(四处: pi/dsh/zcode settleTaskFacts + mcp-server onArchived), 失败静默不阻断归档; 手动 /memory consolidate 不走闸门
  - 文献明确不采纳: KG+PPR(HippoRAG/Graphiti, 个人规模收益负+违背零依赖)/向量检索(守 5000 条 YAGNI 纪律)/Mem0 自动 DELETE(矛盾双条+人工裁决是特性)/MemOS MemCube(微调场景)
- 内核改动: db.ts(+3 函数+3 常量组; Fact/Lesson 接口补 updated_at/created_at 映射——排序与休眠锚点需要, 原先 SELECT * 拿到但 rowTo* 丢弃) / advisor.ts(+maybeAutoConsolidate, import 扩 4 个 db 符号) / 三宿主 buildOpenSection 同构小改(pi index.ts:159 / dsh state.js:122 / zcode lib.mjs; 尾行"…另有 N 条更早记忆未装载, 需要时用 recall 查询") / pi commands.ts + dsh commands.js /memory dormancy(用法串与 description 同步) / zcode memory.md 补一句边界
- 验证:
  - test.mjs 95/95(+13): 预算 3(最新必收即便超预算/首条吃满后截断+更旧出局/预算足够零隐藏)、休眠 5(锚点 fallback created_at/failure 苏醒/critical 豁免/新建不休眠/hit 不足)、闸门 4(无 log<12 false/无 log≥12 true/旧 log 出间隔+新增≥8 true/新 log 24h 内 false)
  - **踩坑**: 预算断言首版用绝对值(hidden===2), 真实库跑挂——factsForLoad 是 scope IN ('global', scope), global 30+ 条真实 facts 混进排序与 hidden 计数; 教训: 内核测试凡跨 scope 口径的函数, 断言一律相对化(与 M9 reminderStats flake 同根: 测试跑在真实库上)
  - zcode-smoke 28/28(+4): 3 条 700 字探针→装载段出现尾行+开场的"冒烟事实"被截出(排序在长探针后, 演示预算真实生效); 造旧 consolidation_log+8 新增→maybeAutoConsolidate **真实拨号** consolidation_log 1→2+reminder_log L0 consolidate 流水
  - dsh-smoke 11/11 复跑(临时副本)无回归
- 未验(需日常使用观察): 休眠名单实际收紧效果(预期首批: edit-before-read 195/0、ls-head-false-absence 82/0、consecutive-edit 73/0 等规则覆盖型教训退出索引, M8 名单)/自动梳理首触发时机(本项目 active facts 当前 <12, 等 settle 攒到阈值)/装载段 token 实际降幅(本会话 ~2500 → 预期 <1600+diary+索引)

## M12 任务台账防积压四件验证结论(2026-12-05)

- 起因: 用户反馈排队任务堆积。真库实证(tasks.db): done 176 条平均 2 小时完成, cancelled 9 条里 6 条为 12-04 手工批量作废的 zhpt-ju 陈账(74/77/123/126/127/184, 建→废 1~16 天), 另 T190 被 T191 取代成死账; 根因=排队无老化出口/active 卡死挡 continue/顶替取代无痕/cancel 单条
- 设计决策:
  - 陈旧度锚点 `coalesce(updated_at, created_at)`: 顶替(回排队)/step/continue/update 均 touch updated_at——反复延期的任务不永久陈旧; 降级**不** touch(保留年龄证据, 降级即进分诊行)
  - 阈值: 排队分诊 14 天(QUEUED_TRIAGE_DAYS, 与既有 7 天藏标题分层: 7 天降噪/14 天促决策); active 自动降级 7 天(ACTIVE_STALE_DAYS), 判据=无 step/continue/update 且无任何会话近 7 天接手(task_sessions.joined_at), 本会话恢复接手(curTaskIds)豁免——刚 resume 可能正要做
  - 取代警告纯提示不自动 cancel(守删除守卫): 归一化(小写+去标点)后包含(≥4 字防短题误撞)或 bigram Dice≥0.5, 命中附"Txxx「标题」— 若属取代关系请 cancel 旧的"
  - 批量 cancel 仅 cancel 放开数组(其余动作继续单 id, executeTaskAction 统一拒绝); 三宿主 schema 同步: pi typebox Union / DSH+ZCode JSON Schema anyOf
- 验证:
  - test.mjs 101/101(+8): A 分诊行(⚠ 行含 T+id+天数+拍板提示) / B 降级(8 天前 active+joined_at 背景化 → demoteStaleActive 返回 [{id,days:8}] 且转 queued; 降级后排队任务 continue 启动成功) / C 取代警告两条路径(bigram Dice: 月度职工数据分析对比检查 vs 重设计; 包含: 检查 vs 检查(补充)) / D 批量 cancel 传 [id1,id2] 双作废 + 非 cancel 动作数组拒绝 + fmtTasks 含 "(Nd 未动)"
  - 既有断言修正 1 处: "排队超 7 天只计数" 造数原只回写 created_at, 现同时回写 updated_at(陈旧度口径改为最后活动时间, 语义不变)
  - zcode-smoke 28/28(含 mcp tools/call task add/list 真调用, anyOf schema 过 MCP 协议); dsh-smoke 11/11; pi -p 真实工具调用(新 Union schema)返回"无进行中/排队任务"正常
  - 真库只读(openLedger+taskLedgerSection, zhpt-ju): 进行中行正常无排队→无分诊行, fmtTasks "(0d 未动)" 年龄正确
- 未验(需日常观察): flai T122(11-24 起 active, 停滞 10 天)下次 flai 会话开账应触发自动降级+notify——首次跨项目实证点; 分诊行对实际积压消化的转化率

## M13 项目→任务两层 + 自动归类验证结论(2026-12-07)
- **classify 纯函数**(test.mjs +11, e2e 独立 9 项): 名字完整出现 1.00 / 别名 0.85 / 描述召回率(「职工台账电子化存储查询」vs zhpt-ju 描述 → 0.75, dice 旧法仅 0.10) / paths 精确 1.00 深子目录衰减 ≥0.4 / git 根名==项目名 0.90 / 显式别名 1.0 / 都不中 NULL / 停用词不乱归 / 显式未注册 → 拒绝。**两条回归**: git 根不进所有项目候选(修前 rust-pet 目录任务被排前的 zhpt-ju 以 1.0 抢走); 路径与语义冲突时 reason 说明两边
- **test.mjs 115/115 两遍幂等**(副本库): 原台账用例改为显式注册 `__test__` 项目 + add 传 project(新模型不再自动建壳); 文案断言随注入段/widget 改为全库计数
- **e2e-t213.mjs 37/37**(假 pi 桩捕获 registerCommand, 直调 handler; 副本库): project add 带 kind/desc/alias/path · 同名更新 · 非法名/kind 拒绝 · task add 四条归类路径+未注册拒绝 · move 三向 · list 跨项目分组+别名过滤 · 同会话接手 2 项目互不排斥+注入段/widget 双显 · diary 指定项目/同会话相似合并(outcome+minutes 补写, local_date=YYYY-MM-DD)/不同项目不合并/update/merge 删源/list 带工时 · /memory diary add --project --outcome --min · list 按本地日分组 · edit · worklog 只含 kind=work+工时汇总+--all · project rm 有任务拒绝
- **真库迁移**(migrate-apply.mjs, 备份 backups/T213-apply-20261207-105120): 先副本 dry-run→真跑→幂等重跑三遍验; 真库: 项目 46→12(7 work+5 personal), 删 13 Windows 壳+tongxl+work 本体, tongxl 42 条归 16/NULL 26, work 2 条(T212→NULL), diary 165 条回填 project_id; 自检 tasks=211(动态基线) 0 孤儿 0 FK 违规; 预览抽查发现 T25 错分(HmisRtk 试点归到 zhpt-ju) → move 修正。副本暴露并修: sessions.project_id 仍 NOT NULL(schema 迁移补重建) / 自检硬编码 200 任务(pi 在跑库会变 → 动态基线) / 热拷贝含 WAL 不一致 → 改 `.backup` 快照
- **diary-dedup.mjs**: dry-run 列 23 组逐组人工复核, 21 组真重复(task 归档条+手写条同事件), 排除 2 组(#66 安装技能 vs 修模型 / #149 分析根因 vs 实施改造 = 不同事件); 真库并 23 条 184→161, 并后 outcome 拼接双方结论验证通过
- **/reload 后真库只读核**: cwd=~/work 默认项目 null(不再造壳); 注入段 3 进行中分属 rust-pet/zhpt-synchmislj/carliber-memory 各带标; /memory project list 12 条带 kind+描述+别名+路径; worklog 只含 document/zhpt-synchmislj, 按 2026-12-07 本地日分组(非 UTC 12-06)
- **过程纠错**: 迁移前 6 条 queued 显示消失, 查 done_at 同为 02:35:20Z 批量 → 用户另一会话手工 cancel(迁移前备份已 cancelled), 非迁移所致
- 未验: dsh/zcode 宿主侧 diary 仍按旧 scope 归属(记收尾); 真实会话 `/memory project add` 新项目后的归类表现
- **三宿主冒烟(分开副本, 同副本串跑会因 smoke 插的 draft 教训 id 排序靠前污染 test.mjs 的 3 条 detector 断言)**: zcode-smoke ALL PASS(修: openLedger 无默认项目时 projectSlug 退回 basename(cwd) — 否则 detector `listActiveLessons("")` 装不到宿主按 cwd 名插的 scope 教训; smoke `task list` 正则随跨项目分组格式改); dsh-smoke ALL PASS
