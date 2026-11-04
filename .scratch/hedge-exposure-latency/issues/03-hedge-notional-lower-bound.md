# 03: B 最小名义金额校验的参考价下界

Status: ready-for-agent
Progress: resolved
Source: [规格](../spec.md)
Blocked by: 01
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格"B：参考价下界（修订既有决定）"，由 01 的 `hedgeNotionalLowerBound` 开关控制（默认关）。条件全部满足时跳过对冲腿盘口读取，用 Maker 腿已确认成交 VWAP（`store.avgFillPrice`）完成 minNotional 校验。

## Acceptance criteria
- [x] 两处对冲参考价读取（notes §4：`loop.ts:649` 与 `:746`）都按条件跳过；新逻辑放新文件，`loop.ts` 只加最少接线（文件 token 预算紧，D 也要用）。
- [x] 使用下界时向 `reportHedgeWait` 传 `undefined`，不清 outage、不重置时长、不记恢复；记录决策原因。
- [x] 反例全覆盖（规格 Testing Decisions B 条）：正好 2× 与略低于 2×；无 VWAP；标的/单位不一致；部分成交逐步追补；冻结；盘口缺失时近门槛仍等待、远高于门槛可发出；outage 时长不被重置；开关关闭时行为与现状一致。
- [x] 数量向下取整不变；下界不用于价格/限价带；新测试放新文件（既有测试文件已到大小上限）。

## Answer
- 纯判定在 `src/engine/hedge-lower-bound.ts`（`hedgeLowerBound`：非冻结、Maker VWAP 为正、同 base、向下取整数量 × VWAP ≥ 2× minNotional 才返回 VWAP）；`loop.ts` 只加 `LoopDeps.hedgeNotionalLowerBound`、早读与主读两处跳过、`reportHedgeWait` 传 `undefined`、决策 operation `hedge-min-notional-lower-bound`。
- `src/server/index.ts` 把 `engineConfig.hedgeNotionalLowerBound` 接入 loopDeps（默认关）。
- 测试 `tests/unit/engine-hedge-lower-bound.test.ts` 覆盖全部 B 反例（含 skipUnrelatedMakerWait 早读路径、开关关闭），两处接线均做过变异检查。

## Comments
- Review fix (ticket/hel-review-fixes): `loop.ts` 每 tick 只算一次下界（`boundB`），去掉主读处重复计算；`reportHedgeWait` 注释改为说明下界不是盘口读取、不能把等待记为恢复；注释去掉 "Spec B"。护栏保留：下界为 null 不能推出早读的前置条件。
