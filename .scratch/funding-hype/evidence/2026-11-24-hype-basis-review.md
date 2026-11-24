# HYPE 资金费资产审核

2026-11-24：用户批准把 HYPE 加入 `FUNDING_ASSETS`，观察和交易一步到位。HYPE 早已在 `SUPPORTED_COINS` 中，所以开仓、平仓和告警路径原本就通，此前只被 `FUNDING_ASSETS` 的检查挡住。审核标准沿用 2026-11-09 的 SOL/XRP/DOGE 审核。

## 价值筛查（2026-11-24 06:36、07:40，只读）

- 按新规则（`368fe34`：每个判定窗口净 APR ≥3%，滚动 30 天 ≥3% 的占比 ≥70%，当前价差不作门槛）在 BTC/ETH/SOL/XRP/DOGE/HYPE 六个币里排第一。最优腿对 HL/GATE：90 天 5.9%，滚动 30 天 100% ≥3%，扣成本后 4.9%，三层门槛全部通过。
- 365 天逐腿对复算（临时脚本未入库）：HL 做空的方向稳定。HL/BINANCE 在 30/90/180/365 天分别为 3.6/3.1/4.3/4.3%，日波动率约 7%；HL/OKX 最差滚动 30 天为 3.0%。

## 产品（官方接口，2026-11-24）

| 场所 | 产品 | 记录 |
|---|---|---|
| Binance | HYPEUSDT / HYPEUSDC | PERPETUAL，COIN，TRADING；USDC 本位 onboard 2026-11 |
| Aster | HYPEUSDT | PERPETUAL，COIN，USDT 保证金 |
| Bybit | HYPEUSDT | LinearPerpetual，USDT 结算 |
| OKX | HYPE-USDT-SWAP | linear，ctVal 0.1 HYPE，live |
| Gate | HYPE_USDT | direct，quanto_multiplier 0.1，4 h 结算 |
| Kraken | PF_HYPEUSD | flexible_futures，base HYPE，contractSize 1 |
| Deribit | HYPE_USDC-PERPETUAL | 激活，contract_size 0.01，USDC；get_currencies 中 currency_long 为 Hyperliquid |
| Hyperliquid | HYPE | 主 universe，非 HIP-3（另有 HYPER，不是同一资产） |
| Lighter | HYPE（market 24） | perp，active，multiplier 1，quote_multiplier 1 |

合约面值不为 1 的（OKX、Gate、Deribit）和其他币一样，由面值处理，不是乘数别名。

结算币种：HL、Lighter、Deribit 和 Binance 的 USDC 本位合约以 USDC 结算，Kraken 以 USD 结算，其余以 USDT 结算。估算沿用 1 USDC = 1 USDT = 1 USD（2026-11-01 用户口径，同 11-09 审核），不建模汇率。

资产页：OKX、Kraken、Bybit（`/en/price/hyperliquid/`）、HL、Lighter 的页面标题都写明 Hyperliquid/HYPE。

- Binance：curl 会拿到 202 和 `x-amzn-waf-action: challenge`（AWS WAF 的 JS 质询，和出口 IP 无关）。改用真浏览器（agent-browser，Chromium）打开，标题为「Hyperliquid Price (HYPE/USD) Today」，页面上的合约地址为 `0x0d01...4011ec`。
- Gate：网页被 Akamai Bot Manager 拦截。直连、7899、7897 三个出口都返回 403，无头 Chromium 也是 Access Denied，SOL 的页面同样被拒，所以是整个站点不放行这台机器，与 HYPE 无关。身份改由官方 API 证明：`GET https://api.gateio.ws/api/v4/spot/currencies/HYPE` 返回 `name: "Hyperliquid"`，链地址为 `HYPE:0x0d01dc56dcaaca66ad901c959b4011ec`，与 Binance 页面上的 HYPE 合约地址一致。`contract-evidence.ts` 里保留 Gate 的价格页 URL，与其他币的写法一致。

## 价格基准

| 对比 | BTC | HYPE |
|---|---|---|
| Binance 现价与指数之差，90 天 1 小时收盘（2250 点），p50 / p99 / max | 4.2 / 6.7 / 10.8 bp | 3.6 / 9.2 / 14.6 bp |
| HL oracle 对 Binance 现价，30 次×8 秒，中位 / max | 4.5 / 7.3 bp | 9.8 / 15.1 bp |
| HL oracle 对 Binance 指数，30 次×8 秒，中位 / max | 0.9 / 6.0 bp | **14.1 / 22.5 bp** |
| Lighter 指数对 Binance 现价，12 次×10 秒 | 4.5 / 5.5 bp | 3.5 / 6.4 bp |
| Deribit 指数对 Binance 现价 | 7.4 / 9.1 bp | 6.2 / 10.2 bp |
| Kraken 指数对 Binance 现价 | 8.2 / 10.7 bp | 8.5 / 12.7 bp |

HL 的 HYPE oracle 稳定地比 Binance 现货指数高约 14 bp，SOL/XRP/DOGE 只有 1–2 bp。这一偏差的成因推测是 HL 自身的现货市场在 oracle 加权中占比较大，没有核实。它只影响资金费金额的相对值：14 bp 造成 0.14% 的金额误差，在单腿 10% 费率下约为 0.014% APR。对冲按币数量做，不受影响。**用户批准照常收录（2026-11-24）。**

## 方法与局限

- 只用公开接口，没有凭据，没有下单；临时脚本在 /tmp，未入库。
- Binance 历史数据用 `markPriceKlines` / `indexPriceKlines`，实时数据用 `premiumIndex`；HL 用 `metaAndAssetCtxs` 的 `oraclePx`。
- 实时采样只有 2–4 分钟，没有覆盖剧烈波动时段。

## 只读验收（2026-11-24，终端 `yarn restart`，代码 `b6ded62`）

- 看板 `GET /api/funding/opportunities?underlying=HYPE`：10 个合约（9 个场所）、80 个有向腿对，`executionBlockers` 全为空。Aster 只与 Binance、Bybit、Gate、OKX 配对，和 SOL 相同。
- 预览 `POST /api/funding/preview`：覆盖每个合约各当一次空腿、一次多腿，共 18 次，每次取最新历史快照，全部 200，无 blocker、无 warning。没有提交 intent，也没有下单。
- 下单表单杠杆来源 `GET /api/symbols/:symbol`：10 个合约都能读到上限，Binance USDC 本位要在 `b6ded62` 之后才有：Aster 20x、Binance USDT 本位 25x、Binance USDC 本位 25x、Bybit 20x、Deribit 40x、Gate 25x、HL 10x、Kraken 25x、Lighter 20x、OKX 20x。
- 历史：重启后 7 天窗口全部完整，30 天大部分完整，90 天及以上还在回填。
- 离线：后端 4488 个、web 2756 个测试全部通过，tsc 和生产 UI 构建通过。
- 没有做的：没有实盘下单；没有在浏览器里点开下单表单；CrossEx 是否真的接受 Binance USDC 本位合约的订单，未经实盘验证。
