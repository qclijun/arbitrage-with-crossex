Type: task
Status: resolved

# 02：观测能自证「谁撤的单」

**What to build：** create 回合读回的订单快照，把交易所原始状态与原始 reason 一起落进观测，空字符串也照实记录（以区分「交易所说没有原因」与「我们没采集」）。下一次同类事件只看观测文件就能判定撤单方是交易所、引擎还是用户，不必事后手工调 `getCrossexOrder` 复核。

**Blocked by：** None（可立即开始）

**Status:** resolved

## 背景（2026-11-21 05:42 +08，deal `fi-84354599…`）

现场观测里有 `sourceState: "CANCELLED"`，但没有 `reason`；`venueReason` 列在 reason 为空时不写，所以只能看到「被撤了」，看不到「为什么」。根因（POC 会穿越 vs 别的业务规则）最终是靠事后调 API 拿到 `reason: ""` 才排出来的：空 reason 与 `state=CANCELLED` 的组合本身就是判据（POC 语义已在网关层丢失）。

同一缺口也影响订单读回路径：任何一次 `CANCELLED`/`REJECT` 都缺原文，排查只能靠推断。

## 验收标准

- [x] create 回合的快照观测同时记录交所原始状态与原始 reason（**空字符串照实记录**，与「字段缺失」可区分）。
- [x] 订单读回路径同样记录原始 reason，不因 reason 为空而省略。
- [x] 用本次现场的数据形态（终态撤销 + 空 reason + 0 成交）构造用例，使「交所没给原因」与「我们没采集」在证据里可区分；撤单方的判定仍由引擎侧证据给出（create 回合见工单 01，外加 `cancel_requested`）。
- [x] 观测写入失败/丢弃计数与轮转行为不因新增字段改变；既有观测字段的语义与消费方不受影响。
- [x] 不引入新的持久化列，不改动订单表结构与迁移路径。

## Answer

**Status: resolved。** 快照里的交所 `reason` 现在原样落盘，空串照写。

### 改了哪里

- `observation.ts`：`ObservationFields` 新增 `sourceReason`（进 fieldKeys 白名单），`observeCall` 的收据在拿到快照时一并写 `sourceState` + `sourceReason`；两者跟随**快照**而非 `updateTime`（交所有状态但没 update time 时也记）。
- `observation-writer.cjs`：`sourceState` 从 `sourceTime` 分支解耦，`sourceReason` 与它并列；reason 压平为单行、**截断**到 200 字符（不整条丢弃 —— 丢弃会让啰嗦的交易所看起来像「我们没采集」，正是本工单要消除的歧义）。**空串会写**。
- `sourceReason` **不做哈希**：它是诊断原文，不是标识符（哈希表只覆盖 client/order/fill/cacheKey/reason）。
- `docs/ENGINE-OBSERVATION.md`：收据段落补上 `sourceReason`（逐字、单行、≤200、空串照记、从不哈希、不因长度丢弃），并把「不写 error text」的禁令收窄为 exception/stack/请求响应，明确唯一的交易所散文例外就是订单快照自己的 reason。

### 验收标准的一处修正

原第 3 条写的是「仅凭观测即可判定撤单方，无需再调交所 API」。这条**做不到也不该做**：人在交易所页面手工撤单与交易所秒撤会留下同样的 `CANCELLED` + 空 reason 行，撤单方不是观测能证明的。真正证明撤单方的是引擎自己的证据链 —— create 回合（工单 01 的 `createRoundTrip`）与 `cancel_requested`。已将第 3 条改为「记录原始 state/reason 使『交所没给原因』与『没采集』可区分；撤单方判定仍来自引擎侧的 create 回合与 `cancel_requested`」。

### 验证

新增 `tests/unit/engine-observation-source-reason.test.ts`（2 例）：①现场形态（`CANCELLED` + `reason: ""`）落盘为 `sourceState: "CANCELLED"`、`sourceReason: ""`，无快照的 `sdk-create` 收据不带该字段；②含换行且超长的 reason 被压成单行、截断到 200 字符（断言前缀与长度），`sourceState` 同时保留。

该测试独立成文件而不是塞进 `engine-observation.test.ts`：原文件已接近 5000 token 预算，塞入会变成新的超预算文件（`.githooks` 的守卫会拦）。

`yarn test` 全绿；token budget 通过。
