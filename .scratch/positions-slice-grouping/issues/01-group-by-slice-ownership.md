# 01: Positions 分组先按切片归属，再用 LP 配对剩余部分

**What to build:** Positions 页面的永续配对卡片先按切片账本（`/api/slices`）的归属成组，只有没有切片认领的剩余数量才交给 `grouping.ts` 的 LP 求解器配对。卡片上的平仓操作要指定所属切片，不能下一笔不带切片的减仓单。

**Blocked by:** None (can start immediately).

**Status:** needs-triage

**Type:** task

## 现象（2026-11-29 05:39 台北，实盘只读核对）

页面显示一张卡片“Bybit LONG / Hyperliquid SHORT 0.1836785 BTC，Boros positions missing”，上面另一张卡片显示“Lighter SHORT Missing 0.2339785”。切片账本与实际持仓逐项对得上，但归属不同：

| 合约 | 持仓 | 切片归属 |
|---|---:|---|
| BYBIT_FUTURE_BTC_USDT 多 | 0.262 | 8 个 `空 Lighter / 多 Bybit` 切片（0.031 + 0.033×7），全部已被认领 |
| GATE_FUTURE_BTC_USDT 多 | 0.3564 | `claim:7ca323a5…` 0.1837 + `fs-ba1043ee…` 0.0503 + Boros #243 0.1224 |
| HYPERLIQUID_FUTURE_BTC_USDC 空 | 0.3061 | `claim:7ca323a5…` 0.1837 + Boros #243 0.1224 |
| LIGHTER_FUTURE_BTC_USDC 空 | 0.3452 | Bybit 0.262 + Gate 0.0503 + OKX 0.0329 |

浮动的 0.1837 实际是“空 HL / 多 Gate”（Boros #233 于 11-27 到期后留下）。LP 求解器把 HL 配给了 Bybit，把 Lighter 配给了 Gate，两组被交叉对调。原因是 `web/src/panels/assets/grouping.ts` 只按场所、方向、数量和日期权重求解，不读切片账本。

## 后果

- 用户以为持有“空 HL / 多 Bybit”，会据此做决策（看哪组利差、平哪条腿）。
- 那张卡片的 **Close perps** 按卡片上的腿下减仓单（`pairPerpCloseLegs`），不带切片。后端会接受这笔单：减仓腿不属于新增风险，`gateBeforeLeverage` 不检查。成交后 Bybit 剩 0.078，切片账本仍记 0.262，Bybit 变成 unreconciled，之后在 Bybit 上的资金费开仓都会被 `contract-unreconciled` 拦下。
- 故意保持浮动的切片（没有 Boros 腿）也被标成“Boros positions missing”，并提示 “Open both Boros positions”。

## 验收

- [x] 被切片认领的永续数量按切片成组：卡片的两条腿就是该切片的腿，数量就是切片的数量。同一对场所的多个切片可以合并成一张卡片，但不能跨切片拼对。
- [x] 只有没被认领的永续数量（合约持仓减去该合约切片总和）进入现有 LP 求解；Boros 腿与四腿/三腿单元的现有配对语义保持不变。
- [x] `funding-two-leg` 切片及 current claim 不显示 “Boros positions missing” 或 “Open both Boros positions”，改为显示“浮动利差”标签。
- [x] 切片卡片上的平仓按钮下 `purpose: 'reduce'` 并带 `slice: { id }`，数量上限为该切片 reducible；跨多个切片的卡片按切片拆成多笔，或要求先选择切片。
- [x] 读不到 `/api/slices` 时不静默退回纯 LP 结果冒充归属：卡片标注“归属未知”，并禁用会动切片持仓的平仓按钮。
- [x] 用上表做合成离线用例：BTC 上应得到 `HL/Gate 0.1837`、`Lighter/Bybit 0.262`、`Lighter/Gate 0.0503`、`Lighter/OKX 0.0329`，外加 Boros #243 的四腿单元。
- [x] `grouping.cases.ts` 的既有用例和相关 AssetCard 测试通过；`yarn --cwd web typecheck` 通过；不接触真实订单。

## Comments

### 2026-11-29 实现（dev）

- `grouping.ts`：`groupBook` 收 `slices`，先按切片从各场所/方向扣出认领数量成 `floating` 卡（同一对场所合并），剩余进 LP；只持有一条腿的切片，那条腿留作未分组，不进 LP。Boros 反向判断仍按全部持仓。
- `sliceUnits.ts`：只认 `funding-two-leg` 切片；`boros-hedge` 切片的永续仍由 LP 与 Boros 配对。
- 平仓：浮动卡上的 Close perps 打开 `SliceCloseForm`，多切片要先选，按 `min(reducible, 卡上持仓)` 下 `purpose: 'reduce', slice: { id }`。
- `/api/slices` 未加载或报错：卡片列表上方标“归属未知”，配对、浮动、未分组的永续平仓都禁用。
- 已知限制：Legs 视图中按场所整仓平仓（与本工单无关的入口）仍不带切片。
