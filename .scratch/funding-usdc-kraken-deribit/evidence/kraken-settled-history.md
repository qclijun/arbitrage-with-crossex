# Kraken PF_ 五币已结算历史资金费证据（工单 04）

取证日期：2026-11-19（UTC）。范围：Kraken 永续 `PF_XBTUSD`、`PF_ETHUSD`、`PF_SOLUSD`、`PF_XRPUSD`、`PF_DOGEUSD` 的公开历史端点 `GET https://futures.kraken.com/derivatives/api/v4/historicalfundingrates?symbol=<SYMBOL>`。只读公共市场数据，未读账户凭据、未下单。采集脚本与摘要见 `kraken-history-check.py` 和 `kraken-history-20261119.json`。

## 结论

**已证明可接入（`verified`）：**
- **已结算终态**：历史接口返回每个已完成/已锁定资金费周期的最终费率，与当前进行中周期的预估值（`fundingRatePrediction` / `relativeFundingRatePrediction`）明确分开。
- **单位与字段**：`fundingRate` 为每张合约（1 单位标的）的绝对 USD 金额（如 BTC `0.4423`、`1.6538`）；`relativeFundingRate` 为按现货指数计的每小时比例（如 `7.044741666667e-06`），与 `feeds.ts` 中 `parseKraken` 当前费率口径完全一致（`linear-index-notional-fraction`、`intervalHours = 1`）。必须只取 `relativeFundingRate`。
- **回溯窗口**：端点一次返回约 366.7 天（8,796–8,797 条逐小时记录，覆盖 `2025-11-17T09:00:00Z` 至 `2026-11-19T02:00:00Z`），全部 5 个排名窗口（7 / 30 / 90 / 180 / 365 天）均在支持范围内。

### 1. 官方文档依据

- [Linear Multi-Collateral Derivatives Contract Specifications](https://support.kraken.com/articles/4844359082772-linear-multi-collateral-derivatives-contract-specifications)（页面标注 Last updated: November 13, 2026）：
  - **Auto-Roll Period & Settlement time**：`Every 1 hour at the end of the hour: The accumulated unrealised funding is settled and new rate set based on TWAP premium to index in prior rate period.`
  - **Rate-setting Calculation Window**：`Rate for next period is calculated over current 1-hour period (e.g., rate for 12-13 UTC period is calculated in window between 11-12 UTC).`
  - **Funding Rate**：在 1 小时定价窗口内取 60 个分钟 Impact Mid 溢价观测值，取中间 30 个求平均后乘 `1/n`（`n = 8`），标准化为每小时比例，允许范围 `[-0.5%, +0.5%]`（即 `[-0.005, +0.005]`）。
- [Historical funding rates](https://docs.kraken.com/api/docs/futures-api/trading/historical-funding-rates) 与 [Get tickers](https://docs.kraken.com/api/docs/futures-api/trading/get-tickers)：
  - 历史接口返回 `{ result: 'success', serverTime, rates: [{ timestamp, fundingRate, relativeFundingRate }] }`，按 `timestamp`（`"Start of the period to which the funding rate applies"`）升序排列。
  - `/v3/tickers` 将下一周期的移动预估值放在独立的 `fundingRatePrediction` / `relativeFundingRatePrediction` 字段；当前小时 `[T, T+1h)` 的费率已在 `T` 时刻（上一窗口 `[T-1h, T)` 结束时）最终锁定，并在该小时持续计提、于小时末或净仓位变化时结算。

### 2. 生产实测对照（`kraken-history-20261119.json`）

1. **跨时段逐位一致（2026-11-18T22:25Z tickers vs 2026-11-19T02:45Z v4 历史）**：
   - 将工单 03 留存的 `kraken-instruments-tickers-20261118T2225Z.json`（抓于 `2026-11-18T22:25:06Z`）中五个合约的 `fundingRate` 与 `relativeFundingRate`，与 4 小时后（已跨过 4 次小时结算）从 `/v4/historicalfundingrates` 拉取的 `2026-11-18T22:00:00Z` 行逐一比对：**5 个合约的 `fundingRate` 与 `relativeFundingRate` 均逐位相等（`exactMatch: true`）**。
2. **不含下一期预测值**：
   - 2026-11-19T02:45Z 读取时，5 个合约历史末行均为 `2026-11-19T02:00:00Z`，`relativeFundingRate` 与同时刻 `/v3/tickers` 的当前生效费率一致，而与下一期移动预估 `relativeFundingRatePrediction`（如 BTC `1.666e-6` vs 已锁定 `7.045e-6`）完全不同。
3. **绝对值与比例值分离**：
   - `PF_XBTUSD` 一年内 `fundingRate` 在 `-2.295` 到 `+4.870` USD 之间，而 `relativeFundingRate` 全部在 `-3.343e-5` 到 `+6.259e-5` 之间；所有 5 个合约共 43,983 条记录均在 `[-0.000275, +0.000272]` 内，严格满足官方 `[-0.005, +0.005]` 每小时上下限。

### 3. 接口行为、周期与历史缺口实测

- **接口参数与响应**：`/derivatives/api/v4/historicalfundingrates?symbol=<SYMBOL>` 仅接受 `symbol` 参数（与 `/v3/historical-funding-rates` 返回完全相同的数组）；传 `from`、`since`、`startTime`、`count`、`limit` 均被忽略，单次返回全量约 8,796–8,797 条（每合约约 1.0 MB JSON），无需翻页（`done: true`）。
- **时间戳与周期**：5 个合约共 43,983 条记录全部落在整点 UTC 小时（`offHourCount = 0`），严格升序无重复。由已结算时间戳推算周期为 `everyHours = 1`，不回填今日规则。
- **过去一年内的实盘缺口**：实测全部 5 个合约在 `2025-11-19T05:00Z`、`2025-12-04T09:00Z`、`2026-02-04T12:00Z`、`2026-02-13T18:00Z`、`2026-10-30T03:00Z` 存在 5 次全平台 1 小时缺口（2 小时步长），`PF_XBTUSD` 与 `PF_ETHUSD` 另有 `2026-05-09T06:00Z` 1 小时缺口。这些真实缺口会在包含对应日期的窗口被 `evaluateLeg` 如实标为 `partial`（`missing-settlement`），不会静默当作完成或补零。
- **限额**：按 [Derivatives Rate Limits](https://docs.kraken.com/api/docs/guides/futures-rate-limits)，公共端点不计入 500/10s 认证请求预算；超限时返回 `{ result: 'error', error: 'apiLimitExceeded' }`。本地 `QUOTAS.KRAKEN = [60, 60_000]` 配合历史采集 `1,000 ms` 间隔，5 个币种冷启动约 25 次请求、稳态每小时 5 次增量请求，远低于限额。

## 仍为 UNKNOWN

- 官方未提供账户外部流水对账（无账户凭据），且未在文档中承诺历史记录永不修订；evaluator 对同时间戳冲突值维持 `settlement-conflict` 隔离策略。
