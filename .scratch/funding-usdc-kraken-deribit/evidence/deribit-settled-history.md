# Deribit USDC 线性永续五币已结算历史资金费证据（工单 06）

取证日期：2026-11-19（UTC）。范围：Deribit USDC 线性永续 `BTC_USDC-PERPETUAL`、`ETH_USDC-PERPETUAL`、`SOL_USDC-PERPETUAL`、`XRP_USDC-PERPETUAL`、`DOGE_USDC-PERPETUAL` 的公开历史端点 `GET https://www.deribit.com/api/v2/public/get_funding_rate_history`。只读公共市场数据，未读账户凭据、未下单。采集脚本与 365 天全量审计摘要见 `deribit-history-check.py` 与 `deribit-history-20261119.json`。

## 结论

**已证明可接入（`verified`）：**
- **最终资金费与模型一致性**：`get_funding_rate_history` 仅在整点小时结束后产出该小时记录（不含进行中的当前小时），其 `interest_1h` 与 `get_funding_rate_value(t-1h, t)` 在最新、30 天前、300 天前三个历史切点跨 5 个币种全部逐位一致（最大差 `4.24e-22`，为 IEEE-754 1 ulp）；跨时段重读工单 05 留存的 48 小时数据（`deribit-capture-20261119.json`），5 个合约共 240 行全部完全一致。按工单 05 证明（`deribit-mapping-current.md`），`interest_1h` 即该小时按起点 index 名义价值计入持仓的最终连续计息累计比例（`linear-index-notional-fraction`，周期 1 小时），与当前费率 `current_funding / 8` 单位和周期完全一致。`interest_8h` 分母为 8 小时窗口起点 index、不可加，严禁使用。
- **365 天完整覆盖与回溯**：全部 5 个合约上市于 2022 年 3–4 月（`creation_timestamp`），实测 700 天前仍可正常返回；过去 365 天 5 个合约均为 **8,760 / 8,760** 条整点记录、**0 缺期、0 非整点**，全部 5 个排名窗口（7 / 30 / 90 / 180 / 365 天）均在支持范围内。

### 1. 官方文档依据

- [public/get_funding_rate_history](https://docs.deribit.com/api-reference/market-data/public-get_funding_rate_history) 与 [public/get_funding_rate_value](https://docs.deribit.com/api-reference/market-data/public-get_funding_rate_value)：
  - 参数：`instrument_name`、`start_timestamp`（Unix ms）、`end_timestamp`（Unix ms）。
  - 返回 `{ jsonrpc: '2.0', result: [{ timestamp, index_price, prev_index_price, interest_1h, interest_8h }] }`。
- [Funding Specifications](https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications)（工单 05 已留存知识库原文 `deribit-kb-funding-specifications-20261119.json`）：
  - 资金费连续计算并实时计入持仓 RSPL，每日 08:00 UTC 转入现金余额；USDC 线性永续死区 `±0.025%`（8h 口径）内费率为精确 `0.0`，上限 `±5%`（8h 口径）。

### 2. 生产实测对照（`deribit-history-20261119.json`）

1. **不含进行中的当前小时**：
   - 在 `2026-11-19T03:08Z`（超过整点 8 分钟）查询 `start_timestamp = 03:00Z, end_timestamp = now`，返回 `result: []`（`inProgressHourCount = 0`），证明未完成的小时不会提前进入历史流。
2. **跨时段重读不可变（48h 对照）**：
   - 将工单 05（早于本次 4+ 小时）抓存的 `deribit-capture-20261119.json` 全部 5 个合约各 48 行与本次重读逐条比对：`reread48hExactMatch = true`（5/5）。
3. **与 `get_funding_rate_value` 多时段逐位一致**：
   - 对 5 个合约在 `latest`（`03:00Z`）、`30dAgo`、`300dAgo` 共 15 个切点比对 `interest_1h` 与 `get_funding_rate_value(t-1h, t)`：13 处差值为 `0.0`，2 处差值为 `4.235e-22`（IEEE-754 1 ulp）。
4. **365 天全量质量审计**：

| 合约 | 365 天条数 | 缺期 | 非整点 | 正 / 零 / 负 | `interest_1h` 范围 |
|---|---|---|---|---|---|
| `BTC_USDC-PERPETUAL` | 8,760 / 8,760 | 0 | 0 | 5,658 / 2,555 / 547 | `-5.833e-5` .. `+9.080e-5` |
| `ETH_USDC-PERPETUAL` | 8,760 / 8,760 | 0 | 0 | 5,140 / 2,733 / 887 | `-6.602e-5` .. `+6.546e-5` |
| `SOL_USDC-PERPETUAL` | 8,760 / 8,760 | 0 | 0 | 4,984 / 2,173 / 1,603 | `-1.208e-4` .. `+9.015e-5` |
| `XRP_USDC-PERPETUAL` | 8,760 / 8,760 | 0 | 0 | 4,334 / 2,041 / 2,385 | `-6.950e-5` .. `+9.080e-5` |
| `DOGE_USDC-PERPETUAL` | 8,760 / 8,760 | 0 | 0 | 2,755 / 1,257 / 4,748 | `-5.025e-4` .. `+2.899e-3` |

### 3. 接口边界、分页与限额实测（`deribit-history.ts` 依赖这些行为）

- **时间边界为左开右闭 `(start_timestamp, end_timestamp]`**：实测 `[T-1h, T]` 返回 `[T]`、`[T-1h+1, T]` 返回 `[T]`、`[T-1h, T-1]` 返回 `[]`、`[T, T]` 返回 `[]`。与仓库 `(range.start, range.end]` 完全一致。
- **单次返回上限为 744 行（31 天）**：跨度超过 744 小时时截断保留靠近 `end_timestamp` 的最新 744 行（743h→743、744h→744、745h→744、90d→744）。因此适配器配置 `maxSegmentDays: 30`、单页最大跨度 `720 小时`（30 天），并支持按 `start_timestamp` 向后无重叠翻页；返回超过 744 行立即报 `pagination-stalled`。
- **周期推断**：不回填今日 1h 规则（`context` 返回 `rules: []`），由 refresher 的 `inferFundingCadence` 从已结算时间戳推算 `1h`。
- **限额**：按 [Deribit Rate Limits](https://docs.deribit.com/articles/rate-limits)，非撮合公共请求默认每请求 500 credits、池 50,000、持续恢复 20 次/秒（超限时返回 JSON-RPC `error.code = 10028` / `too_many_requests`）；`get_instruments` 单独为 1 次/秒、突发 50。本地配额 `QUOTAS.DERIBIT = [120, 60_000]`（2 次/秒，仅占官方持续上限 10%），历史默认间隔 `1,000 ms`：5 币冷启动 365 天约 `5 × 14 = 70` 次请求（低于每轮每场所 80 次预算），稳态每小时 5 次增量请求。

## 仍为 UNKNOWN

- 无账户凭据，未与私人账户 `get_transaction_log` 逐笔资金费流水对账；官方未在文档中承诺历史行永不修订，evaluator 对同时间戳冲突值维持 `settlement-conflict` 隔离策略。
