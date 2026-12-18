# carliber-memory

Agent 认知存储 pi 扩展: 教训(按注入方式分类)/事实/日记/任务台账/会话交接 + 一条读管线与一条写管线。设计=[docs/DESIGN-v5.md](docs/DESIGN-v5.md)(v5, 2026-12-17), 验证流水=[docs/verification.md](docs/verification.md)。

## 结构

- `extension/` — **源码真源**(共享层 + pi 宿主层); 通过 symlink 安装到 `~/.pi/agent/extensions/carliber-memory`
  - 共享层(三宿主共用, 宿主零判别逻辑): `store.ts`(教训: 门禁/分类/配额/常驻/梳理) / `inject.ts`(装载段与注入决策) / `advisor.ts`(判别拨号) / `detector.ts`(规则段) / `handoff.ts`(会话交接) / `recall.ts`(五类检索) / `actions.ts`(系统动作推送) / `db.ts`(facts/diary) / `task.ts`(台账) / `classify.ts` / `gate.ts`(沙箱守卫) / `build.ts`(运行态指纹) / `paths.ts`
  - pi 宿主层: `index.ts`(事件接线 + 7 工具) / `commands.ts`(4 命令) / `settle.mjs`(退出结账)
- `dsh-plugin/` — DSH 宿主层(index/state/tools/commands)
- `zcode-plugin/` — ZCode 宿主层(hooks/lib + 5 hook + mcp-server + commands); hooks/MCP 是仓库绝对路径=活源
- `probe/` — 冒烟脚本(dsh-smoke / zcode-smoke)
- `docs/` — DESIGN-v5.md(现行设计) · LEDGER.md(总账) · verification.md(验证流水) · DETAIL.md(宿主手册; 事件映射仍有效, 行为描述已被 v5 取代)

## 改动流程

1. 改 `extension/`(真源); 宿主层只改接线
2. `./run-tests.sh` 全绿 — 唯一测试入口: 空沙箱目录, 内核自建 schema, 绝不碰真库(gate.ts 守卫); 动了宿主再跑 `CARLIBER_STATE_DIR=$(mktemp -d) node probe/dsh-smoke.mjs` 与 `node probe/zcode-smoke.mjs`
3. **改完必须在真实 pi 里核对指纹**: `/reload` 或重启 → 装载段首行 `[carliber-memory v5.0.0 · 代码 <hash>]` 的 hash 必须变 → 触发一次真实工具调用(如 `pi -p "用 bash 执行: echo hi"`)看新文案。**pi 是长驻进程, `/new` 不重载扩展** — 2026-12-17 实测: 改了 5 个 commit 用户进程 20 小时没跑过一行
4. git commit(本仓库即版本控制; message 里禁写「真实会话确认生效」除非核对过指纹)

## 关键纪律

- 全程只用判别模型: 主 67 qwen4(判别式 prompt), 兜底本地 bge-reranker; 不用推理模型(用户 2026-12-17)
- 教训零 pending: 门禁不过不落库, 过即 active; 用户否决是唯一人工输入(一句话 → rejectLesson)
- 经验库无序: 不列名单、不按时间/命中排序; 命中哪条出哪条
- 推送三原则: 有动作才说 / 说具体不说数字 / 中文标题不带 id
- 任何测试/探针/迁移脚本禁止打真库; 确需改真库的一次性脚本显式 `CARLIBER_ALLOW_REAL=1` 且备份先行; 对真库只读查询一律 `sqlite3 -readonly`
- 拨号一律判别式: 输入只有元数据(工具名/路径尾/命令首行), 永不含文件内容/代码段/凭据
