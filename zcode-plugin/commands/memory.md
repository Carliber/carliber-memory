---
description: carliber-memory 记忆库查询与展示(facts/diary/流水)
argument-hint: "[search <关键词> | facts | diary]"
---

操作本项目认知存储(carliber-memory, 与 pi/DSH 宿主共用同一份数据):

- 无参数: 调用 `mcp__carliber__recall`(query 填当前项目名)展示命中事实, 并简介 7 个工具: recall 查 / retain 记(免审) / forget 归档 / resolve 裁决 / diary 记流水 / task 任务台账 / memorize-lesson 起草教训。
- `search <关键词>`: 调用 `mcp__carliber__recall`(query=关键词), 逐条列出[id、(全局)标记、内容、状态]。
- `diary`: 调用 `mcp__carliber__recall` 之外无专用工具, 直接说明"近 3 天流水在每次会话装载段自动注入, 历史流水用 pi/DSH 侧 /memory diary 查看"。
- 审批(approve/reject)、冲突清单、梳理(consolidate)、休眠清单(dormancy)、统计(stats)、注入流水(log)在 pi/DSH 宿主的 /memory 命令族完成, 本命令 v1 不覆盖; 装载段 facts 有 1600 字符预算, 更早记忆用 recall 惰性查询。
