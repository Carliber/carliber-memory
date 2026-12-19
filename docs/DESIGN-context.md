# carliber-memory · 会话上下文模块设计 (实现规格)

> 状态: 已实现 (2026-12-17 13:08；实现 `extension/core/context.ts` + index.ts 接线 + `tests/context.test.ts`)。合并原 carliber-context 的会话上下文能力进 carliber-memory。
> 本文是实现规格: 新会话按本文逐条实现; 与 DESIGN-v6.md 并列, v6 原有口径不变。
> 原则沿用 v6 公理: 零远程模型、宿主零判定(内核纯函数/宿主只接线)、事件可回溯、测试永不碰真库、推送无内部 id。

---

## 1. 需求与定案

1. **压缩时机由模型自己掌握** — 不设阈值/档位/提醒/强制规则; 模型调 `context_compact` 工具 → 本轮 run 结束后轮间 `ctx.compact()` (不打断当前任务)。手动 `/compact`、pi 自身溢出/阈值兜底照常。
2. **重要内容通过其他方式保存** — 模型用 `context_note` 工具把压缩后必须保留的细节**原文**存入 memory.db (`records` kind=`note`), 不依赖压缩摘要。
3. **压缩完成后自动注入给模型** — notes + 当前上下文占用读数经 `before_agent_start` 的独立 systemPrompt section `carliber-context` 注入; 每次 run 重建 → 压缩后/重启/新 run 天然自动带上, 不写会话历史、不会被再次压缩压掉、不重复堆积。
4. **摘要本身交给 pi 原生 (主模型)** — 扩展不接管 `session_before_compact`、不拨第三方模型、不序列化历史、不设摘要模板。

非目标: 不改 facts/lessons/diary/task 语义; 不新增数据表; 不做 zcode 宿主接线 (已卸载); dsh 宿主已接线 (2026-12-17: `dsh-plugin/` 增加 section `carliber-context` + `context_note`/`context_compact` 工具 + `/context` 命令, 压缩走 `ctx.compaction.compactNow` 轮间 runMaintenance); 不做跨会话长期记忆; notes 不进 `recall` 五类。

---

## 2. 数据模型 (复用 records, 不建新表)

`records`: `kind='note'`, `status='active'` (remove/clear 置 `archived`, 不物理删, 保留事件可 revert)。

| 字段 | 值 |
|---|---|
| `id` | `n:<YYYYMMDDHHmmss>-<rand4>`, 仿 facts 的 `f:…` 生成 (`now().replace(/[-:TZ.]/g,"").slice(0,14)` + `Math.random().toString(36).slice(2,6)`) |
| `kind` | `"note"` |
| `scope` | 调用方传入 (pi 用 `state.scope`); 仅作清理/归属, 查询隔离键是 `data.sessionKey` |
| `status` | `"active"` / `"archived"` |
| `title` | text 前 80 字 (单行化) |
| `body` | **原文** (不摘要不改写) |
| `data` | `{ sessionKey: string, cwd: string }` |
| `counters` | `{}` |
| `actor` | `"agent"` (add) / `"user"` (remove/clear 经命令) |

会话键 (pi): pi 会话文件名去 `.jsonl` (`ctx.sessionManager.getSessionFile()` basename); 无会话文件时 `cwd:<绝对路径>`。与 memory 现有 `state.sessionKey` 一致 (可直接用 `state.sessionKey`)。

---

## 3. 新文件 `extension/core/context.ts` (共享内核, 纯逻辑 + store 读写)

导出 (名字按此实现, 后续测试/宿主直接引用):

```ts
export const NOTE_MAX_CHARS = 2000;        // 单条上限 (超了拒绝并提示拆条)
export const CONTEXT_SECTION_BUDGET = 2000; // 注入段预算(字符, 含头尾)

export interface ContextNote {
  id: string; sessionKey: string; cwd: string; text: string;
  createdAt: string; status: string;
}

export function addContextNote(input: {
  text: string; sessionKey: string; cwd: string; scope: string;
}): { ok: true; note: ContextNote; deduped: boolean } | { ok: false; error: string };

export function listContextNotes(sessionKey: string): ContextNote[]; // status='active', 按 created_at 升序(写入序)
export function removeContextNote(id: string, sessionKey: string): boolean; // 只允许删本会话, archive
export function clearContextNotes(sessionKey: string): number;               // 返回归档条数

export interface ContextSectionInput {
  notes: ContextNote[];
  tokens: number | null;   // ctx.getContextUsage()?.tokens
  contextWindow: number | null;
  budget?: number;         // 默认 CONTEXT_SECTION_BUDGET
}
export function renderContextSection(input: ContextSectionInput): string;
```

行为细则:
- `addContextNote`:
  - `text.trim()` 为空 → `{ok:false,error:"text 为空, 未保存"}`。
  - 长度 > `NOTE_MAX_CHARS` → `{ok:false,error:"单条超过 2000 字, 请拆成多条保存"}`。
  - 凭据防泄漏 (复用 `base.ts` 的 `isSensitiveText`): 命中 → `{ok:false,error:"疑似凭据, 不入库"}` (对应 v6 P10 零泄漏/A9)。
  - 去重: 同 `sessionKey` (active) 已存在完全相同 text → 返回已有条目 + `deduped:true`, 不新建。
  - 否则 `insertRec({id, kind:"note", scope, status:"active", title: text.split("\n")[0].slice(0,80), body:text, data:{sessionKey, cwd}, counters:{}, actor:"agent"})`。
- `listContextNotes`: `listRecs("note", { statuses: ["active"] }).filter(r => r.data?.sessionKey === sessionKey)`, 按 `created_at` 升序, 同时间按 rowid (listRecs 已按 rowid 返回, 稳定排序)。
- `removeContextNote`: 命中 (id + 本 sessionKey + active) → `updateRec(id, { status:"archived" }, { type:"record.archived", actor:"user" })` → true; 否则 false。
- `clearContextNotes`: 循环 archive 本会话所有 active, 返回条数。
- `renderContextSection` 精确格式 (必须以 `[carliber-context` 开头, 供真机核对):

```
[carliber-context 预算] 上下文约 <N>k / 窗口 <M>k tokens。重要内容随时用 context_note 原文保存。
[重要内容 — 压缩前保存, 每次自动带入; 仅为背景参考, 已完成任务不得重做, 与最新消息冲突以最新为准]
1. (<id>) <text 原文, 可多行>
2. (<id>) <text>
(增删用 context_note add/remove/list; 压缩后本段会自动重新出现)
```

  - 占用行: tokens 为 null 时写 `?`; `k = Math.round(n/1000)`; contextWindow 为 null 时写 `?`。
  - **三档递进动态状态** (tokens 非空时, compactTier 判定, 追加在占用行末尾): 过 200k 开始准备 → `已过 200k 准备线: 规划收口点, 关键细节先 context_note 存档`; 过 350k 软上限 → `已过 350k 软上限: 最好不超过, 找自然断点压缩`; 超 500k 硬警告 → `⚠超 500k 硬限: 立即调 context_compact 压缩`。未过 200k 无状态; 三档递进语义由用户拍板(2026-12-20): 200k 准备/350k 软上限/500k 警告, 不是「到 200k 就压」。
  - 无 notes: 只输出第一行占用/提示行 (不输出 `[重要内容…]` 段)。
  - 预算裁剪 (含头尾总长 ≤ budget): 头部占一行必保; 依次装 notes; 装不下时停止并追加
    `…另有 <剩余条数> 条未装入 (用 context_note list 查看)`; 单条超剩余空间时整条跳过 (不截断原文)。总长硬不超 budget。
  - 本文件不得出现 `fetch(` / `http` 等字样 (surface A2 零网络扫描会失败)。

---

## 4. 宿主接线 `extension/index.ts`

### 4.1 注入 (before_agent_start 内)
现有 handler (第 ~100 行 `pi.on("before_agent_start", ...)`) 里, 在 memory 装载段处理之后追加:

```ts
// 会话上下文段: 占用读数 + 已保存重要内容 (独立 section, 不占 memory 装载段 4000 字预算)
try {
  const cu = ctx?.getContextUsage?.();   // ExtensionContext 原生方法
  const notes = listContextNotes(st.sessionKey);
  const ctxText = renderContextSection({
    notes,
    tokens: cu?.tokens ?? null,
    contextWindow: cu?.contextWindow ?? ctx?.model?.contextWindow ?? null,
  });
  if (e.systemPromptOptions?.sections) e.systemPromptOptions.sections["carliber-context"] = ctxText;
} catch { /* 注入失败不阻断 */ }
```

- section key 固定 `"carliber-context"` (与 `"carliber-memory"`/`"task-ledger"` 并列)。
- 注意现有 handler 里 `ctx` 被 cast 成局部 `PiCtx`; 取 getContextUsage 需用原始 `ctx` 参数 (必要时在 PiCtx 上补 `getContextUsage?` 与 `model?` 字段类型)。
- 不走 `pi.sendMessage`, 不写会话条目; 压缩后下一个 run 重建 system prompt 自动带上 → 满足"压缩完成后自动注入"。
- 禁止在 index.ts 出现 `threshold` 字样 (surface A1 静态断言 `/quotaFor|titleSimilar|CORRECTION_RE|isVaguePattern|threshold/i` 禁止命中, 注释也不行)。

### 4.2 工具 (2 个, 加到现有 `pi.registerTool` 序列)

`context_note`:
- `name: "context_note"`, `label: "重要内容笔记"`
- `description` 要点: 保存/管理当前会话「重要内容」原文, 独立外存, 上下文压缩后自动注入回模型, 不依赖摘要; 压缩后必须保留的细节都该存: 精确路径:行号、用户原话/硬约束、关键决策及理由、未完成下一步、验证基线数字、环境坐标; **随做随存, 不要等压缩前才存**; action: add(text) | list | remove(id) | clear。
- `promptSnippet: "context_note(action,text?,id?): 保存重要内容原文, 压缩后自动注入"`
- `parameters`: `action: StringEnum(["add","list","remove","clear"])` (import 自 `@earendil-works/pi-ai`, 仿现有 StringEnum 用法); `text: Type.Optional(Type.String)`; `id: Type.Optional(Type.String)`。
- `execute`: 用 `state?.sessionKey / state?.cwd / state?.scope / state?.sessionKey` 调内核:
  - add → 成功 `已保存重要内容 (<id>), 本会话共 N 条; 压缩完成后会自动注入回上下文`(deduped 时说明"相同内容已存在, 未新建"); 失败 `Error: <error>`。
  - list → 无笔记 `本会话暂无已保存的重要内容。`; 有则每行 `N. (<id>) <text>`。
  - remove → 需要 id; 成功 `已删除 <id>` / 否则 `未找到 <id>`。
  - clear → `已清空本会话重要内容 (N 条)`。
  - 整个 execute 外层 try/catch → 返回 `Error: …` 不抛。

`context_compact`:
- `name: "context_compact"`, `label: "压缩上下文"`
- `description` 要点: 由你自己决定何时压缩当前会话上下文; 调用后本轮结束会在轮间自动压缩(不打断当前任务, 无需用户操作); 摘要由 pi 原生完成; 压缩完成后你用 context_note 保存的重要内容会自动注入回上下文; **要保留的细节先 context_note add 再调用本工具**; 三档递进(绝对 tokens, 装载段预算行会动态报档): 过 200k 开始准备(规划收口点, 关键细节先存档), 过 350k 软上限(最好不超过, 找自然断点压缩), 超 500k 硬警告(立即压缩); instructions 可选, 写本次摘要特别要保留的重点。
- `promptSnippet: "context_compact(instructions?): 自行决定压缩时机 (轮间执行, 不打断任务)"`
- `parameters`: `instructions: Type.Optional(Type.String)`。
- `execute`: 若 `state?.compacting` → `压缩正在进行中, 无需重复调用。`; 否则置 `pendingCompact = true; compactInstructions = params.instructions?.trim() || undefined;` 返回 `已安排轮间压缩: 本轮结束后自动执行, 不打断当前工作; 压缩完成后你保存的重要内容会自动注入回上下文。`

### 4.3 事件 (index.ts)

模块级状态 (index.ts 顶部): `let pendingCompact = false; let compactInstructions: string | undefined;`

- `session_start` (现有 handler 内): 复位 `pendingCompact = false; compactInstructions = undefined;`。
- **新增** `pi.on("agent_settled", async (_event, ctx) => {...})`:
  ```ts
  if (!state || !pendingCompact || state.compacting) return;
  pendingCompact = false;
  state.compacting = true;
  const instr = compactInstructions;
  compactInstructions = undefined;
  ctx.compact({
    customInstructions: instr,
    onComplete: () => { if (state) state.compacting = false; logAction(...) 不需要; },
    onError: (error) => { if (state) state.compacting = false; try { ctx.ui.notify(`carliber-memory: 压缩失败: ${error.message}`, "error"); } catch {} },
  });
  ```
  (pi 的 `ctx.compact` 即 `ExtensionContext.compact(options)`; 在 `agent_settled` 调用是轮间安全点。`onError` 不复位 pending、不自动重试。)
- `session_before_compact`: **保持现有** (`state.compacting = true`), **不得** return compaction (放行 pi 原生摘要)。
- `session_compact` (现有 handler 内追加): `pendingCompact = false; compactInstructions = undefined; lastAssistantText = ""` (旧 assistant 文本作废, 防自主判定用压缩前残留误推; 现有已做 `state.injectedCount={}; state.compacting=false; state.runSegments=0;` 保留)。
- **压缩恢复注入 (T18, 2026-12-20)**: session_compact 时若本会话有进行中任务(`sessionCurrentTasks` 活会话隔离) → 注入续跑锚(任务号/进度/当前步骤, `compactResumePrompt`)。**通道分档 (2026-12-20 用户拍板「符合自主模式就自动继续干活」)**: 自主模式 ON → `pi.sendUserMessage(..., { deliverAs: "followUp" })` 真用户消息直接驱动续跑(发送失败降级素材注入, autoChain 重置=压缩算新阶段); OFF → `pi.sendMessage(customType: "carliber-memory")` 素材注入(锚给到, 继不继续由用户说了算); 无任务不注入。
- `session_compact_failed` (现有 handler 改为): `if (state) state.compacting = false; pendingCompact = false; compactInstructions = undefined;` + 若 `!event.aborted` → `ctx.ui.notify("carliber-memory: 压缩失败: " + (event.errorMessage ?? "未知错误"), "error")`。
- 不新增 `context` hook / 不新增 sendMessage 注入。

### 4.4 命令 `/context` (加到 `extension/core/texts.ts` 的 `registerMemoryCommands`, 第 5 个命令)

新增纯函数:
```ts
export function contextText(argsStr: string, ctx: CmdCtx, usage?: { tokens: number | null; window: number | null }): string
```
- `/context` 或 `/context list`: 首行 `上下文占用: <N>k / 窗口 <M>k` (未知写 `?`) + `本会话已保存重要内容 N 条:` + 每行 `N. (<id>) <首行截 80 字>`; 无笔记 → `本会话暂无已保存的重要内容`。
- `/context clear`: 调 `clearContextNotes(ctx.getKey())` → `已清空本会话重要内容 (N 条)`。
- 其他 → `用法: /context [list|clear]`。
- `registerMemoryCommands` 注册:
  `pi.registerCommand("context", { description: "carliber-memory: 会话上下文(/context [list|clear])", handler: ... })`;
  handler 同现有 wrap 模式, 但 contextText 需 usage → 从 `ctx` 参数取 `getContextUsage`? 现有 wrap 只取 ui; 给 `/context` 单独写 handler: 读 `(ctx as any)?.getContextUsage?.()` 传入 contextText (拿不到就 `{tokens:null,window:null}`), notify 结果。

---

## 5. 测试与回归

### 5.1 新文件 `tests/context.test.ts` (用现有 `t(name, ok)` 风格; 沙箱 env 在 import 前设置)
必须覆盖:
1. add: 正常保存 (id 形如 `n:…`, body 原文、title 前 80、data.sessionKey/cwd); 空 text 拒绝; >2000 字拒绝; 凭据文本拒绝 (`token: abc` 等); 同会话相同 text 去重 (`deduped:true`, 条数不变); 不同会话同 text 各自保存。
2. list: 仅 active + 本会话; 按写入序; 归档后不出现在 list。
3. remove: 删本会话成功; 删别的会话/不存在 → false; 事件留痕 (`listEvents(id)` 含 record.archived, status archived 不物理删)。
4. clear: 只清本会话, 返回条数; 他会话不受影响。
5. renderContextSection: 无 notes 仅一行且含 `[carliber-context 预算]`、占用格式 (`212k / 1000k`、null→`?`); 有 notes 含 `[重要内容` 头、编号、id、原文; 超 budget 裁剪且总长 ≤ budget、带 `…另有 N 条未装入`; budget 很小时不炸、头部保留。
6. 源码守卫: `extension/core/context.ts` 无 `fetch(` / `http` (A2 同款正则)。

### 5.2 改 `tests/surface.test.ts`
- A1 工具数: 7 → **9**, 名字数组加 `"context_note"`, `"context_compact"`。
- A1 命令数: 4 → **5**, 名字数组加 `"context"`。
- 新增静态断言:
  - `index.ts` 含 `sections["carliber-context"]` 与 `renderContextSection(`;
  - `index.ts` 含 `pi.on("agent_settled"` 与 `ctx.compact(`;
  - `index.ts` 的 `session_before_compact` handler 不返回 compaction (`!/compaction:\s*\{/.test(...)` 针对该段或全文件无 `compaction:` 对象)。
  - 现有「宿主只接线」正则仍不命中 (勿写 threshold)。

### 5.3 `run-tests.sh`
- `LIST="${*:-lessons records compile observe surface context}"` 加 `context`。
- 全量回归: 既有 169 例 + 新增必须全绿 (`./run-tests.sh`)。

### 5.4 真机验收 (实现完成后, 需 `/reload` 并核指纹)
1. `/reload` 后系统提示/首行指纹 hash 变化; 新会话系统提示无 `carliber-context` 以外的异常。
2. 触发一次模型调用 (任意问题), 确认 systemPrompt 带有 `[carliber-context 预算]` 段 (可从会话 jsonl system message 或扩展日志/临时打印核对); 占用值合理。
3. 让模型调 `context_note add` 存 2 条 → 下一轮系统提示 `[carliber-context]` 段出现两条原文。
4. 让模型调 `context_compact` → 日志/会话出现压缩条目 (pi 原生摘要, 无 `contextCheckpoint` details) → 压缩后下一轮系统提示仍含两条 notes 原文 (自动注入生效)。
5. `/context list` / `/context clear` 可见/可清。
6. 手动 `/compact` 仍走 pi 原生摘要 (session_before_compact 未接管)。

---

## 6. 文档同步

- `carliber-memory/README.md` / `AGENTS.md`: 结构表加 `core/context.ts`、工具数 9、命令数 5、新增会话上下文职责一句。
- 本文件 `docs/DESIGN-context.md` 为 SSOT; DESIGN-v6.md 不改。

## 7. 退役清理 (单独确认后才做, 不在本次实现默认范围)

- carliber-context 仓库 (`~/personal-project/carliber-context`) 归档或删除 (git 历史保留)。
- `~/.pi/agent/extensions/carliber-context/` 部署目录删除。
- `~/.config/carliber-context/config.json` 删除。
- `~/.local/state/carliber-context/` 下 `memo.jsonl` / `checkpoints.jsonl` / `notes.json` (若存在) 删除。
- 旧的 `core/ledger.ts` 台账联动不再有调用方 (memory 已有 task widget/台账), 如 carliber-context 删除则一并消失。

## 8. 硬约束清单 (实现时逐条核对)

- [ ] 不接管 `session_before_compact` (不返回 `compaction`)。
- [ ] 不设强制压缩; 三档(200k 准备/350k 软上限/500k 硬警告)以绝对 tokens 呈现在工具描述文字 + 装载段预算行动态报档(compactTier), 压不压仍由模型/用户自决。
- [ ] 不改 facts/lessons/diary/task 既有函数与语义; 不建新表。
- [ ] 零网络: `context.ts` 不出现 fetch/http; 沿用 v6 A2 扫描。
- [ ] 凭据不入库 (`isSensitiveText` 拒收)。
- [ ] 宿主零判定: `context.ts` 纯函数 + store 读写; `index.ts` 只接线 (不写阈值/正则判定)。
- [ ] 测试只用 `CARLIBER_STATE_DIR` 沙箱, 真库零变更。
- [ ] 删除/退役动作等用户确认 (删除守卫)。
