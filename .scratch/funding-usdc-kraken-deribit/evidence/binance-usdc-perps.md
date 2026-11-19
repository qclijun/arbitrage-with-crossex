# Binance USDC 永续（5 币种）映射、费率、历史与限额证据

实测时间：2026-11-19T01:03Z（+08 为 09:03），只读公开端点，无凭据。

## 来源

| 用途 | 来源 | 状态 |
|---|---|---|
| 原生合约规格 | `GET https://fapi.binance.com/fapi/v1/exchangeInfo` ([文档](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Exchange-Information)) | HTTP 200, sha256 `02f1e48c71c6b586...` |
| 当前周期与上下限 | `GET https://fapi.binance.com/fapi/v1/fundingInfo` ([文档](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Get-Funding-Rate-Info)) | HTTP 200, len 829, sha256 `aaa8b4c5a486e94e...` |
| 当前资金费与指数/标记价 | `GET https://fapi.binance.com/fapi/v1/premiumIndex?symbol=<COIN>USDC` | HTTP 200 |
| 已结算历史费率 | `GET https://fapi.binance.com/fapi/v1/fundingRate` ([文档](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Get-Funding-Rate-History)) | HTTP 200 |
| CrossEx 合约规则 | `GET https://api.gateio.ws/api/v4/crossex/rule/symbols` | HTTP 200 |
| 资金费计算口径 | [Binance Funding Rate FAQ](https://www.binance.com/en/support/faq/detail/360033525031) | HTTP 202 |
| 经济标的页 | `https://www.binance.com/en/price/{bitcoin,ethereum,solana,xrp,dogecoin}` | 全部 HTTP 202 |

## 原生合约与 CrossEx 对照（2026-11-19）

CrossEx `rule/symbols` 共 40 个 live `BINANCE_FUTURE_*_USDC`；仅 `FUNDING_ASSETS` 的 5 个币种纳入范围：

| CrossEx 符号 | 原生 `symbol` | `status` / `contractType` | `base`/`quote`/`margin` | `underlyingType` | `onboardDate` | CrossEx `contract_size` / `tick` / `lot` |
|---|---|---|---|---|---|---|
| `BINANCE_FUTURE_BTC_USDC` | `BTCUSDC` | `TRADING` / `PERPETUAL` | `BTC` / `USDC` / `USDC` | `COIN` (`['USDC', 'Crypto']`) | `1704285000000` | `None` / `0.1` / `0.001` |
| `BINANCE_FUTURE_ETH_USDC` | `ETHUSDC` | `TRADING` / `PERPETUAL` | `ETH` / `USDC` / `USDC` | `COIN` (`['USDC', 'Crypto']`) | `1704285300000` | `None` / `0.01` / `0.001` |
| `BINANCE_FUTURE_SOL_USDC` | `SOLUSDC` | `TRADING` / `PERPETUAL` | `SOL` / `USDC` / `USDC` | `COIN` (`['USDC', 'Crypto']`) | `1704285900000` | `None` / `0.0100` / `0.01` |
| `BINANCE_FUTURE_XRP_USDC` | `XRPUSDC` | `TRADING` / `PERPETUAL` | `XRP` / `USDC` / `USDC` | `COIN` (`['USDC', 'Crypto']`) | `1704286200000` | `None` / `0.0001` / `0.1` |
| `BINANCE_FUTURE_DOGE_USDC` | `DOGEUSDC` | `TRADING` / `PERPETUAL` | `DOGE` / `USDC` / `USDC` | `COIN` (`['USDC', 'Crypto']`) | `1705572000000` | `None` / `0.000010` / `1` |

结论：5 个合约全部为 USDC 保证金与 USDC 结算的线性永续合约，合约乘数为 1 单位标的（`contract_size = None`，`quantityPrecision` 与 `lot_size` 一致），价格口径为标记价格乘持仓名义价值（`linear-mark-notional-fraction`）。

## 当前费率、周期与上下限（`fundingInfo` & `premiumIndex`）

- `fundingInfo` 实测（5 币种 USDT vs USDC）：
  - 全部 10 个合约 `fundingIntervalHours = 8`；
  - `BTCUSDT`/`BTCUSDC`、`ETHUSDT`/`ETHUSDC` cap `0.00300` / floor `-0.00300`；
  - `SOLUSDT`/`SOLUSDC`、`XRPUSDT`/`XRPUSDC` cap `0.00375` / floor `-0.00375`；
  - **`DOGEUSDT` cap `0.004875` / floor `-0.004875`，而 `DOGEUSDC` cap `0.00375` / floor `-0.00375`** — 必须按合约 `symbol` 各自读取周期与 cap/floor，不得由 USDT 合约推断或代用。
- `premiumIndex?symbol=<COIN>USDC` 实测：
  - `BTCUSDC`: `lastFundingRate = 0.00007234`, `interestRate = 0.00010000`, `nextFundingTime = 1795075200000`
  - `ETHUSDC`: `0.00001985`
  - `SOLUSDC`: `-0.00000546`
  - `XRPUSDC`: `-0.00001572`
  - `DOGEUSDC`: `0.00001168`

## 365 天已结算历史审计（`/fapi/v1/fundingRate`）

端点已经在工单 07 中核验为最终已结算资金费率流（与 `premiumIndex` 的当前未结算预测分开，返回行满足 `fundingTime < nextFundingTime` 且标注 `rateType: 'Regular'` / `'Special'`）。

2026-11-19 对过去 365 天（截至 `cutoff = 1795050000000`，即 `1795046400000` 最近一次 8h 结算）拉取验证：

| 合约 | 结算条数 | 首条时间 | 末条时间 | 最大整点偏移 | `Special` | 正 / 零 / 负 | 间隔分布 |
|---|---|---|---|---|---|---|---|
| `BTCUSDC` | 1095 | `1763539200000` | `1795046400000` | 26 ms | 0 | 846 / 0 / 249 | `8.0h: 1094` (0 缺期) |
| `ETHUSDC` | 1095 | `1763539200000` | `1795046400000` | 26 ms | 0 | 761 / 1 / 333 | `8.0h: 1094` (0 缺期) |
| `SOLUSDC` | 1095 | `1763539200000` | `1795046400000` | 26 ms | 0 | 625 / 0 / 470 | `8.0h: 1094` (0 缺期) |
| `XRPUSDC` | 1095 | `1763539200000` | `1795046400000` | 26 ms | 0 | 740 / 0 / 355 | `8.0h: 1094` (0 缺期) |
| `DOGEUSDC` | 1095 | `1763539200000` | `1795046400000` | 26 ms | 0 | 890 / 0 / 205 | `8.0h: 1094` (0 缺期) |

全部 5 个合约过去 365 天 1095 期完整无缺期、无重复、整点偏移最大 26 ms（在已有 `<= 999 ms` 处理偏移界内）。

## 公共接口限额预算

- Binance 声明分钟权重上限：`2400 / min`（`exchangeInfo.rateLimits`）；`fundingInfo` + `fundingRate` 共用 `500 req / 5 min / IP`。
- 现行行情轮询（每 60 s）：10 个 `premiumIndex?symbol=...`（合计权重 10/min）+ 1 个 `fundingInfo`（1 req/min = 5 req/5min）+ 1 个 `exchangeInfo`（权重 1/min）。合计分钟权重 11 / 2400（< 0.5%）。
- 历史采集（10 合约）：冷启动回填 365d 按 `HISTORY_DAYS` 分段约 `10 × 5 = 50 req << 500 req / 5min`；稳态每 8h 增量读取 `10 req`。远低于本地保护额度（`QUOTAS.BINANCE = [400, 300_000]`，`HISTORY_BUDGET.venueRequests = 80`）与交易所上限。

## 端到端只读实测（2026-11-19）

以新代码调用真实 CrossEx `rule/symbols` + Binance `exchangeInfo` / `fundingInfo` / `premiumIndex`：

- `scopeContracts(..., FUNDING_ASSETS)` 输出 50 条合约（含 `BINANCE_FUTURE_{BTC,ETH,SOL,XRP,DOGE}_USDC` 全部 5 条，0 条 `BINANCE_FUTURE_*_USDC` 被拒；仅余未纳入的 BYBIT/OKX USDC 在 `rejected`）。
- `enumerateFundingCandidates` 产生 400 条方向候选，其中含 Binance USDC 腿 80 条（5 币种 × 8 个其他场所 × 2 方向），**同场所 Binance 配对 = 0**。
- `FUNDING_FEEDS.BINANCE()` 返回 10 条行情，各自按合约保留精确费率、周期与上下限（`DOGEUSDT` `0.004875`/`-0.004875` vs `DOGEUSDC` `0.00375`/`-0.00375`）。
