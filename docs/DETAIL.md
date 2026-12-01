# Carliber memory(DSH 插件)

Agent 认知存储: 教训(实时防错)/事实·偏好·决策(任务粒度)/日记·任务台账 三库 + 一条读管线(检索→仲裁→注入)与一条写管线(审查→沉淀)。本插件是既有 pi 扩展(`extension/`)的 DeepSeek Harness 移植, **共用同一份数据** `~/.local/state/carliber-memory/`(WAL 并发安全), pi 与 DSH 双宿主同库。

## 工具(模型可调)

- `task` — 项目任务台账: add(when=now|later 分诊)/continue(接手)/step/done/cancel/list; 每项目进行中 ≤1
- `retain` / `recall` / `forget` — facts 直写/查/归档(免审)
- `resolve` — 冲突事实裁决
- `diary` — 非任务工作流水
- `memorize-lesson` — 教训起草(→pending 待审批)

## 命令(用户斜杠菜单)

`/memory stats|facts|diary|lessons|search|approve|reject|resolve|consolidate|log|noise|useful`、`/lesson`、`/tasks`、`/sessions`、`/projects`

## 自动行为

- 每轮系统提示装载段: 本项目 facts + 近 3 天 diary + 高危/本项目教训索引
- 规则段: 教训关键词/内置检测面命中 → 软注入(每 run ≤2 段); severity=critical → 工具调用前硬闸(deny)
- 语义段: 每轮行为元数据拨 glm-5.3-flash 审查(脱敏: 只有工具名/路径尾/命令行, 永不含文件内容), 可 steer 插话纠正
- 任务归档/会话结束自动沉淀与结账

## 限制(v1)

- 数据目录固定 `~/.local/state/carliber-memory/`(如需改, 启动 DSH 前设 `CARLIBER_STATE_DIR`)
- advisor 拨号凭据沿用 `~/.pi/agent/{models-store,auth}.json`
- 多会话共用一个 Host 进程: 会话切换时重绑模块状态, 并发会话的 detector 编辑追踪会互相重置(精度损失, 不影响正确性)
- Host 重启后教训注入去重集合重建, 允许重注入一次
- 无 pi 侧 UI 通知/widget 等价物; 流水查 `/memory log|stats`
