# Kraken PF_ 五币映射与当前费率：命名审核与口径证据

实测时间 2026-11-18T22:25Z（+08 为 11-19 06:25），只读公开端点，无凭据。

## 来源

| 用途 | 来源 | 留存 |
|---|---|---|
| 原生 instrument 记录 | `GET https://futures.kraken.com/derivatives/api/v3/instruments`（文档 https://docs.kraken.com/api-reference/instrument-details/get-instruments） | `kraken-instruments-tickers-20261118T2225Z.json`（裁剪 + 全量 sha256；`kraken-trim.py`） |
| 当前费率 | `GET https://futures.kraken.com/derivatives/api/v3/tickers`（文档 https://docs.kraken.com/api-reference/market-data/get-tickers） | 同上 |
| 产品规格、资金费公式、命名说明 | https://support.kraken.com/articles/4844359082772-linear-multi-collateral-derivatives-contract-specifications （页面写 Last updated: November 13, 2026） | 下文摘录 |
| 经济标的页 | https://www.kraken.com/prices/{bitcoin,ethereum,solana,xrp,dogecoin}（均 HTTP 200） | — |
| CrossEx 侧 | `GET https://api.gateio.ws/api/v4/crossex/rule/symbols`（公开） | `crossex-kraken-rules-20261118.json`（`kraken-crossex-rules.py`） |
| 端到端核对 | 新代码读真实 instruments + 上面的 CrossEx 规则 | `kraken-live-check.mts` |

## 关卡一：XBT / XDG 命名

- Kraken 官方规格页：表格把 `PF_XBTUSD` 的 Base Currency 写作 “Bitcoin (BTC)”，并说明 “BTC is used on the platform UI. XBT is used on the API and account logs.”
- 官方 instrument 记录本身：`PF_XBTUSD` → `base: "BTC"`, `quote: "USD"`, `pair: "BTC:USD"`。（tickers 的 `pair` 仍写 `XBT:USD`，因此不用 tickers 做身份来源。）
- DOGE 不是 XDG：官方合约是 `PF_DOGEUSD`，`base: "DOGE"`；instruments 中不存在 `PF_XDGUSD`，规格页也没有。
- 208 个 PF_ 中 symbol ≠ `PF_{base}{quote}` 的只有 `PF_XBTUSD` 和 18 个 xStocks（如 `PF_TSLAXUSD` base `TSLAx`）。说明“由 base 拼 symbol”的通用规则要么需要 XBT 改写、要么需要大小写折叠——两者都属于仓库禁止的别名/折叠。

结论：**可接受，不与“无别名、精确产品编码”冲突**，条件是：
1. 身份来自 Kraken 自己的 instrument 记录（`base` 原样等于 CrossEx 的 `BTC`），不来自我们做 XBT→BTC 改写；
2. 产品编码 `PF_XBTUSD` 只作为逐个审核过的精确合约 ID 写死（`KRAKEN_PERPS` 五项表），不引入任何 XBT/XDG 改写规则或大小写折叠；
3. 记录写 `base: "XBT"` 或出现 `PF_XDGUSD` 时一律 `native-contract-unverified`（测试覆盖）。

## 关卡二：USD 计价 / 多抵押口径

- 规格页：线性 Multi-Collateral 永续；“Margin & Settlement Currency: USD, but with full collateral options of BTC, ETH, ADA, DOT, LTC, SOL, XRP, USDT, USDC, EUR, and GBP”（有折扣）；“Cash settled in USD with optional payout in any of the collateral currencies (profit only, losses are always realised in USD)”。
- instrument：五个合约 `type: flexible_futures`，`contractSize: 1`（1 张 = 1 个币），`quote: USD`，`tradeable: true`，`suspended: false`。
- CrossEx `KRAKEN_FUTURE_{BTC,ETH,SOL,XRP,DOGE}_USD` 的 tick/最大张数与 PF_ 记录一致（BTC tick 1、max 1200；ETH 0.1/21000；SOL 0.01/340000；XRP 0.0001/50,000,000；DOGE 0.00001/200,000,000），进一步佐证是同一产品。CrossEx 上 Kraken 共 206 个 live 合约，计价全部是 USD。

结论：USD 计价、USD 结算的线性合约，与 USDT/USDC 腿配对时的口径差异放在既有的“费率差估算”（`rateEstimate`）里表达：Kraken 腿记为 `{ price: 'index', settlement: 'USD' }`，金额沿用 1 USDC = 1 USDT = 1 USD 平价假设（`stableParityRates` 已含 USD）。多抵押折扣、抵押币价格风险不建模，也不进入排名。

## 资金费口径

- 规格页：每小时结算（“Every 1 hour at the end of the hour”）；relative funding rate = “The absolute funding rate relative to the spot price at the time of funding rate calculation”；payout = `# of contracts * (relative funding rate * spot price) * time elapsed`；上下限每小时 ±0.50%，n = 8。
- 因此 rate basis 记为 `linear-index-notional-fraction`（与 Lighter 同为“按指数名义”的比例），费率按每小时周期（`intervalHours = 1`）。
- 实测一致性：`fundingRate / relativeFundingRate` ≈ 计算时的现货价（BTC 62257、ETH 1762.27 等，在指数附近），符合“absolute = relative × spot”；BTC relative 1.5236e-5/h × 8 = 1.22e-4，与 Binance BTCUSDT 同时刻 1e-4/8h 同量级。
- `relativeFundingRate` 文档写 “Only returned for perpetual markets when available”；缺失时 feed 不产出该行（不当作 0），ranking 的 current 对比为 null。

## 端到端（kraken-live-check.mts，真实 instruments + 真实 CrossEx 规则）

```
native 208 live 208 rules 206
listings: KRAKEN_FUTURE_{XRP,DOGE,BTC,ETH,SOL}_USD -> PF_{XRP,DOGE,XBT,ETH,SOL}USD, underlying 同名, linear-index-notional-fraction
rejected 201 [native-contract-unverified]   # 五币以外，被 FUNDING_ASSETS 范围过滤，不上页面
rates: PF_XBTUSD 0.000015235941666667/1h, PF_ETHUSD 0.000032420554166667/1h, PF_SOLUSD 0.000005707729166667/1h,
       PF_XRPUSD -0.000002324858333333/1h, PF_DOGEUSD 0.000001847304166667/1h
```
