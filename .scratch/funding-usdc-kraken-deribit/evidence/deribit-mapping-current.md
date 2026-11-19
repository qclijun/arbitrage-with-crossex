# 05 证据：Deribit 连续计息 → 按小时周期归一化（2026-11-19）

只读公共端点，无凭据。原始数据与脚本同目录：

- `deribit-instruments-usdc-future-20261119.json`：`GET /api/v2/public/get_instruments?currency=USDC&kind=future`
- `deribit-currencies-20261119.json`：`GET /api/v2/public/get_currencies`
- `deribit-capture-20261119.json`（`deribit-funding-capture.py`）：5 币种 ticker、48 h `get_funding_rate_history`、`get_funding_rate_value`（上一整点小时、上 8 h）
- `deribit-current-samples-20261119.json`（`deribit-current-sampler.py`）：BTC/SOL/DOGE 每分钟 ticker 与 `get_funding_rate_value`，共 8 轮
- `deribit-interest-divisor-check.py`：验证小时值的分母
- `deribit-kb-funding-specifications-20261119.json`、`deribit-kb-linear-perpetual-20261119.json`：官方知识库原文（Zendesk API 读取，网页对抓取返回 403）
- `deribit-live-check.ts` / `deribit-live-check-20261119.txt`：实现后的真实接口端到端读取

## 官方口径

[Funding Specifications](https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications)（2026-11-17 更新）：

- 费率以 8 小时利率表示，"funding is actually calculated and paid/received continuously"，实时计入 RSPL，每日 08:00 UTC 转入现金。
- Funding Rate = clamp(max(0.025%, Premium) + min(−0.025%, Premium))，Premium = (Mark − Index)/Index。USDC 线性永续上限 ±5%，死区 ±0.025%。
- Funding Payment = Funding Rate × Position Size × Time Fraction，Time Fraction = 时段 / 8 h。SOL_USDC 示例把 1,000 SOL 按 **index** 100 计为 USDC 100,000 头寸。

[Linear Perpetual](https://support.deribit.com/hc/en-us/articles/31424969384605-Linear-Perpetual)：USDC 结算；合约面值以币计（BTC/ETH 0.0001、SOL 0.001、XRP/DOGE 1）；标的 BTC/ETH/SOL/XRP 为 Deribit `X-USDC` 指数，DOGE 自 2026-08-24 起改用 Coinbase 指数。注：BTC-USDC、ETH-USDC 指数自 2025-07-15 锚定 X-USD 指数（USDC=USD 平价）。

## 关卡结论：可以无损映射到 1 h 周期

1. **历史是逐小时分区，无缝无重。** 48 h 内每个币种恰好 48 行，相邻时间戳差全为 3,600,000 ms。
2. **`interest_1h` 就是该小时的结算值。** 时间戳 t 的 `interest_1h` 等于 `get_funding_rate_value(t−1h, t)`（5 币种逐位一致，差 ≤1 ulp）。
3. **分母是小时开始时的 index（`prev_index_price`）。** `interest_8h` ≠ Σ8 个 `interest_1h`（BTC 3.378e-6 vs 3.440e-6）；但 Σ(`interest_1h` × `prev_index_price`) / 窗口起点 index 与 `interest_8h` 吻合（5 币种 × 41 个窗口，最大相对误差 3.0e-4，来自 index 打印精度）。实测：给 3 h 窗口多加一个费率为 0 的小时，`get_funding_rate_value` 会变（SOL −9.055e-8 → −8.955e-8），只有分母会这样变。所以每小时 1 单位标的的 USDC 资金费 = `interest_1h` × 该小时起点 index。这就是仓库"每期按 index 名义价值计的比例"（`linear-index-notional-fraction`，与 Lighter 同口径）。逐小时相加不丢任何金额。
4. **不能用 `interest_8h` / `funding_8h` 作为周期费率。** 它们以 8 h 窗口起点 index 为分母，不可加；`funding_8h` 实测是滚动 8 h 已计（≈ `get_funding_rate_value(now−8h, now)`），是回看值，不是当前费率。
5. **当前费率 = `current_funding` / 8，周期 1 h。** `current_funding` 是瞬时 8 h 口径费率（经死区/上限）：BTC mark 62469.12、index 62453.36 → premium 2.52e-4，减 2.5e-4 = 2.3e-6，ticker 给 2.35e-6。每分钟采样中，同一小时内累计的 `get_funding_rate_value` 与 Σ current_funding × Δt / 8h 一致（BTC 6 分钟合计 1.56e-7 vs 1.52e-7）。按一小时计，应计的就是 1/8。除以 8 用现有精确十进制 `eighth()`，不引入浮点误差。周期与 06 将入库的 `interest_1h` 相同，当前与历史年化可直接比较。
6. **真实 0 与缺失可区分。** 死区内 ticker 给 JSON 数字 `0.0`（实测 ETH/SOL/XRP；48 h 内 XRP 有 40 个零小时，BTC 16 个），映射为 `"0"`。缺字段、`null` 或非数字时，该场所本轮读取失败（`INVALID_RESPONSE`），不写零，也不保留部分结果。

## 映射与证据

- 原生合约：`get_instruments` 中 `instrument_name === BASE_USDC-PERPETUAL`，`kind=future`、`settlement_period=perpetual`、`instrument_type=linear`、`quote_currency=settlement_currency=USDC`；live 要求 `is_active && state=open`；上架时间用 `creation_timestamp`（ms）。
- 经济标的：`get_currencies` 的 `currency_long`（Bitcoin/Ethereum/Solana/XRP/Dogecoin）。它的 `currency_uuid` 与合约 `base_currency_uuid` 逐一相等，`quote_currency_uuid` 等于 USDC 的 UUID。
- 限额：非撮合公共请求默认每秒 20 次（每次 500 credits，池 50,000）；`get_instruments` 单独限为每秒 1 次、突发 50（[Rate Limits](https://docs.deribit.com/articles/rate-limits.md)）。实现每 60 s 一轮：5 次 ticker、1 次 `get_instruments`。

## 已知限制

- `current_funding` 是瞬时点值，按 1e-8（8 h 口径）取整，分钟间会在 0 与死区外来回跳（BTC 一分钟内 0 → 3.2e-5）。当前费率排名因此比 Binance 等"本期累计预测"更噪；已结算窗口要靠 06。
- 无法用账户流水对账（无凭据），"实际计入持仓"只能由官方公式 + `get_funding_rate_value` 的一致性来证明；06 的关卡需要再确认。
