---
description: 起草一条教训(→pending 待人工审批)
argument-hint: "<教训标题> | <建议>"
---

用户刚被纠正/发现了反复犯的模式, 起草一条教训入库:

调用 `mcp__carliber__memorize-lesson`, 参数:
- title: 从 $ARGUMENTS 提炼一句话标题(无参数时先向用户确认教训内容, 不擅自起草)
- advice: 可执行指令, ≤3 行
- severity: 默认 medium(agent 起草上限 high)
- keywords: 2-4 个触发关键词(bash 命令/文件路径词面, 供规则段本地命中)

起草后告知用户: 教训已 pending 待审批, 审批在 pi/DSH 宿主 `/memory lessons --pending` + `/memory approve <id>` 完成; 生效后 ZCode 会话内会自动按关键词与内置规则命中注入, critical 级会硬闸拦截。
