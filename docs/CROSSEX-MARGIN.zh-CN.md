# Gate CrossEx 维持保证金计算

快照日期：2026-12-16。档位表、借币率、折扣率都随 Gate 公告变化，本文数值是当日实测值；
方法与字段不变，参数按文末流程重新读取。账户余额是输入不是参数，查
`GET /api/account`、`GET /api/positions`，不要把快照金额当常数。

## 两个「率」方向相反

| 名称 | 公式 | 危险方向 |
|---|---|---|
| 档位维持保证金率 `maintenanceRate` | `risk_limits` 每档的值，如 0.5% | 越大，单腿占用越多 |
| 账户维持保证金率 MMR（API `maintenanceMarginRate`） | `marginBalance ÷ maintenanceMargin` | ≤100% 触发全仓强平 |

本仓 UI 展示 MMR 的倒数「占用率」`mmUsed = maintenanceMargin ÷ marginBalance`：100% 强平，
67% 起黄、91% 起红（`WATCH_MM_USED=0.67`、`RISK_MM_USED=0.91`）。

## 公式链

### 单腿合约（全仓）

```text
名义价值 = |数量| × 标记价格
维持保证金 = 名义 × 档位维持率 − 速算额 quickCalAmount + 预估平仓手续费
初始保证金 = 名义 ÷ 杠杆 + 预估平仓手续费
```

- 档位式：名义落在哪个区间就整腿套该档费率，不分段累进；速算额是扣减、不是收费，
  保证跨档点连续（HYPE 4/5 档在 $1M 处都算出 $21,300）。
- 预估平仓手续费 = 名义 × 0.075%；平台对平台/减仓单不收。初始保证金的挂单还要加
  预估成交手续费。
- 杠杆不进维持公式，只影响初始保证金和该档的最大杠杆。
- 双向持仓多空两腿分别算后相加，不做净额抵扣；delta 中性 ≠ 维持保证金小。

### 杠杆借币腿

```text
维持保证金 = 仓位价值 × 档位维持率 − 速算额 + 预估平仓手续费
初始保证金 = 仓位价值 ÷ 杠杆倍数 + 预估平仓手续费（空仓的仓位价值要 × 指数价）
```

### 币种（钱包）层：权益、负债、正权益

每个「币种 × 交易所」钱包一行：

```text
equity 币种权益 = balance 余额 + 全仓未实现盈亏
                − Σ逐仓合约初始保证金 − Σ逐仓保证金   （非保证金币种记 0）
可用余额 = balance − 现货冻结 − Σ逐仓订单初始保证金 − Σ逐仓保证金
负债 liability = |min(可用余额 + 全仓未结盈亏, 0)|
```

- **正权益钱包**（`equity > 0`）：价值计入保证金余额作抵押（打折，见下）。余额可以是
  小额现金 + 大额浮盈，照样是正权益。
- **负权益钱包**（`equity < 0`）：全额扣减保证金余额，且 |权益| 成为负债，再额外占
  借币维持保证金 `负债 × 借币维持率`、借币初始保证金 `负债 ÷ 币种杠杆`。

### 账户层

```text
总保证金余额 marginBalance
  = Σ(正权益钱包 × 指数价 × 梯度折扣率) + Σ(负权益钱包 × 指数价) − 现货挂单损失

币种总维持保证金 = Σ(全仓合约维持保证金) + Σ(杠杆仓位维持保证金) + 负债 × 借币维持率
币种总初始保证金 = Σ(全仓合约初始保证金 + 挂单初始保证金)
                  + Σ(杠杆仓位初始保证金 + 挂单初始保证金) + 负债 ÷ 币种杠杆
maintenanceMargin = Σ各币种总维持保证金（× USDT 指数价）
initialMargin     = Σ各币种总初始保证金（× USDT 指数价）

MMR = marginBalance ÷ maintenanceMargin    ≤100% 强平（全仓）
IMR = marginBalance ÷ initialMargin        <100% 自动撤单，只能平仓
availableMargin = marginBalance − initialMargin
```

逐仓强平条件：`逐仓保证金 + 未结盈亏 ≤ 该腿维持保证金`，只处理该腿。
破产价：多头 = 爆仓标记价 × (1 − 该档维持率)，空头 × (1 + 该档维持率)。

### 梯度折扣率

正权益计入保证金余额时按「币种 × 交易所」分档打折：权益（USD 值）落在哪个区间用该档
`discountRate`，越大档折扣越低；负权益不打折、原额扣减——这是不对称的关键。签名接口
`GET /crossex/coin_discount_rate` 返回全部 134 行（coin/exchangeType/tier/minValue/
maxValue/discountRate）。本仓 SDK：`listCrossexCoinDiscountRate()`。

## 参数实测（2026-12-16）

### 全局参数

| 参数 | 值 | 来源 |
|---|---|---|
| 预估平仓手续费率 | 0.075% × 名义 | 官方规则；21 条腿有效费率恒 = 档位率 + 0.075% |
| 借币维持率（USDT、USDC 负债钱包） | 5.00% | 三个负债钱包 `borrowingMaintenanceMargin ÷ liability` 实算 |
| 借币初始率 | 10.00%（杠杆 10×） | 同上钱包 `borrowingInitialMargin ÷ liability` |
| UI 预警阈值（占用率） | 黄 67% / 红 91% | `web/src/panels/accounts/accountsModel.ts` |

注意：本仓清算模型 `web/src/lib/liquidation.ts` 的 `BORROW_MM = 0.1` 是 2026-09-07 旧实测，
与现 5% 不符，模型偏保守，需更新该常量或改为读账户字段现算。无负债钱包没有可观测的
借币率（不是 0%）。

### 当前持仓档位（全部在第 1 档，速算额均为 0）

| 交易对 | 档位维持率 | 有效费率(含手续费) | 下一档门槛(名义) |
|---|---|---|---|
| BINANCE_FUTURE_BTC_USDC | 0.40% | 0.475% | 50,000 |
| BINANCE_FUTURE_ETH_USDC | 0.50% | 0.575% | 2,500,000 |
| BINANCE_FUTURE_ETH_USDT | 0.50% | 0.575% | 4,000,000 |
| OKX_FUTURE_HYPE_USDT | 0.65% | 0.725% | 154,385 |
| BYBIT_FUTURE_DOGE_USDT | 0.75% | 0.825% | 250,000 |
| GATE_FUTURE_BTC_USDT | 1.00% | 1.075% | 15,000,000 |
| GATE_FUTURE_ETH_USDT | 1.00% | 1.075% | 15,000,000 |
| DERIBIT_FUTURE_BTC_USDC | 1.00% | 1.075% | 只有 1 档 |
| DERIBIT_FUTURE_ETH_USDC | 1.00% | 1.075% | 只有 1 档 |
| LIGHTER_FUTURE_BTC_USDC | 1.20% | 1.275% | 只有 1 档 |
| LIGHTER_FUTURE_ETH_USDC | 1.20% | 1.275% | 只有 1 档 |
| OKX_FUTURE_BTC_USDT | 1.25% | 1.325% | 18,106,160 |
| OKX_FUTURE_ETH_USDT | 1.25% | 1.325% | 6,959,250 |
| HYPERLIQUID_FUTURE_BTC_USDC | 1.25% | 1.325% | 只有 1 档 |
| BYBIT_FUTURE_ETH_USDT | 1.30% | 1.375% | 12,000,000 |
| BYBIT_FUTURE_HYPE_USDT | 1.43% | 1.505% | 200,000 |
| BYBIT_FUTURE_BTC_USDT | 1.50% | 1.575% | 14,000,000 |
| DERIBIT_FUTURE_DOGE_USDC | 2.00% | 2.075% | 只有 1 档 |
| HYPERLIQUID_FUTURE_ETH_USDC | 2.00% | 2.075% | 只有 1 档 |
| LIGHTER_FUTURE_DOGE_USDC | 3.99% | 4.065% | 只有 1 档 |
| HYPERLIQUID_FUTURE_HYPE_USDC | 5.00% | 5.075% | 只有 1 档 |

### 当前钱包折扣档（`coin_discount_rate`）

| 钱包 coin/exchangeType | 档位区间 (USD) → discountRate |
|---|---|
| USDT / CROSSEX | 0–∞ → 1.00 |
| USDC / LIGHTER | 0–∞ → 1.00 |
| USDC / HYPERLIQUID | 0–∞ → 1.00 |
| USDC / DERIBIT | 0–∞ → 1.00（当前负权益，不适用打折） |
| USDC / BINANCE | 0–∞ → 0.9999（当前负权益，不适用打折） |
| USDC / GATE | 0–5M → 1.00；5–7.5M → 0.98；7.5–10M → 0.95；10–25M → 0.925；25–50M → 0.90 |

其余币种示例（同接口可查）：BTC/GATE 0–2.5M→1.00、2.5–5M→0.97、5–10M→0.95、10–25M→0.90、
25–50M→0.80；ETH/GATE 0–1M→1.00、1–2.5M→0.98、2.5–5M→0.97、5–10M→0.95、10–20M→0.90、
20–50M→0.70；SOL/GATE 首档 0.95 逐级降至 0.40；BNB/GATE 首档 0.92；XRP/BINANCE 恒 0.85。

## 价格变动时 MMR 怎么动

MMR 是瞬时快照，三条通道同时变：一是分子余额随净浮盈亏变
`Δ = Σ sign × 名义 × Δ价格比`；二是分母腿维持随名义缩放、可能跨档；三是亏损腿把钱包
打成负数后新增借币维持 `借币率 × Δ负债`（按钱包币种计，如 USDC 钱包）。
对冲例：两腿各 $250k、余额 $20k、腿费率 0.5%、借币率现行 5%（旧参数 10% 时为 +63.6%）：
`20000 = 2500f + 12500(f−1) → f ≈ 2.17`；两腿同在 USDT 钱包无借币时 `20000 = 2500f → f = 8`。
快照不含未来资金费与借币利息，结算会直接改分子。

## 字段与代码对应

| 需要的参数 | Gate 接口 | 本仓读取 |
|---|---|---|
| 档位表（rate/deduction/from） | 公开 `GET /crossex/rule/risk_limits` | `GET /api/positions` 的 `marginTiers`，逻辑见 `src/core/marginTiers.ts` |
| 账户与钱包（equity/liability/借币占用） | 签名 `GET /crossex/accounts` | `GET /api/account`；占用率在 `web/src/lib/margin.ts` 现算，不用 Gate 的 `*MarginRate` 原字段 |
| 梯度折扣档 | 签名 `GET /crossex/coin_discount_rate` | 本仓未接入，手工查后填表 |
| 单腿实际维持/初始 | `GET /crossex/positions` | `position.maintenanceMargin`，有效费率 = 该值 ÷ `positionValue` |
| 强平价模型 | — | `web/src/lib/liquidation.ts`：`marginBalance + ΔuPnL − (MM + ΔMM + 借币率×Δ负债)` 二分求根 |

刷新参数：`curl -H "x-arb-token: $(cat api-token)" "http://127.0.0.1:6688/api/positions?fresh=1"`
看 `marginTiers`；钱包借币率 = 账户 assets 里 `borrowingMaintenanceMargin ÷ liability`（liability>0 时）。

官方来源：Gate 帮助中心《跨所账户规则说明》、CrossEx API 文档（`risk_limits` / `coin_discount_rate`）。
