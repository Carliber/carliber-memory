---
description: "起草一条教训(直接生效, 无需审批)"
argument-hint: "<教训标题> | <建议>"
---

被用户纠正、或发现反复犯同一类错时, 起草一条教训入库:

调用 `mcp__carliber__memorize-lesson`, 参数:
- title: 从 $ARGUMENTS 提炼一句话标题(无参数且无纠正上下文时先向用户确认教训内容, 不擅自起草)
- advice: 可执行指令, ≤3 行
- severity: 默认 medium(agent 起草上限 high)
- keywords: 能匹配 bash 命令/文件路径的 2-4 个词(给不出就不填); 行为准则类(无命令词)会自动常驻每轮提醒
- resident: 用户说「以后每次都提醒」时 true

起草后告知用户: 已记下并生效, 下次命中会自动提醒; 新生效的教训会在用户下次开口时被告知。
