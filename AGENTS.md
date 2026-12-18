# carliber-memory (v7)

Agent 认知存储 v7 — 单库事件源 + 纯函数内核 + 三宿主只接线。设计: `docs/DESIGN-v7.md`(v6 稿 `docs/DESIGN-v6.md`)。旧 v5 已归档 `archive/v5/`(参考用, 不再维护/不 import)。

## 结构

- `extension/core/` — **共享内核(唯一真源)**; 改行为只改这里。
- `extension/index.ts` + `settle.mjs` — pi 宿主(事件接线 + 10 工具 + 5 命令注册调用)。
- `dsh-plugin/` — DSH 宿主; `zcode-plugin/` — ZCode 宿主(hooks + mcp-server); `probe/` 冒烟; `tests/` 断言; `run-tests.sh` 唯一测试入口。

## 改动流程

1. 改 `extension/core/`(真源); 宿主层只改接线 — **宿主层出现阈值/正则判定/文案拼装/计数逻辑 = 打回**。
2. `./run-tests.sh` 全绿; 动了宿主再跑 `CARLIBER_STATE_DIR=$(mktemp -d) node probe/dsh-smoke.mjs` 与 `node probe/zcode-smoke.mjs`。
3. **改完必须在真实 pi 里核对指纹**: `/reload` 或重启 → 装载段首行 `[carliber-memory v7.0.0 · 代码 <hash>]` 的 hash 必须变 → 触发一次真实工具调用看新文案。**pi 是长驻进程, `/new` 不重载扩展**。
4. git commit(本仓库即版本控制; commit message 禁写「真实会话确认生效」除非核对过指纹)。

## 红线

- **零远程模型/零出站网络**: 内核/宿主源码不得出现 `fetch(` / `http://` / `https://` / 远程 IP; 判别只用本地 `bge-reranker`(缺失即禁用语义通道), 起草=当前 agent 调 `memorize-lesson`(不再有模板兜底)。
- **零 pending**: 门禁不过不落库(`gate_log` 留痕); 过即 active; 用户否决是唯一人工输入(`rejectLesson`)。
- **critical 只由不可逆族 high 二次真实命中产生**; 普通教训 failure 每满 3 次只升一级, 永不升 critical。
- **经验库无序**: 不列名单/不按时间或命中排序/不上限; 常驻前置(指纹→常驻→项目台账→衔接→facts→日记→计数→推送), 预算 4000 含头尾, 尾段(教训计数+推送)锁定必在。
- **推送三原则**: 有动作才说 / 具体动作不说统计数字 / 中文标题不带内部 id。
- **作用域**: 项目 ID 唯一作用域(`p:<id>` / `global` / `none`); 禁止用 cwd 的 basename 当 scope; 项目名多值 `names[]` 等权。
- **状态变更只经 `store.ts` 的 insertRec/updateRec/counterInc**(同事务写带 `prev` 的 event; `revertLast` 可回放恢复)。
- **测试永不碰真库**: 测试/探针/迁移入口名或 `CARLIBER_TEST=1` 时 `STATE_DIR` 必须是沙箱目录; 测试写 jsonl 还必须设 `CARLIBER_PI_SESSIONS_DIR` 到沙箱; 确需真库一次性脚本 `CARLIBER_ALLOW_REAL=1` 且备份先行; 只读查询 `sqlite3 -readonly`。
- **脱敏**: 工具返回/文件内容/stdout/stderr/凭据永不进 records/events/handoff/messages/推送; 凭据键值行与纯 ASCII 短串整条排除(`base.isSensitiveText`)。
- **会话逐轮原文单表 `messages`**(FTS5 trigram; 只存 user/assistant 文本, tool_result 不入); 每轮 assistant 带 `model/provider/usage`; agent 写入 records 带 `writer_model`。
- 事件表 `events` append-only; 记录可 `revertLast` 撤销。
