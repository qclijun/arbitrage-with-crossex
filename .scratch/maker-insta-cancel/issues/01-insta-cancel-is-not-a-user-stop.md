Type: task
Status: resolved

# 01：交易所秒撤不再当成「用户手撤 = STOP」

**What to build：** 当一张 maker 单**从未驻留过**（从未被观测到 OPEN）、**0 成交**、**我们自己没有发起撤单**，却在 create 回合内被交易所直接置为终态撤销时，把它归为「post-only 会穿越」，让 deal 走 post-only 预算（退避后重报价，预算耗尽才转 `CONVERTING` 以 taker 补齐），而不是在几秒内被判定为「用户在交易所手撤」而收摊。只有**曾经 OPEN 过**的订单随后被撤销，才继续保留人工 STOP 语义。沿用既有 semantics：`'best'` 走独立的 post-only 预算（上限 20、退避 2s），非 `'best'` 走既有 `pocRejects`（上限 5）并诚实部分成交。

**Blocked by：** None（可立即开始）

**Status:** resolved

## 背景（现场，2026-11-21 05:42 +08）

deal `fi-84354599…`，Lighter SELL / Bybit BUY，0.033 BTC，`pricePolicy='best'`，`entryFloorBp=1.04`。

| 时间 | 事件 |
|---|---|
| 27.283 | 读到 Lighter 卖一 59287.1（Bybit 买一 59253.7，spread 5.64bp） |
| 27.639 | 报价 59287.1（POC，client `t1t0mk2wA1`） |
| 27.880 | 交所 createTime |
| 27.905 | 交所 updateTime：`CANCELLED`，`executedQty=0`，`reason=""`（25ms） |
| 28.332 | create 的 confirm 读回 `CANCELLED` → 终态原因编码为 `cancelled` |
| 28.490 | 判定 `OPENING + CLOSED + cancelled + cancelRequested=0` → `STOPPING`，reason「maker canceled on venue = STOP」 |
| 28.655 | `finish` → DONE，报告 `stopped (unacquired residual 0.033 — not filled before the stop)` |

`postOnlyRejects=0`、`repriceCount=0`：post-only 预算从未被触及。CrossEx 自家网关会把会跨的 POC 报成 `state=REJECT` + `label: ORDER_POC_IMMEDIATE`（2026-07-23 实测），但落到 Lighter 后端后，撤单透传上来是 `CANCELLED` + 空 reason，**POC 语义在网关这层丢失**，于是现有编码把它当成普通撤单。

「用户手撤」这条推断本身也有前提：人工撤单必然发生在曾经 OPEN 过的订单上；本单 create 后 25ms 即终态、0 成交，任何人工操作都不可能，且用户 Stop 走的是 route → `mode=STOPPING`，根本不进入这条 `OPENING` 分支。

## 验收标准

- [x] 从未 OPEN、0 成交、`cancelRequested=0` 的 maker 单被交所终态撤销时，deal 保持 `OPENING`，在退避后重新报价；不再产出 `stopped (unacquired residual … — not filled before the stop)` 这种终态。
- [x] 该事件计入 `'best'` deal 的独立 post-only 预算（上限 20、退避 2s）；预算耗尽时进入 `CONVERTING` 以 taker 补齐剩余量，而不是停止。
- [x] 该事件**不**消耗 `pocRejects`（上限 5），也不改变它的语义与去向；非 `'best'` deal 的同类事件走既有 `pocRejects` 路径诚实结束，与 CrossEx 自带 POC label 的行为一致。
- [x] 回归：**曾经 OPEN 过**、`cancelRequested=0` 后被撤销的 maker 仍判为「用户在交易所手撤 = STOP」（现有 cancel-guard 端到端用例的保护不得削弱）。
- [x] 终态报告如实反映已确认成交：0 成交的秒撤不带任何「已建仓」暗示；有成交的撤单仍按已成交处理。
- [x] 系统提示/报告能区分「交易所把单撤了」与「我们自己撤的」，前者不会以 `cancelled` 这个表示人工撤单的拼写出现。
- [x] 现场回放（Lighter BTC、25ms 自撤、0 成交）作为用例：断言 `postOnlyRejects` 递增、deal 未进入 DONE，并在退避后提交新的 maker 报价。

## Answer

**Status: resolved。** 秒撤不再被读成人工 STOP；deal 继续挂单，走既有 post-only 预算。

### 改了哪里

- **终态归类**（`loop.ts` 的 applySnapshot）：新增 `unrestedVenueCancel(o, closeReason, cum)` —— 仍是 `PENDING`（从未被观测到 OPEN）、0 成交、`cancelRequested=0`、终态是 `cancelled` 时，改编码为新的 `'venue-cancel-unrested'`。`'cancelled'` 从此只表示「人在交易所手动撤单」。
- **只有 create 回合能触发它**：`applySnapshot` 新增 `createRoundTrip` 形参，只有 `performPlace` 在 create 自己的 confirm 读回时传 `true`。这是「从未驻留」唯一可证的时刻；ladder、open 重读、history sweep 都是**更晚**的观测，一个可能已经驻留过的 PENDING 单仍走保守的「不是我们撤的 = 人工 STOP」。这一条是 review 抓出来的：仅靠「row 还是 PENDING」会把「create 结果 unknown → 用户在交易所撤掉」误判成 post-only。
- **预算分派**：`isPostOnlyReject` 扩为 `isPostOnlyWall`（`poc-reject` 或 `venue-cancel-unrested`）。`'best'` deal 计 `postOnlyRejects`（上限 20，2s 退避）；其余（含非 `'best'` 的 maker 与所有 taker）计 `pocRejects`（上限 5）。分派处只留一个谓词，不再重复罗列 reason。
- **`decide.ts` 逻辑一行未改**：`OPENING + CLOSED + cancelled + !cancelRequested → STOPPING` 原样保留（只更新了注释），cancel-guard 的端到端保护不变。
- **文案**：新增 close reason `venue-cancel-unrested` 的中英映射（en: "cancelled by the venue before it could rest"；zh: "交易所未驻留即撤单"）。
- **文档**：`docs/MAKER-HEDGE.md` 补上三种撤单形态的分野（带 label 的 post-only、create 回合内的无 label 秒撤、`cancelled`），并修正「Venue-UI cancel」表格行与「no re-peg protocol」段落；`docs/ENGINE-OBSERVATION.md` 记录 `sourceReason`（见工单 02）。

### 验证

新增 `tests/unit/engine-insta-cancel.test.ts`（6 例，先红后绿）：

1. `'best'` deal 一次裸秒撤 → 停在 `OPENING`、`postOnlyRejects=1`、`pocRejects=0`、`reportJson=null`，row 为 `venue-cancel-unrested`，退避后重新挂单；
2. 连续 20 次裸秒撤 → 转 `CONVERTING` 并以 taker 补齐到 0.152，`pocRejects=0`；
3. 非 `'best'` deal 同类事件 → `pocRejects` 打满 5 → 诚实停止（报告含「限价持续穿过市价」），`postOnlyRejects=0`；
4. 回归：maker **已驻留**后被人在交易所撤掉 → 仍 `STOPPING`；
5. taker 的裸撤仍归 clip 预算；
6. 回归：create 结果 unknown（PENDING），之后在交易所被撤 → 仍 `STOPPING`、`postOnlyRejects=0`（LATER 读不算 create 回合）。

`engine-sim` 新增 `insta-cancel-bare` 指令，复刻现场形态（`CANCELLED` + 空 reason + 0 成交）；`insta-cancel` 保留 CrossEx 的 `REJECT` + `ORDER_POC_IMMEDIATE` 形态。

`yarn test`：**270 文件 / 4463 通过 / 8 跳过**；`yarn --cwd web test`：**150 文件 / 2753 通过**；两端 `tsc --noEmit` 干净；token budget 通过。
