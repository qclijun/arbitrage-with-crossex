# HL / Lighter SOL/XRP/DOGE 跨计价基准审核

2026-11-09：用户要求按 BTC/ETH 的同一标准审核 HL 原生 SOL、XRP、DOGE 与 CEX（Binance、Bybit、OKX、Gate）的费率差估算口径。结论：通过，`fundingRateEstimate` 对 HL 与 Lighter 放行全部 `FUNDING_ASSETS`，Lighter 历史读取同步扩到 `FUNDING_ASSETS`。仅影响观察排名，交易币种白名单与准入不变。

## 标准与结果

1. 原生产品、1 合约单位 = 1 币：HL 主 universe 的 `SOL`/`XRP`/`DOGE`（非 HIP-3、非 `k` 前缀），未下架；生产已判定标的身份通过（原状态为 `rate-basis-mismatch`，非 `underlying-unverified`）。
2. 结算：USDC，按 1 USDC = 1 USDT = 1 USD（2026-11-01 用户口径）。
3. 价格基准差（oracle vs mark，按 2026-11-01 口径不建模，只确认量级与 BTC/ETH 相当）：

| 币 | Binance mark−index 90 天 1h（2250 点）p50 / p99 / max | HL oracle−Binance mark 2 分钟 12 次 中位 / max |
|---|---|---|
| BTC | 4.2 / 6.3 / 8.0 bp | 3.1 / 6.8 bp |
| ETH | 4.3 / 7.1 / 8.8 bp | 2.5 / 6.8 bp |
| SOL | 4.5 / 7.3 / 8.5 bp | 3.3 / 9.8 bp |
| DOGE | 4.4 / 7.4 / 11.1 bp | 4.3 / 10.3 bp |
| XRP | 4.3 / 7.3 / 11.4 bp | 4.6 / 12.3 bp |

资金费 = 仓位 × 价格 × 费率，价格基准差 d 只造成资金费金额 d 的相对误差：12 bp 时为 0.12%，4% APR 费率差下约 0.005% APR，与 BTC/ETH 同量级。

## Lighter（同日追加）

- 产品：`GET /api/v1/orderBooks` 中 SOL/XRP/DOGE 均为 `market_type: perp`、active；`/api/v1/orderBookDetails` 的 `multiplier`=1、`quote_multiplier`=1，与 BTC/ETH 相同；USDC 结算。身份证明已在 `contract-evidence.ts` 的 `LIGHTER:*`。
- 价格基准（Lighter `index_price` 对 Binance `markPrice`，8 秒间隔 12 次）：

| 币 | 中位 / max |
|---|---|
| BTC | 3.0 / 4.1 bp |
| ETH | 4.2 / 5.1 bp |
| SOL | 2.8 / 6.3 bp |
| DOGE | 3.4 / 6.2 bp |
| XRP | 4.4 / 6.4 bp |

- 历史读取：每小时每腿约 13 次请求（最近 30 天 1 次 + 回填 12 段，每段 ≤740 小时），5 腿约 65 次，按 3 秒间隔约 195 秒，低于单轮 4 分钟期限与每场所 80 次额度；全局 240 次额度在 CEX 8 小时结算点可能被挤占，届时部分长窗口会暂时 UNKNOWN。

## 方法与局限

- 历史：`GET fapi.binance.com/fapi/v1/markPriceKlines` 与 `/indexPriceKlines`，1h 收盘，3×750 根。Binance index 作为 HL oracle（各家现货加权中位）的代理；HL 无公开 oracle 历史。
- 实时：`POST api.hyperliquid.xyz/info {"type":"metaAndAssetCtxs"}` 的 `oraclePx`，对 `GET /fapi/v1/premiumIndex`，10 秒间隔 12 次。
- 只读公开接口，无凭据、无下单。临时脚本未入库。
