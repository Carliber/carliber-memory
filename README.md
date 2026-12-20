# carliber-memory

Agent 认知存储 **v7**: 接得上(项目任务衔接 + 同目录/同项目最近会话) · 找得到(recall 七类检索: 会话/任务/日记/记忆/教训/项目/对话原文 FTS5, 关键词+语义双路, 改述可命中, 给文件路径不扫目录) · 不再犯(纠正信号引导起草教训, 过门禁即生效, 命中自动注入) · 看得清(每轮对话带模型归属 + 写入记录带 writer_model)。
**一个内核、三个宿主、一份数据** `~/.local/state/carliber-memory/memory.db`(单库 SQLite WAL; 六张记录物理表 tasks/facts/diaries/lessons/projects/notes, data JSON 关键字段以 STORED 生成列展开成真列可直接查; `events` 事件源可回放可撤销; `messages` 逐轮原文单表 + FTS5 trigram; `embeddings` + `embeddings_vec`(sqlite-vec)语义向量, KNN 双路召回)。
**零远程模型**: 记忆系统自身运行时不发任何外部 HTTP 请求; 判别走本地离线 bge-reranker(缺失即禁用语义通道, 词面/常驻/硬闸不受影响); 语义向量走本地离线 bge-small-zh-v1.5 Q8 512 维(`npm run download-models` 一次性安装, 下载走 hf-mirror; 模型缺失退纯关键词)。
设计: [docs/DESIGN-v7.md](docs/DESIGN-v7.md)(v6 稿 `docs/DESIGN-v6.md`)、会话上下文 [docs/DESIGN-context.md](docs/DESIGN-context.md)。旧 v5 实现与文档已归档到 `archive/v5/`(不再维护)。

| 宿主 | 目录 | 安装形态 | 生效方式 |
|---|---|---|---|
| pi | `extension/`(入口 `extension/index.ts`, 共享内核 `extension/core/`) | symlink → `~/.pi/agent/extensions/carliber-memory` | **重启 pi 或 /reload**(/new 不重载); 核对装载段首行指纹 |
| DeepSeek Harness | `dsh-plugin/` | 仓库根 bundle link → `~/.dsh/profiles/desktop` | 重启 Desktop |
| ZCode | `zcode-plugin/`(hooks + MCP) | 仓库根 `marketplace.json` → 插件市场安装 | hooks/MCP 是仓库绝对路径=活源 |
| 任意 MCP-capable 宿主 | `zcode-plugin/mcp-server.mjs` | MCP 配置加一条 stdio 命令 | — |

## 目录

- `extension/core/` — 共享内核(纯函数/无模块级全局; 宿主零判定):
  `base.ts`(单库 schema/六表拆分/沙箱守卫/指纹/脱敏) · `store.ts`(六表路由/事件回放/undo/meta) · `scope.ts`(项目 ID 唯一作用域) ·
  `lessons.ts`(门禁/通道/配额/升降级/常驻/梳理/否决) · `facts.ts`(facts+diary) · `tasks.ts`(任务台账) ·
  `observe.ts`(SessionState/规则段/信号) · `judge.ts`(本地 bge 判别) · `embedding.ts`(本地 bge-small-zh 语义向量) · `vec.ts`(sqlite-vec 存取/异步队列/回填) · `compile.ts`(装载段 ≤4000 含头尾/尾段锁定) ·
  `snapshot.ts`(装载装配) · `handoff.ts`(交接六字段+项目任务衔接) · `recall.ts`(七类检索) · `prefetch.ts`(自动预取) · `messages.ts`(逐轮原文+模型归属) · `actions.ts`(系统动作推送) · `texts.ts`(5 命令) · `context.ts`(会话上下文笔记/段渲染) · `paths.ts`
- `extension/index.ts` — pi 宿主(事件接线 + 10 工具) · `extension/settle.mjs` — 退出结账
- `dsh-plugin/` — DSH 宿主(index/state/tools/commands)
- `zcode-plugin/` — ZCode 宿主(hooks + mcp-server + commands)
- `tests/` — 13 组断言(lessons/records/compile/observe/surface/context/v7/panel/autonomy/vec/vec-off/migrate/zombie) · `probe/` — dsh-smoke / zcode-smoke
- `run-tests.sh` — 唯一测试入口(默认 CARLIBER_NO_EMBED=1 跑得快; vec.test.ts 自删该变量真跑模型) · `download-models.mjs` — 一次性语义模型安装
- `docs/DESIGN-v7.md` · `docs/DESIGN-v6.md` · `docs/DESIGN-context.md` · `archive/v5/`(旧实现/旧文档)

## 用户看到什么

- 装载段(≤4000 字符, 含头尾): 指纹行 → 常驻教训 → 项目台账 → 项目任务衔接(同 cwd 最近会话 + 跨 cwd 同项目 1 条) → 项目记忆 facts → 近 3 天本 scope 日记 → 教训计数行(不列名单) → 自上次以来系统动作推送
- 预取段 `carliber-prefetch`: 用户消息含项目名/关键词命中 → 自动贴 [记忆预取] 段(≤600 字符, ≤3 条)
- 命令 5 个查看类: `/tasks` `/projects` `/memory`(一屏) `/memory find <关键词>` `/memory log [N]` `/worklog` `/context [list|clear]`
- 工具 10 个: `task` `project` `retain` `recall` `forget` `resolve` `diary` `memorize-lesson` `context_note` `context_compact`
- 会话上下文: 压缩时机由模型调 `context_compact` 自决(本轮结束后轮间执行, 不打断任务, 摘要归 pi 原生); 重要内容用 `context_note` 原文外存 `records` kind=note; 每次 run 从 `before_agent_start` 独立 section `carliber-context` 注入(预算 2000 字, 压缩后自动重新出现)
- 无审批、无钉常驻、无名单、无上限思维; 被纠正 → 教训自动生效并在下次开口告知; 「这条不对」→ 一句话撤下 30 天不加回; 自动变更可 `revert` 回滚

## 快速上手

```bash
npm install && npm run download-models                            # 一次性: 依赖 + 语义模型(~25MB, hf-mirror)
./run-tests.sh                                                # 唯一测试入口: 11 组, 空沙箱目录, 运行时零网络, 绝不碰真库
CARLIBER_STATE_DIR=$(mktemp -d) node probe/dsh-smoke.mjs      # 动了 dsh-plugin
node probe/zcode-smoke.mjs                                    # 动了 zcode-plugin(自建沙箱)
```

真库只读查询: `sqlite3 -readonly ~/.local/state/carliber-memory/memory.db`。
一次性真库脚本必须显式 `CARLIBER_ALLOW_REAL=1` 且 `sqlite3 memory.db ".backup <副本>"` 备份先行。
