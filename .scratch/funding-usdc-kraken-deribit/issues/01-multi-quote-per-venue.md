# 01: 前置重构：同一场所可承载多个报价币种的合约

Type: task
Status: resolved
Blocked by: None (can start immediately)

**What to build:** 资金费当前费率、原生合约目录与历史采集目前假设"每个场所只定价一种报价币"（Binance 固定 USDT）。改为按合约区分，使 Binance 可同时承载 USDT 与 USDC 两组合约，为 02 铺路。纯重构，用户可见行为不变。

背景（2026-11-19 实测）：CrossEx `rule/symbols` 中 `BINANCE_FUTURE_{BTC,ETH,SOL,XRP,DOGE}_USDC` 全部 live；Binance USDT 与 USDC 永续是独立订单簿，资金费率各自计算（如 ETH USDT +0.0098% vs USDC −0.0003%/8h），不能互相代用。

- [x] 当前费率、合约目录和历史腿均以 (场所, 合约) 为键，不再以"场所 → 唯一报价币"推断合约；同一场所两种报价的合约不会互相覆盖或混用。
- [x] 不引入任何别名、报价折算或 USDT↔USDC 等价假设；未审核的报价组合仍按现有规则 fail-closed 拒绝。
- [x] 现有排名、诊断、重启恢复结果与重构前一致；`yarn verify` 通过。

## Comments

- 2026-11-19：基于 `dev`（`0f76f11`）实现，未提交。当前费率（`market.ts`）、历史腿（`legKey`）、`historyContext` 与 `mapFundingContracts` 原本已按 (场所, 合约) 取键；"场所 → 唯一报价币"的假设只残留在费率解析、Binance 读取清单、官方合约目录的 USDT 过滤，以及旧 `/api/funding-spreads` 的 `场所:base` 连接上，本单只改这几处。
- `nativeFundingId`（审核门）、`pair-valuation`（按合约判定 USDT 结算）与 `history-sources.ts`（逐合约比对 `contractId`）已是按合约区分，未改。Gate/OKX 的 USDT 专用历史与归档路径属于这两家场所自身，未动。
- Bybit/OKX 的官方目录仍只读 USDT 记录；本单只放开 02 需要的 Binance/Aster 分支。

## Answer

**Status: resolved。** 纯重构，用户可见行为不变；未新增任何 USDC 合约或证据。

### 改了哪里

- `src/core/funding/feeds.ts`：`VenueFundingRate` 新增 `quote`，各解析器写明自己的报价币；`FUNDING_QUOTE`（场所 → 一个报价币）改为 `FUNDING_QUOTES`（场所 → 报价币列表，现值不变）；`parseBinanceStyle` 按传入的报价币列表识别合约并据此切出 base；Binance 读取清单为 `FUNDING_ASSETS × FUNDING_QUOTES.BINANCE`。
- `src/core/funding/official-instruments.ts`：Binance/Aster 记录的 `quote` 取自记录本身（要求 `quoteAsset === marginAsset`、`PERPETUAL`），不再硬编码 USDT。是否映射仍由 `nativeFundingId` 决定，未审核的 `BINANCE_FUTURE_*_USDC` 仍以 `native-contract-unverified` 拒绝。
- `src/core/funding/spreads.ts`、`src/server/routes/fundingSpreads.ts`：旧费率差路由的列表带 `quote`，费率按 (场所, base, 报价币) 连接，同一场所的 USDT 与 USDC 合约不会互相覆盖或代价。

### 验证

- 新增离线回归：同一场所 USDT/USDC 两条官方记录各自成合约、USDC 规则仍被拒、`historyContext` 各取各的上市时间（`funding-official-instruments.test.ts`）；Binance 解析同时产出两种报价合约、费率差连接不串用另一报价的费率（`funding-spreads.test.ts`）。
- `yarn verify`：通过（后端 248 文件 / 4282 通过 / 8 跳过；web 150 文件 / 2750 通过）。
- 未运行 `yarn sim:funding`、`yarn --cwd web build`、live 测试。

