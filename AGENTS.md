# carliber-memory

Agent 认知存储 pi 扩展: 教训/事实/日记/任务台账三库 + 读写管线。设计=[DESIGN.md](DESIGN.md), 验证流水=[docs/verification.md](docs/verification.md)。

## 结构

- `extension/` — **源码真源**(内核+pi 宿主层); 通过 symlink 安装到 `~/.pi/agent/extensions/carliber-memory`(改完重启 pi 生效)
  - index.ts(事件编排+工具) / db.ts(三库) / advisor.ts(拨号) / detector.ts(规则段匹配) / task.ts(台账) / commands.ts(命令族) / settle.mjs(会话结账)
  - test.mjs — 语义固化测试(改 db/advisor 后必跑: `node extension/test.mjs`)
- `dsh-plugin/` — **DSH 宿主层**(DeepSeek Harness 插件, 复用同一套 extension 内核与同一份数据); 仓库根即 bundle 包, 装在 `~/.dsh/profiles/desktop`(link 安装, 改完须重启 Desktop——模块根不在 HMR 范围)
  - index.js(事件编排) / state.js(多会话状态) / tools.js(7 工具) / commands.js(5 命令)
- `zcode-plugin/` — **ZCode 宿主层**(ZCode 插件: hooks + MCP, 复用同一套内核与数据); 仓库根 marketplace.json 为市场清单, ZCode UI 添加仓库根路径安装(user 级全局)
  - hooks/(lib + session-start/prompt/pre-tool/post-tool/stop) / mcp-server.mjs(裸 JSON-RPC, 7 工具) / commands/(memory/tasks/lesson 薄命令); hooks/MCP 命令是**仓库绝对路径=活源**(改代码即时生效, 仓库挪位需重装)
- `probe/` — 探针与实战脚本留档(poc-steer.ts / probe-advisor.mjs / dsh-smoke.mjs / zcode-smoke.mjs)
- `docs/` — 总账 LEDGER.md + 验证流水 verification.md + 宿主详情 DETAIL.md

## 改动流程

1. 改 `extension/` 下源码(真源, 不改 symlink 目标侧); DSH 侧只改 `dsh-plugin/`
2. `node extension/test.mjs` 全绿; 动了 dsh-plugin 再跑 `CARLIBER_STATE_DIR=<临时副本> node probe/dsh-smoke.mjs`; 动了 zcode-plugin 再跑 `node probe/zcode-smoke.mjs`(缺省自拷真实库做沙箱)
3. **冒烟必须含至少一次真实工具调用**(如 `pi -p "用 bash 执行: echo hi"`), 输出不截断、逐行看 error——纯问答轮只验证 import 层; pi 会吞 handler 异常照常执行工具, 工具成功≠handler 无错
4. 重启 pi(或 /reload)后 TUI 抽查 `/memory stats`; DSH 侧重启 Desktop 后新会话抽查
5. git commit(本仓库即版本控制)

## 关键纪律

- glm 拨号必 `thinking:{type:"disabled"}` 且 max_tokens≥200(reasoning 前缀吃 token)
- 教训预审分流(A2: advisor 起草 high 危/裸泛词 pattern→pending 人审, 其余直接 active; pending 攒≥5 条或 24h 装载段自动报清单), fact 免审
- 数据库在 `~/.local/state/carliber-memory/`, 不入版本控制; ZCode hook 逐事件起进程, 会话状态(detector 快照+注入队列)落 `STATE_DIR/zcode/<session_id>.json`, 经 detector.ts 的 snapshot/restore 跨进程传递
- ZCode 内置记忆(`~/.zcode/cli/memories/`, 客户端专属)与三库职能重叠, 插件验证通过后应关闭(memoryEnabled=false); 插件永不写该目录
