# 02: Binance USDC 永续（5 币种）进入当前与历史排名

Type: task
Status: resolved
Blocked by: 01

**What to build:** Funding 页面不再出现 `BINANCE_FUTURE_*_USDC: native-contract-unverified`。Binance BTC/ETH/SOL/XRP/DOGE 的 USDC 永续作为独立腿，与**其他场所**组成方向配对，按当前费率和 7–365 天已结算历史参与排名。

背景（2026-11-19 实测）：Binance `fundingInfo` 显示 USDC 与 USDT 同为 8h 周期、利率分量 0.01%/8h；cap 基本相同但 DOGE 不同（USDT 0.4875%，USDC 0.375%），须按合约读取，不得沿用 USDT 值。

- [x] 每个 USDC 合约有经济标的证明与产品/单位证据（USDC 保证金与结算、线性、1 单位标的），并经当日官方 instrument 记录佐证；证据不成立的合约保持拒绝。
- [x] 当前费率、周期、cap 按 USDC 合约本身读取。
- [x] 历史使用官方已结算费率，并证明其为最终结算值（证据级别与现有场所相同）；缺期、重复、合约不符明确报错。
- [x] **不允许同场所配对**：Binance USDT 与 Binance USDC 不组成候选（用户 2026-11-19 决定）；与其他场所的 USDT/USDC 腿正常配对。
- [x] 仅限 FUNDING_ASSETS 的 5 个币种；不超出 Binance 公共接口限额，`yarn sim:funding` 通过。
- [x] 离线回归覆盖 USDC 腿的映射、正/零/负费率、同场所配对被排除、重启恢复；`yarn verify` 和生产构建通过。

## Comments

- 2026-11-19：认领工单 02（基于 `dev` `ec68802`）。已完成公开接口与 365 天历史只读取证，见 [evidence/binance-usdc-perps.md](../evidence/binance-usdc-perps.md)。

## Answer

**Status: resolved。** Binance BTC/ETH/SOL/XRP/DOGE 的 USDC 线性永续已接入合约映射、当前费率（含逐合约周期与 cap/floor）、7–365 天官方已结算历史采集与跨场所配对排名；Binance USDT 与 Binance USDC 同场所之间严格禁止配对。

### 实现摘要

- `src/core/funding/contract-evidence.ts`：为 `BINANCE:{BTC,ETH,SOL,XRP,DOGE}USDC` 补齐经济标的证明（Binance price 页 + USDⓈ-M Exchange Information + 当日 `exchangeInfo` 记录，证据见 [evidence/binance-usdc-perps.md](../evidence/binance-usdc-perps.md)）；`nativeFundingId` 仅对 `BINANCE` 放行 `USDT` 与 `USDC`（`ASTER`/`BYBIT` 保持 `USDT`）。
- `src/core/funding/official-instruments.ts`：Binance/Aster 原生记录严格 fail-closed 要求 `underlyingType === 'COIN'`，继续拒绝缺失/非 `'COIN'`、非永续、保证金与报价币不一致或非 `TRADING` 合约。
- `src/core/funding/feeds.ts`、`src/core/funding/ranking.ts`、`src/core/funding/market.ts`：`FUNDING_QUOTES.BINANCE` 改为 `['USDT', 'USDC']`（仅请求 `FUNDING_ASSETS × ['USDT', 'USDC']` 共 10 个合约，合计分钟权重 11 / 2400）；`parseBinanceStyle` 与 `binanceFunding` 共用 `parseBinanceInfoRow` 按合约读取并校验 `fundingIntervalHours`、`adjustedFundingRateCap`、`adjustedFundingRateFloor` 并存入 `CurrentFundingRate`（无记录时不沿用 USDT 值，格式非法时明确报 `INVALID_RESPONSE`）。
- `src/core/funding/pair-valuation.ts`：`fundingRateEstimate` 显式禁止 `short.venue === long.venue`（Binance USDT 与 USDC 不组成任何方向配对）；允许 Binance USDC（`mark / USDC`）与其他场所（BYBIT/OKX/GATE/ASTER 的 `mark / USDT`、HL 的 `oracle / USDC`、Lighter/Deribit 的 `index / USDC`、Kraken 的 `index / USD`）组成配对并标明“费率差估算”；保持 Aster 不跨价格口径配对。
- `src/server/funding/judge.ts`、`src/server/funding/book-samples/index.ts`、`src/server/funding/evidence.ts`、`src/server/routes/fundingSpreads.ts`：预览阶段同样以 `same-venue-pair` 拦截同场所配对；`book-samples/index.ts` 导出单一真相源 `SAMPLED_BOOK_QUOTE`，`spreadHistoryOf` 据此避免 `BINANCE_*_USDC` 预览借用 `book-samples.sqlite` 中 Binance USDT 订单簿样本（返回 `entryMedian: unavailable`）；旧版 `GET /api/funding-spreads` 按 `FUNDING_QUOTES` 顺序确定性优先保留 `USDT` 报价。

### 验证

- 新增离线回归：共用夹具 `tests/helpers/funding-binance-usdc-fixture.ts`，覆盖 `tests/unit/funding-binance-usdc.test.ts`（16 例：五币映射与证据、未审核币种/报价/缺失或异常 `underlyingType`/异常记录拒绝、10 合约行情与逐合约 cap/floor、正/零/负费率、缺失/非法费率或 cap 拒绝、跨场所配对与同场所排除）、`tests/unit/funding-binance-usdc-history.test.ts`（3 例：7–365d 历史采集/缺期/重复冲突/合约不符/`FUNDING_ASSETS` 范围限制）、`tests/server/funding-binance-usdc-restore.test.ts`（4 例：预览同场所拦截、USDC 预览不借用 USDT 样本、USDT/USDC 双腿 365d 持久化与重启恢复、启动目录失败时通过 `retainedLegs` 保留并恢复）与 `tests/server/funding-spreads.test.ts`（补充 `BINANCE_FUTURE_*_USDC` 排在前面时仍确定性优先 `USDT`）。同步更新 `tests/unit/funding-official-instruments.test.ts` 与 `tests/server/funding-production-wiring.test.ts` 的 `underlyingType: 'COIN'` 夹具及 `tests/unit/funding-current-feeds.test.ts`。
- 公开只读端到端检查：真实 CrossEx 规则 + Binance 公开接口映射 50 条合约（含全部 5 条 `BINANCE_FUTURE_*_USDC`，0 条被拒），生成 400 条候选（Binance USDC 80 条，同场所 Binance = 0），`FUNDING_FEEDS.BINANCE()` 返回 10 条行情（`DOGEUSDT` cap `0.004875` vs `DOGEUSDC` cap `0.00375`）。
- `yarn sim:funding`：通过（0 违规，65.93s）。
- `yarn verify`：通过（token budget ok 1256 文件；后端 253 文件 / 4331 通过 / 8 跳过；web 150 文件 / 2750 通过）。
- `yarn --cwd web build`：通过（vite 生产构建成功）。
