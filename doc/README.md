# carliber-memory 项目总账

> Agent 认知存储 pi 扩展: 教训/事实/任务三库 + 读写管线。设计文档=[DESIGN.md](../DESIGN.md)

## 2026-11-21(下午)

### 项目重写: 真源入库+结构重构(T112, git fbd9c3f)
- 项目目录成为源码真源(symlink 安装到 ~/.pi/agent/extensions/), 首次 git 提交(20 文件 3245 行)
- index.ts 拆 detector.ts+commands.ts; DESIGN 验证流水迁 doc/verification.md; probe/ 归拢; 新建 AGENTS.md
- 工具面补齐: diary 手写(工具+命令) + memorize-lesson 教训手写(T111)
- 实战: 重启后六检测面全弹(guard 硬拦/detector 软注入×4/advisor 语义×3/hit 计数/drafts 克制)

### 审查修复+旧会话实战验证(T109)
- 全库审查 9 finding 修 7: 组裁决(supersedes_of 列)/攒轮 hits/拨号公共层复用/settle 事务/test.mjs 20 断言固化
- 关键词入 detector + bash exit code 入元数据 + 攒轮重拨 + halt 双模型复核(四项审查增强)
- 实战: 226 旧会话提取 240 骂点场景喂审查拨号 — 27% 报告率, halt/correct 全真阳性
- 明细: 日志周报/日志/carliber-memory/2026/2026-11/2026-11-21/审查修复与实战验证.md

### 此前(同日上午)
- T108 写管线知识侧: 任务末沉淀拨号 + conflict/resolve + /memory consolidate(见 DESIGN 验证结论段)
- M1–M6 全里程碑: steer 探针/读管线/教训侧拨号//lesson 接管/task 归一/L4L5(见 DESIGN)
