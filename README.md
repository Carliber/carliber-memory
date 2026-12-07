# carliber-memory

Agent 认知存储:教训 / 事实·偏好·决策 / 日记·任务台账三库 + 一条读管线(检索→仲裁→注入)与一条写管线(审查→沉淀)。**一个内核、三个宿主、一份数据** `~/.local/state/carliber-memory/`(WAL 并发安全)。

| 宿主 | 目录 | 安装形态 | 生效方式 |
|---|---|---|---|
| pi | `extension/`(内核 + pi 宿主层) | symlink → `~/.pi/agent/extensions/carliber-memory` | 重启 pi / `/reload` |
| DeepSeek Harness | `dsh-plugin/` | 仓库根 bundle link → `~/.dsh/profiles/desktop` | 重启 Desktop |
| ZCode | `zcode-plugin/`(hooks + MCP) | 仓库根 `marketplace.json` → 插件市场 UI 安装(user 级) | hooks/MCP 是仓库绝对路径=活源,改代码即时生效 |
| 任意 MCP-capable 宿主 | `zcode-plugin/mcp-server.mjs` | 各宿主 MCP 配置加一条 stdio 命令 | 见 [docs/DETAIL.md](docs/DETAIL.md) 通用接入节 |

## 目录

```
├── extension/        # 源码真源: 内核(db/advisor/detector/task/classify) + pi 宿主层(index/commands/settle) + test.mjs 语义固化 + e2e-t213.mjs 全链路
├── dsh-plugin/       # DSH 宿主层(index/state/tools/commands, import 同一内核)
├── zcode-plugin/     # ZCode 宿主层(hooks/ + mcp-server.mjs + commands/) · .zcode-plugin/ 为插件清单(契约路径)
├── probe/            # 研究探针 + dsh/zcode 冒烟脚本
├── docs/             # LEDGER.md 总账 · verification.md 验证流水 · DETAIL.md 宿主手册与通用 MCP 接入 · DESIGN-T213-two-layer.md 项目→任务两层设计
├── DESIGN.md         # v4 设计真源
├── AGENTS.md         # 本仓库开发纪律(agent 与人共用)
├── package.json · cordis.patch.yml · icon.svg · locale/   # DSH bundle 发布件(仓库根=包根)
└── marketplace.json  # ZCode 市场清单(须在市场根)
```

根上 5 个文件看着散,实际各被外部契约钉死:`package.json`+`cordis.patch.yml`+`icon.svg`+`locale/` 是 DSH bundle 的包根件(挪动=重装 DSH),`marketplace.json` 必须在市场根(挪动=ZCode 重新添加市场)——**都不要动**。

## 快速上手

```bash
node extension/test.mjs                        # 语义固化测试(改内核后必跑)
node extension/e2e-t213.mjs                    # 全链路端到端(需 CARLIBER_STATE_DIR 指向库副本)
CARLIBER_STATE_DIR=<临时副本> node probe/dsh-smoke.mjs   # 动了 dsh-plugin
node probe/zcode-smoke.mjs                     # 动了 zcode-plugin(缺省自拷真实库做沙箱)
```

测试/迁移脚本一律用 `CARLIBER_STATE_DIR` 指向 `sqlite3 <库> ".backup <副本>"` 的快照副本(热拷贝含 WAL 不一致), 不碰真库。一次性迁移脚本 `migrate-apply.mjs` / `diary-dedup.mjs` 已跑完留档, 备份在 `~/.local/state/carliber-memory/backups/T213-*`。

安装与验证流水、总账、设计:[AGENTS.md](AGENTS.md)(改动纪律)· [docs/LEDGER.md](docs/LEDGER.md)(总账)· [docs/verification.md](docs/verification.md)(验证明细)· [DESIGN.md](DESIGN.md)(设计)。
