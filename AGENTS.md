# carliber-memory

Agent 认知存储 pi 扩展: 教训/事实/日记/任务台账三库 + 读写管线。设计=[DESIGN.md](DESIGN.md), 验证流水=[doc/verification.md](doc/verification.md)。

## 结构

- `extension/` — **源码真源**(内核+pi 宿主层); 通过 symlink 安装到 `~/.pi/agent/extensions/carliber-memory`(改完重启 pi 生效)
  - index.ts(事件编排+工具) / db.ts(三库) / advisor.ts(拨号) / detector.ts(规则段匹配) / task.ts(台账) / commands.ts(命令族) / settle.mjs(会话结账)
  - test.mjs — 语义固化测试(改 db/advisor 后必跑: `node extension/test.mjs`)
- `dsh-plugin/` — **DSH 宿主层**(DeepSeek Harness 插件, 复用同一套 extension 内核与同一份数据); 仓库根即 bundle 包, 装在 `~/.dsh/profiles/desktop`(link 安装, 改完须重启 Desktop——模块根不在 HMR 范围)
  - index.js(事件编排) / state.js(多会话状态) / tools.js(7 工具) / commands.js(5 命令)
- `probe/` — 探针与实战脚本留档(poc-steer.ts / probe-advisor.mjs / dsh-smoke.mjs)
- `doc/` — 总账 README.md + verification.md

## 改动流程

1. 改 `extension/` 下源码(真源, 不改 symlink 目标侧); DSH 侧只改 `dsh-plugin/`
2. `node extension/test.mjs` 全绿; 动了 dsh-plugin 再跑 `CARLIBER_STATE_DIR=<临时副本> node probe/dsh-smoke.mjs`
3. **冒烟必须含至少一次真实工具调用**(如 `pi -p "用 bash 执行: echo hi"`), 输出不截断、逐行看 error——纯问答轮只验证 import 层; pi 会吞 handler 异常照常执行工具, 工具成功≠handler 无错
4. 重启 pi(或 /reload)后 TUI 抽查 `/memory stats`; DSH 侧重启 Desktop 后新会话抽查
5. git commit(本仓库即版本控制)

## 关键纪律

- glm 拨号必 `thinking:{type:"disabled"}` 且 max_tokens≥200(reasoning 前缀吃 token)
- 教训必审批(draft→pending→approve), fact 免审
- 数据库在 `~/.local/state/carliber-memory/`, 不入版本控制
