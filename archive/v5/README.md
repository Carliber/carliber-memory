# carliber-memory

Agent 认知存储 v5: **接得上**(新会话开场知道上个会话做到哪、东西写在哪个文件) · **找得到**(recall 五类检索: 会话/任务/日记/记忆/教训, 给文件路径不扫目录) · **不再犯**(纠正即教训, 零审批, 命中自动注入)。**一个内核、三个宿主、一份数据** `~/.local/state/carliber-memory/`(WAL 并发安全)。设计: [docs/DESIGN-v5.md](docs/DESIGN-v5.md)。

| 宿主 | 目录 | 安装形态 | 生效方式 |
|---|---|---|---|
| pi | `extension/`(共享层 + pi 宿主层) | symlink → `~/.pi/agent/extensions/carliber-memory` | **重启 pi 或 /reload**(/new 不重载); 核对装载段首行指纹 |
| DeepSeek Harness | `dsh-plugin/` | 仓库根 bundle link → `~/.dsh/profiles/desktop` | 重启 Desktop |
| ZCode | `zcode-plugin/`(hooks + MCP) | 仓库根 `marketplace.json` → 插件市场安装(user 级) | hooks/MCP 是仓库绝对路径=活源 |
| 任意 MCP-capable 宿主 | `zcode-plugin/mcp-server.mjs` | 各宿主 MCP 配置加一条 stdio 命令 | 见 [docs/DETAIL.md](docs/DETAIL.md) |

## 用户看到什么

- 开场装载段(≤4000 字符): 指纹行 → 常驻教训 → 最近 3 个同目录会话的衔接(目标/停在哪/未决/产物; <2 分钟冒烟会话不进) → 项目记忆 → 近 3 天日记 → 教训库计数(不列名单; 有待裁决冲突时加一行) → 自上次以来系统做了什么
- 命令只有 4 个查看类: `/tasks` `/projects` `/memory`(一屏) `/memory find <关键词>` `/memory log` `/worklog`; 工具 7 个: task / diary / retain / recall / forget / resolve / memorize-lesson
- 没有审批、没有钉常驻、没有噪音标注: 被纠正 → 教训自动生效并在下次开口时告知; 说「这条不对」→ 自动撤下 30 天内不加回

## 快速上手

```bash
./run-tests.sh                                   # 唯一测试入口: 9 组, 空沙箱目录, 绝不碰真库
CARLIBER_STATE_DIR=$(mktemp -d) node probe/dsh-smoke.mjs     # 动了 dsh-plugin
node probe/zcode-smoke.mjs                       # 动了 zcode-plugin(缺省自建沙箱)
```

真库只读查询: `sqlite3 -readonly ~/.local/state/carliber-memory/<库>.db`。一次性真库脚本必须显式 `CARLIBER_ALLOW_REAL=1` 且 `sqlite3 "<库>" ".backup <副本>"` 备份先行。

安装与验证流水、总账、设计: [AGENTS.md](AGENTS.md)(改动纪律) · [docs/LEDGER.md](docs/LEDGER.md)(总账) · [docs/verification.md](docs/verification.md)(验证明细) · [docs/DESIGN-v5.md](docs/DESIGN-v5.md)(设计)。
