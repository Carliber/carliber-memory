> ⚠ **已被 [docs/DESIGN-v5.md](docs/DESIGN-v5.md) 取代(2026-12-17)**: 本文件仅作历史留档, 与 v5 冲突处以 v5 为准。本文「自动行为/限制」段的行为描述已过时(拨号模型、pending、命令集); 事件映射表与安装/通用 MCP 接入仍有效, 现行行为以 v5 为准。

# Carliber memory(DSH 插件)(宿主手册)

Agent 认知存储: 教训(实时防错)/事实·偏好·决策(任务粒度)/日记·任务台账 三库 + 一条读管线(检索→仲裁→注入)与一条写管线(审查→沉淀)。本插件是既有 pi 扩展(`extension/`)的 DeepSeek Harness 移植, **共用同一份数据** `~/.local/state/carliber-memory/`(WAL 并发安全), pi 与 DSH 双宿主同库。

> ZCode 宿主层(第三宿主)与通用 MCP 接入见文末 §ZCode。

## 工具(模型可调)

- `task` — 项目任务台账: add(when=now|later 分诊)/continue(接手)/step/done/cancel/list; 每项目进行中 ≤1
- `retain` / `recall` / `forget` — facts 直写/查/归档(免审)
- `resolve` — 冲突事实裁决
- `diary` — 非任务工作流水
- `memorize-lesson` — 教训起草(→pending 待审批)

## 命令(用户斜杠菜单)

`/memory stats|facts|diary|lessons|search|approve|reject|resolve|consolidate|log|noise|useful`、`/lesson`、`/tasks`、`/sessions`、`/projects`

## 自动行为

- 每轮系统提示装载段: 本项目 facts(1600 字符预算, updated_at 降序, 溢出尾行提示走 recall) + 近 3 天 diary + 高危/本项目教训索引(休眠教训除外)
- 规则段: 教训关键词/内置检测面命中 → 软注入(每 run ≤2 段); severity=critical → 工具调用前硬闸(deny)
- 语义段: 每轮行为元数据拨 glm-5.3-flash 审查(脱敏: 只有工具名/路径尾/命令行, 永不含文件内容), 可 steer 插话纠正
- 任务归档/会话结束自动沉淀与结账; 归档沉淀后检查梳理闸门(24h 间隔+新增 ≥8 条才拨号自动 consolidate)

## 限制(v1)

- 数据目录固定 `~/.local/state/carliber-memory/`(如需改, 启动 DSH 前设 `CARLIBER_STATE_DIR`)
- advisor 拨号凭据沿用 `~/.pi/agent/{models-store,auth}.json`
- 多会话共用一个 Host 进程: 会话切换时重绑模块状态, 并发会话的 detector 编辑追踪会互相重置(精度损失, 不影响正确性)
- Host 重启后教训注入去重集合重建, 允许重注入一次
- 无 pi 侧 UI 通知/widget 等价物; 流水查 `/memory log|stats`

---

# ZCode 宿主层(M10)

ZCode(插件体系: hooks + MCP)第三宿主, 真源 `zcode-plugin/`, 与 pi/DSH 共用同一份三库。ZCode 无插件内常驻模块: **hook 逐事件起独立进程**, 会话状态(detector 快照 + 注入去重集 + pending 注入队列)落 `STATE_DIR/zcode/<session_id>.json`(原子写), 经 `detector.ts` 的 snapshotDetector/restoreDetector 跨进程传递。

M11 三件套(装载段预算/教训休眠/自动 consolidate)为内核行为, 三宿主同享; ZCode 侧装载段经 SessionStart hook 一次性注入, 预算尾行与休眠过滤同样生效, dormancy 展示命令在 pi/DSH 侧。

## 安装(user 级, 所有工作区生效)

1. ZCode → 设置 → 插件市场 → 添加市场 → 粘贴仓库根路径 `/Users/tongxl/personal-project/carliber-memory`(根 `marketplace.json` → `./zcode-plugin`)
2. 在该市场下安装 carliber-memory, 重启 ZCode 生效

- hooks/MCP 命令是**仓库绝对路径 = 活源**: 改 `zcode-plugin/` 代码即时生效, 免重装; **仓库挪位需重装**(hooks.json 与 mcpServers 的绝对路径失配)
- 只有 commands/*.md 与清单走 ZCode 缓存副本: 改命令文案需 bump version + 市场刷新 + 插件 Update

## 事件映射(pi → ZCode)

| pi / DSH | ZCode | 说明 |
|---|---|---|
| session_start / agent/created | SessionStart(startup/resume) | 开账+收陈账+装载段 additionalContext; 装载段会话级一次性 |
| session_compact / compaction/end | SessionStart(source=compact) | 清注入去重, 允许重注入 |
| tool_call 硬闸 / tools/pre-execute | PreToolUse(permissionDecision:"deny") | matcher 限核心工具控进程开销; 失败 onError:allow(fail-open) |
| tool_execution_start/end | PreToolUse + PostToolUse | 退出码从 tool_response 多路试探; PostToolUse 只挂 Bash |
| before_agent_start / user/message | UserPromptSubmit | 喂 lastPrompt + flush pending 注入队列(urgent 在前) |
| turn_end×2 + agent_end | Stop(每轮回复结束) | 软注入入队 + advisor 真实拨号 + 会话摘要机会性落库 |
| sendMessage 注入 | pendingQueue → 下次 UserPromptSubmit additionalContext | 去重集持久化在状态文件(优于 DSH v1) |
| session_shutdown / agent/disposed 结账 | 无对应事件 | 跨宿主 settleStaleSessions 收账(任一宿主下次会话开始) |
| registerTool×7 | MCP: `mcp__carliber__{task,retain,recall,forget,resolve,diary,memorize-lesson}` | ZCode 自定义工具唯一通道 |
| registerCommand×5 | commands/{memory,tasks,lesson}.md | 薄命令(指示模型调 MCP 工具); sessions/projects 不做 |

## 限制(v1)

- 无 SessionEnd/PreCompact hook: 结账走跨宿主 stale 收账; L4/L5 审查打断降级为下轮开头注入(无 steer 通道)
- 台账 key = `zcode:<项目slug>`(项目级, 与"任务归项目不随会话绑定"一致): 同项目并发 ZCode 会话共用台账会话行
- advisor 拨号凭据沿用 `~/.pi/agent/{models-store,auth}.json`(同 DSH)
- 审批(approve/reject)/梳理(consolidate)/统计(stats)仍在 pi/DSH 宿主命令族完成

## 通用 MCP 接入(任意 MCP-capable 智能体)

`zcode-plugin/mcp-server.mjs` 是宿主无关的: 任何支持 stdio MCP 的宿主(claude code / codex / gemini cli / cursor 等)在各自 MCP 配置加同一命令即得 7 工具:

```json
{
  "mcpServers": {
    "carliber": {
      "command": "node",
      "args": ["/Users/tongxl/personal-project/carliber-memory/zcode-plugin/mcp-server.mjs"],
      "cwd": "<项目根绝对路径>"
    }
  }
}
```

纯工具面(免审读写+台账+沉淀); 无 hook 的宿主没有自动装载段/规则注入/硬闸/结账。

