# 01: Deribit 订单簿接入，开仓预览拿到 maker 价

Type: task
Status: resolved
Blocked by: None (can start immediately)

**What to build:** Funding → Open this pair 中，凡含 Deribit 腿的配对（Deribit 做 maker 或 hedge 都算），预览不再报 `no maker price: the maker book could not be read`。Maker 价、保证金、场景金额（one-time costs / hold result / payback）、Daily net funding、Entry spread 都应正常显示，配对可以被接受。

背景（2026-11-20 排查）：报错直接来自 judge 的 `maker-price-unknown` 阻断。根因是共享盘口读取的场所来源表和原生符号映射里都没有 `DERIBIT`，所以 Deribit 腿的盘口每次都返回 `unsupported`，maker 价为空，其余 UNKNOWN 都是连带结果。`funding-usdc-kraken-deribit/05` 只接了映射和当前费率，并明确写了「未做：Deribit 订单簿/深度」，所以这不是回归。

只读实测（2026-11-20）：
- `public/get_order_book?instrument_name=DOGE_USDC-PERPETUAL` 不需认证即可读，返回 `bids/asks` 为 `[price, amount]`。
- `public/get_instrument`：DOGE 的 `contract_size=1`，BTC 的 `contract_size=0.0001`，两者都是 `instrument_type=linear`、`settlement_currency=USDC`。
- CrossEx `rule/symbols` 中 `DERIBIT_FUTURE_DOGE_USDC` 为 live，`max_market_size=null`、`max_limit_size=null`。Lighter 同样是 null 且 MARKET 正常成交，所以 null 不能说明「只支持限价」。

- [x] CrossEx `DERIBIT_FUTURE_<BASE>_USDC` 映射到 Deribit `<BASE>_USDC-PERPETUAL`。非 USDC 报价返回不支持，反向合约（如 `BTC-PERPETUAL`）绝不接入。
- [x] **先证明**盘口 `amount` 的单位：是以币计，还是合约数，需乘 `contract_size`。用 BTC（0.0001）和 DOGE（1）各核对一次，并在工单留证据。单位不成立就停下报告。
- [x] 读取失败按现有盘口诊断语义返回，写明 category 和 stage，不暴露上游报文。
- [x] 预览中 Deribit 做 maker 腿、做 hedge 腿两种方向都拿到 maker 价，`maker-price-unknown` 不再出现。
- [x] 核对共享盘口来源表扩大后的连带影响：Opportunities 页的盘口估算开始覆盖 Deribit 且结果合理；Boros 侧依据可读盘口场所集合决定的场所显示不变，或变化经确认无害。
- [x] 离线测试：解析 fixture（含单位换算）、符号映射（USDC 接入，其他拒绝）、失败诊断、Deribit maker/hedge 两个方向的预览不再出现该阻断。不加实盘测试。

## Comments

- 2026-11-20 只读单位实测证据（未认证请求 `https://www.deribit.com/api/v2/public/`）：
  - **`BTC_USDC-PERPETUAL`**（`contract_size=0.0001`、`min_trade_amount=0.0001`、`tick_size=0.1`、`instrument_type=linear`、`settlement_currency=USDC`）：
    - `get_order_book?instrument_name=BTC_USDC-PERPETUAL&depth=5`（`timestamp=1795114455799`、`state="open"`）：`bids=[[62965.6, 2.1588], [62965.5, 0.1501], [62965.4, 0.2495]]`，`asks=[[62965.7, 3.6246], [62966.0, 0.1501], [62966.9, 2.7389]]`；顶档买单名义价值 `2.1588 × 62965.6 ≈ $135,930`。
    - `get_last_trades_by_instrument` 对照：`amount=0.0036, contracts=36.0`、`amount=0.0087, contracts=87.0`（`amount = contracts × contract_size`）。`stats` 对照：`volume=56862.2192`、`volume_usd=3589531168.83`（`volume_usd / volume ≈ 63126.82`，位于 24h `[61988.5, 64028.6]` 内）。
  - **`DOGE_USDC-PERPETUAL`**（`contract_size=1`、`min_trade_amount=1`、`tick_size=1e-5`、`instrument_type=linear`、`settlement_currency=USDC`）：
    - `get_order_book?instrument_name=DOGE_USDC-PERPETUAL&depth=5`（`timestamp=1795114458758`、`state="open"`）：`bids=[[0.05884, 6171.0], [0.05883, 1102869.0], [0.05882, 864339.0]]`，`asks=[[0.05889, 280183.0], [0.0589, 548651.0], [0.05891, 818194.0]]`。
    - 成交与统计对照：`amount=7201.0, contracts=7201.0`；`volume=8376702.0`、`volume_usd=493631.97`（均价 `0.058929`，位于 24h `[0.05766, 0.05974]` 内）。
  - **结论**：Deribit 线性 USDC 永续盘口 `bids`/`asks` 的 `amount` **已按标的基础币（base coin）计数**（无需再乘 `contract_size`，`sizeMult = 1`）。
- 2026-11-20 连带影响核对：
  - `src/server/routes/opportunities.ts`：已核对 `BOOK_VENUES` 仅在 `rulesAvailable=false` 降级分支和 `boros/client.ts` 使用；将 `fallbackQuote('DERIBIT')` 设为 `'USDC'`，使降级回退和常规规则模式均按 `ETH_USDC-PERPETUAL` 读取 Deribit 盘口并计入滑点/APR（无 `unsupported` 报错）。
  - `src/core/boros/client.ts`：既有场所名称（`lighter`、`Lighter`、`HYPERLIQUID`、`okx`、`Kucoin`）显示完全不变；`deribit` 经 `BOOK_VENUES.has('DERIBIT')` 规范化为 `'Deribit'`。

## Answer

**Status: resolved。** Deribit 线性 USDC 永续公共盘口已接入共享盘口层（`depth=100`，`sizeMult=1` 按币计）：

- `src/core/estimate/book-parse.ts` 与 `src/core/estimate/books.ts`：拆出纯解析模块 `book-parse.ts`（保持各文件在 5,000 token 预算内）并从 `books.ts` 原样重导出；`nativeSymbol` 仅映射 `DERIBIT` 的 `USDC` 报价为 `<BASE>_USDC-PERPETUAL`（拒绝非 `USDC` 与空白币种，不映射反向合约）；新增 `parseDeribitBook`（拒绝 JSON-RPC `error` 与非 `open` 状态，按 base coin 原样解析并按买降/卖升排序）；`BOOK_SOURCES.DERIBIT` 接入 `GET https://www.deribit.com/api/v2/public/get_order_book?instrument_name=...&depth=100`；`fetchVenueBookWithDiagnostics` 与 `venueSizeMultiplier` 在 `nativeSymbol` 为 `null` 时于 `setup` 阶段直接返回 `unsupported` / `null`（零请求，不泄露上游响应）。
- `src/server/routes/opportunities.ts`：`fallbackQuote` 新增 `DERIBIT -> 'USDC'`，确保 `/api/opportunities` 在规则表不可用降级时也走 USDC 合约。
- 离线验证：`yarn verify:fast` 及 `tests/unit/books.test.ts`、`tests/unit/boros-client.test.ts`、`tests/server/venue-book-diagnostics.test.ts`、`tests/server/venue-book-proxy.test.ts`、`tests/server/funding-deribit-book.test.ts`、`tests/server/opportunities.test.ts`（6 文件 / 148 测试）全部通过。
