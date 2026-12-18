> ⚠ **已被 [docs/DESIGN-v5.md](docs/DESIGN-v5.md) 取代(2026-12-17)**: 本文件仅作历史留档, 与 v5 冲突处以 v5 为准。教训通道分类/零 pending/自动常驻/定期梳理的现行口径见 v5 §8。

# 教训系统 v5 — 完整设计(2026-12-16 重写)(历史留档)

> 取代 DESIGN.md 中教训相关章节(§1 lessons.db / §2 读管线教训段 / §2.5 / §3 写管线教训侧)。
> 三宿主(pi / DSH / ZCode)共用: 逻辑全部在共享层, 宿主只做事件接线。

## 0. 本设计规避的坑(全部实证)

| # | 坑 | 对策(章节) |
|---|---|---|
| 1 | 32 条 pending 攒 5 天无人审 | §4 分流只留两类人审 + §6 攒账主动报 |
| 2 | 批准时漏查泛词, 4 条漏网 | §3 入库门禁, 不过门禁**不落库** |
| 3 | 死 detector(wj4 pattern 空)永不触发 | §3 门禁① |
| 4 | 同事件起草两条(rs9/wax) | §3 门禁④近时窗查重 |
| 5 | 常驻 14>12 静默截断 | §5 FIFO 守卫, 钉新顶旧可见 |
| 6 | 命中 937 次=注入 937 次? | §5 注入配额按 severity 封顶 |
| 7 | 索引 global 高危 0 条 | §5 索引维度=severity, 与 detector 型正交 |
| 8 | 硬闸 critical 空置 | §4 不可逆类自动候选 critical |
| 9 | 语义层教训只能靠 advisor, 挂了就盲 | §2 语义层显式入本地 bge 判别池 |
| 10 | 本地 bge 阈值 -1 漏 sed-i | §2 双阈值: 命中注入/弱信号只计数 |
| 11 | DSH 是 pi 的移植副本, 改一处漏一处 | 全部逻辑下沉共享层, 宿主零判别逻辑 |
| 12 | 远端/本地判别全挂 | 规则段+硬闸永不被关闭(零依赖) |

## 1. 分层架构

```
┌─ 宿主层(只接线, 零判别逻辑) ─────────────────────────────┐
│  pi: index.ts      DSH/ZCode: dsh-plugin/{index,state}.js  │
│  职责: 事件→喂共享层; 把共享层返回的"要注入的段"发出去      │
└──────────────────────────┬───────────────────────────────┘
                           ▼
┌─ 共享层(本设计主体) ─────────────────────────────────────┐
│ store.ts   存储+门禁+分流+配额+常驻FIFO+查询(原 db.ts 教训段)│
│ detector.ts 规则匹配(不变, 已干净)                          │
│ advisor.ts  判别拨号(67 qwen4 → 本地 bge 双阈值)            │
│ inject.ts  ★新: 注入决策纯函数(装段/节流/配额/溢出), 宿主只转发│
└──────────────────────────────────────────────────────────┘
```

## 2. 四条注入通道(用户定义, 正交)

| 通道 | 触发 | 内容 | 节流 | 依赖 |
|---|---|---|---|---|
| ① 每轮注入 | 每次 before_agent_start | 常驻教训全文(≤12 条 FIFO) | 固定预算 | 无 |
| ② 每次会话(压缩)注入 | 同①(压缩后下一 run 自动重建) | 教训索引(critical/high/global+本项目, ≤15)+pending 攒账报 | 固定预算 | 无 |
| ③ 关键词检索注入 | tool_execution_start, detector 词面/builtin 命中 | 命中教训全文 | 每 run ≤2 段 + **会话配额**(§5) | 无 |
| ④ 小模型检测注入 | turn_end 有动作 | 67 qwen4 判别 → 本地 bge 判别(全量 active 含语义层) | nextTurn 注入 + 会话去重 | 67 / bge |
| 硬闸 | tool_call, critical 命中 | **block** | 无 | 无 |

失效链: ④挂 → ③①② 不受影响; 任何情况 ③①②+硬闸永在。

## 3. 入库门禁(advisor 起草必过; 用户令写免门禁)

```
lessonGate(title, advice, detectorJson, scope) → ok | reason
  ① detector 合法: JSON 可解析; argsRegex 非空且可编译; builtin 名在白名单
  ② 非泛词: pattern 任一 alternation 整项 ≠ 高频裸词表(write/cp/ssh/原型…)
  ③ advice 非空且 ≤3 行(可执行指令, 不是叙述)
  ④ 查重: (a) 同归一化 pattern (b) 标题二元组 Jaccard≥0.6 (c) **近 24h 同 scope 同 severity 起草**→合并
拒 → gate_log 落一行(title+reason), **不进 lessons 表**, 不占 pending
```

## 4. 分流(落库即定 status)

| 来源 | 条件 | status |
|---|---|---|
| user(用户当场令写) | 任何 | active |
| advisor | severity=high | **pending**(人审) |
| advisor | 语义层(无 detector) | **pending**(人审: 只能靠④, 质量不可预知) |
| advisor | 其余(精准 detector + low/medium) | active |

critical 候选: pattern 命中不可逆族(`rm -rf|svn delete|git rm|drop table|delete from|truncate|pkill -f|redis-cli (del|flush)|ddl|生产库`)且 severity=high → pending 时标 `critical_candidate=1`, 人审批准时可升 critical(硬闸生效)。

## 5. 注入决策(inject.ts, 纯函数, 可单测)

- **常驻 FIFO**: RESIDENT_LIMIT=12; 钉第 13 条→解钉 updated_at 最老, 调用方收到被挤 id 并提示
- **会话配额**: 同一教训每会话注入次数 ≤ quota(severity): critical ∞ / high 3 / medium 2 / low 1; 命中计数(hit)照常记, 超配额只记不注, 装载段尾行报"本会话 N 条教训已达注入上限"
- **run 节流**(保留现机制): 每 run ≤2 段, 首≤2 条非 low+3 条 low, 末段 ≤5 条
- **索引**: `status=active AND (severity IN (critical,high) OR scope=本项目) AND !resident AND !dormant` ORDER BY severity DESC, updated_at DESC LIMIT 15; 溢出行"另有 N 条"
- **本地 bge 双阈值**: logit > -1 注入; (-2.5, -1] 只记 recall(周报复盘调阈值); 语义层教训(无 detector)必进此池

## 6. 攒账报告

pending ≥5 条 **或** 最老 ≥24h → ②通道附清单(id+标题+滞留 h, ≤10 行+溢出)。
`/memory lessons --pending` 全量; agent 收到清单先自行预审给批/毙建议, 用户一句话定。

## 7. 宿主接线契约(消灭移植副本)

共享层暴露:
```ts
inject.buildOpenSection(slug, sessionState)      // ①② 通道整段
inject.onToolStart(slug, state, tool, args)      // ③ 命中标记(返回本次新命中)
inject.drainTurnHits(state) → { injectNow, defer } // ③ 节流决策
inject.buildSegment(due, seg) → { text, lessonIds, remaining } // ③ 文本拼装
inject.applyQuota(state, lessonId) → boolean       // 配额判定
inject.onAgentEnd(state) → segment | null          // 回合末合并段
```
宿主(pi index.ts / dsh state.js)只做: 存 state 对象 → 调上述函数 → `sendMessage(段)`。MAX_L2/L3/END、injected 集合、deferredLessons 全部迁入共享层 state, **两宿主零判别逻辑**。

## 8. 验收标准(全部可执行)

1. 门禁单测: 空 pattern / 不可编译 / 裸泛词 / 重复 / 24h 近重 / 正常 — 6 例全对
2. 分流单测: user→active, high→pending, 语义层→pending, 精准 medium→active — 4 例
3. FIFO 单测: 钉 13 条→最老被挤且返回其 id — 1 例
4. 配额单测: low 第 2 次注入被拒, high 第 3 次放行第 4 次拒 — 2 例
5. 索引单测: 20 条高危+本项目→15 行+溢出行; global critical 排最前 — 2 例
6. bge 双阈值: 命令串(sed-i+rm)→sed-i 注入, 无关不注; 弱信号只记 recall — 1 例
7. 三宿主冒烟: pi 装载段含①②; DSH emitLessons 调共享层(无本地 MAX_L 常量) — grep 证
8. 端到端: 死端口→bge 兜底→注入; 规则段 sed -i 命中注入 — 2 例
