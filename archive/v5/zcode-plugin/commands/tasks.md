---
description: 项目任务台账(进行中/排队/接手/划步)
argument-hint: "[list]"
---

调用 `mcp__carliber__task`(action="list")展示项目任务台账, 按 ▣ 进行中 / ▦ 排队 逐条列出。

$ARGUMENTS 若含具体动作与任务 ID(如 "continue 3"、"step 2 1"、"add 标题…"), 直接调用对应 action 执行; 操作口径: add 必填 when(now=立刻做·原进行中带进度回排队 | later=排队), 未接手只能看不能划步, 步骤全划完自动归档。
