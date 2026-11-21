Type: task
Status: resolved

# 03：DONE 之后入口价差不再一律 UNKNOWN

**What to build：** deal 结束后，deals 视图仍能看到**最后一次**入口价差快照（含观测时间与当时的 floor），而不是一律 UNKNOWN。实际入口价差仍然只在真有成交时才给数，不拿快照冒充实际；快照的 floor 被用户改过时，照旧返回 UNKNOWN。

**Blocked by：** None（可立即开始）

**Status:** resolved

## 背景

截图里 `Deal fi-84354`：Current entry spread = UNKNOWN、Actual entry spread = UNKNOWN。

- 实际入口价差为 null 是**正确**的：0 成交，没有可算的实际入口价差。
- Current 的 UNKNOWN 不是现场事实，是快照被丢弃：最新入口价差快照记录了当时的 `mode='OPENING'` 与 `floor`，读回时要求快照的 `mode` 与 `floor` 都和当前 pair 一致，deal 一进入 DONE 就永远不匹配。

这张单恰好是「0 成交、几秒内结束」的形态，用户唯一能追溯的就是那一瞬间的报价与价差，现在两个字段都读不到。

## 验收标准

- [x] deal 处于 DONE 时，deals API 仍返回最后一次入口价差快照（spread、观测时间、当时的 floor、快照所属 mode）。
- [x] 0 成交时实际入口价差仍为 null，UI 对其显示 UNKNOWN，**不**用快照代替实际值。
- [x] floor 被用户改过（快照 floor ≠ 当前 floor）时仍返回 UNKNOWN，不拿旧 floor 的观测当现值。
- [x] 仍然只有 reconcile loop 写入快照；重启后无快照时照旧为 UNKNOWN。
- [x] deal 详情与列出接口对同一 pair 给出同一个值，不出现一处有数一处 UNKNOWN。

## Answer

**Status: resolved。** DONE 之后仍返回最后一次入口价差快照。

### 改了哪里

- `entry-spread-observation.ts` 的读取：floor 仍必须相等；`mode` 由「必须完全相同」改为「相同，或当前已是 `DONE`」。DONE 时 `pauseReason` 置 null —— 已结束的 deal 不是「当前暂停」，而 `role="status"` 的话术是现在时。其他所有模式（含 `STOPPING`/`HALTED`）保持「只读本阶段的观测」。
- payload 补上 `floor` 与 `mode`（`EntrySpreadSnapshot` 与 `web/src/api/types.ts` 的对应形状）：读数自报「对着哪个 floor、由哪个阶段产生」，DONE 的读数是历史读数这件事在数据里就成立，不靠调用方猜。web 端对这两个字段是可选的，现有渲染不变。

### 未覆盖（明确留给以后）

`HALTED`（对冲墙暂停）仍显示 UNKNOWN：它不在本工单范围，且与 DONE 不同 —— 它的报价「还在继续」这条前提没变。若之后确认要显示，同一处放宽即可。

### 验证

`tests/server/deals-entry-floor.test.ts` 新增用例：OPENING 快照存在时 DONE 仍返回同一 `observedAt`/`quantity`/`spreadBp`，且 `floor='0'`、`mode='OPENING'`；`pauseReason` 为 null；`actualEntrySpreadBp` 仍为 null（0 成交，不借快照冒充实际）；`GET /api/deals` 列表与 `GET /api/deals/:id` 详情返回同一个快照对象；改 floor 后重新变回 null。

`yarn test` 全绿；`yarn --cwd web typecheck` 干净；token budget 通过。
