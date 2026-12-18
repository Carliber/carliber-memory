---
description: "carliber-memory 一屏(最近会话衔接/记忆/系统动作) 或五类检索; 调用 MCP 工具展示"
argument-hint: "[find <关键词>]"
---

展示记忆系统概况或检索(与 pi/DSH 宿主共用同一份数据):

- 无参数: 调用 `mcp__carliber__recall`(query 填当前项目名)展示相关会话与记忆, 并用一句话告知: 系统会自动记下被纠正的教训、自动衔接上个会话、系统动作会在下次开口时告知, 无需审批。
- `find <关键词>`: 调用 `mcp__carliber__recall`(query=关键词), 逐类列出: 会话(含会话文件路径与改过的文件)/任务/日记/记忆/教训; 凡「上次/之前/说过/在哪」类问题先走这里, 不要扫目录。
- 7 个工具: recall 找 / retain 记(免审) / forget 撤下(支持教训) / resolve 裁决冲突 / diary 记流水 / task 任务台账 / memorize-lesson 起草教训(直接生效)。
