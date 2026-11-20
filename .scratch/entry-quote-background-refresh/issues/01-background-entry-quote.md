Type: task
Status: resolved

# 01：开仓下限的对冲腿报价改为后台刷新，不再阻塞成交发现

**What to build：** maker 在挂期间，开仓下限检查所用的对冲腿深度加权吃单价由后台定时刷新进缓存，每轮只读缓存；每轮只剩“查单 + 决策”，成交发现不再被对冲腿公开盘口读取拖住。缓存报价超过最大年龄（默认沿用现在的 1 秒，从收到盘口时起算）时，退回现在的同步读取，因此报价新鲜度不低于现状。新增 engine-config 开关，**默认关闭**；关闭时行为与现在完全一致。决策观测记录所用报价的年龄，便于把对冲滑点和报价年龄对应起来。

**Blocked by：** None (can start immediately)

**Status：** resolved

## 背景

2026-11-20 DOGE（Lighter 挂单卖 / Deribit 吃单买，`fi-07c4da65`）单腿敞口 986 ms，其中发现成交占 584 ms：成交发生在查单返回后 5 ms，随后这一轮还要等 Deribit 公开盘口读取 326 ms（中位 328 ms、p90 589 ms、最大 1 048 ms）和 150 ms 休眠，才进入下一次查单。复盘见 `docs/review/DOGE-OPEN-REVIEW-2026-11-20.zh-CN.md`（本地文件，未纳入版本库）。

对冲路径本身已经不读对冲腿盘口（`hedgeNotionalLowerBound`），不在本票范围内。挂单方自己的最优价读取（跟随最优价）不在本票范围内：它决定挂单位置，用旧价更容易被 post-only 拒单或挂到更差的价格。

## 验收标准

- [x] 开关关闭：现有测试无需修改即全部通过，读取顺序与次数不变。
- [x] 开关开启、缓存有效：离线引擎测试中对冲腿盘口读取耗时 300 ms，这一轮不等待它就完成查单与决策。
- [x] 缓存报价超过最大年龄时不被使用：退回同步读取，与现状一致；盘口缺失或深度不足仍按超出下限处理（暂停或撤单）。
- [x] 后台刷新只针对带开仓下限、处于 OPENING/CONVERTING 且仍有待挂数量的 deal；deal 结束或暂停后停止刷新，不留悬挂请求。
- [x] 成交优先对冲、部分成交只对冲已成交部分、暂停期间 maker 超时照常计时：这些行为不变，并有测试覆盖。
- [x] 决策观测记录开仓下限所用报价的年龄。
- [x] `yarn verify:fast` 与引擎相关测试通过。

## Comments

- 2026-11-21：已实现并合入 `dev`（`05405d2`，merge `26b6b8c`）：`src/engine/entry-quote-refresh.ts`（500 ms 定时重读、1 s 最大年龄、tick 读驱动续期、`forgetHedgeQuote` 丢弃在途）、`entry-quotes.ts`、`loop.ts`、`engineConfig` 三处、`entryQuoteAgeMs` 观测。证据：`tests/unit/engine-entry-quote-refresh.test.ts`（7 例）+ `engine-config.test.ts` 通过；`yarn verify:fast` 通过。

### 2026-11-21 完成状态复核

结论：实现与离线验收已完成，顶部与正文状态统一为 `resolved`；实现细节见上一条。开关在代码中仍默认 `false`，生产开启与实盘计时属 02（2026-11-21 已按 02 授权在生产开启）。

逐条对照：

- 开关关闭行为不变：`entry-quotes.ts` 在 `backgroundEntryQuote` 为假时单独早返回，表达式与改动前逐字等价（`refA`、`entryQuoteA`、`entryQuoteB` 的读取顺序与次数不变，`fresh` 仅在后台路径传入）。其余引擎测试均运行在该路径上（`mkWorld` 不设该开关）。
- 缓存命中不阻塞：`engine-entry-quote-refresh.test.ts` 第 1 例把 `takerQuote` 挂起，tick 仍在 100 ms 内完成并保留在挂 maker。
- 超龄回退与缺失盘口：第 2 例在 1000 ms 后不再使用缓存，必须等读取；读取返回 `null` 时按超出下限撤单，调用次数为 1。
- 刷新范围与停止：刷新只从 `readEntryPrices` 的 `read`（有 floor 且 `entryQuoteQty > 0`）进入；`refresh()` 仅在期间有 tick 读过（`used`）时续期；第 3 例离开 OPENING 后不再新增调用；`forgetHedgeQuote` 标记 `dropped` 并按 pair 清理，在途结果不回写。
- 成交优先与部分成交/暂停超时：第 5 例有成交的 tick 不读入口报价、只对冲已成交的 `0.05`；第 6 例暂停期间 maker 期限照常到点。
- 报价年龄观测：第 4 例断言 decision 行 `entryQuoteAgeMs` 为 `[0, 400]`；`observation.ts` 与 `observation-writer.cjs` 均加入该键。
- 门禁：`yarn verify:fast` 通过（1294 文件，token 预算通过）；`vitest run tests/unit/engine-*.test.ts` 20 文件 / 323 测试通过。既有测试仅 `tests/server/engine-config.test.ts` 因新增配置键而需要补该键（配置 schema 变更的必然结果），`tests/unit/venue-entry-depth.test.ts` 为纯新增用例，engine 行为测试未改动。

此状态不表示实盘验证完成：发现成交耗时与 `entryQuoteAgeMs` 分布由 02 按分项预算验收。
