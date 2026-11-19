# 03: Kraken（5 币种）合约映射与当前费率排名

Type: task
Status: resolved
Blocked by: None (can start immediately)

**What to build:** Funding 页面不再出现 `KRAKEN_FUTURE_*_USD: native-source-unwired`。Kraken BTC/ETH/SOL/XRP/DOGE 永续获得官方原生合约映射，与其他场所组成配对，按当前周期费率参与排名（历史见 04）。

背景（2026-11-19 实测）：已有 Kraken 当前费率 feed（`/derivatives/api/v3/tickers`，`PF_*USD`，取 `relativeFundingRate` 为每小时费率，`XBT` 视为 BTC），但没有原生合约目录、经济标的证明，所以全部被拒。CrossEx 符号以 `_USD` 结尾（不是 USDC）；Kraken 永续为多抵押、USD 计价。CrossEx 上 Kraken 共 206 个 live 合约，本工单只做 5 个币种。

- [x] 接入 Kraken 官方 instrument 来源，读取失败按现有 `native-source-failed` 语义处理，不当作下架。
- [x] 审核 Kraken 原生命名（BTC→`XBT`，DOGE 可能为 `XDG`）是否能作为"精确产品编码"而非别名纳入；若与"禁止别名"原则冲突，停下报告，不接入。
- [x] 为每个合约补经济标的证明与产品/单位证据（线性、合约单位、USD 计价与抵押口径），并说明 USD 计价腿与 USDT/USDC 腿配对的口径差异如何表达。
- [x] 当前费率按每小时周期归一化；未知值不当作零。
- [x] 仅限 FUNDING_ASSETS 的 5 个币种，不扩成全市场扫描。
- [x] 离线回归覆盖映射、命名审核分支、读取失败、与 CEX/HL 的配对；`yarn verify` 和生产构建通过。

## Comments

- 2026-11-19：Claude 认领（worktree 基于 dev 0f76f11）。
- 2026-11-19：命名与计价关卡通过，详见 Answer 和 [evidence/kraken-mapping-current.md](../evidence/kraken-mapping-current.md)。

## Answer

关卡结论：可以接入，和“无别名、精确产品编码”原则不冲突。

- XBT：Kraken 自己的 instrument 记录给 `PF_XBTUSD` 写的就是 `base: "BTC"`、`pair: "BTC:USD"`。官方规格页也标为“Bitcoin (BTC)”，并说明“XBT is used on the API”。所以身份直接取 Kraken 的原始字段，我们不做 XBT→BTC 改写。`PF_XBTUSD` 只作为逐个审核过的合约 ID，写在五项表 `KRAKEN_PERPS` 里，没有任何改写或大小写折叠规则。顺带发现 xStocks 的 base 写作 `TSLAx`，按 base 拼 symbol 会需要大小写折叠，这也说明不该用通用规则。
- XDG：不存在。Dogecoin 合约就是 `PF_DOGEUSD`，`base: "DOGE"`。
- 计价口径：线性 multi-collateral，1 张 = 1 个币，USD 保证金、USD 结算，可以用 BTC/ETH/USDT/USDC 等打折充抵押。和 USDT/USDC 腿配对时，沿用“费率差估算”：Kraken 腿记为 `{ price: 'index', settlement: 'USD' }`，金额按 1 USDC = 1 USDT = 1 USD 计。多抵押折扣不建模。
- 费率口径：每小时结算，付款 = 张数 × relative rate × 现货指数价，所以 rate basis 是 `linear-index-notional-fraction`。当前费率取 `relativeFundingRate`，周期 1 小时（feed 已有）。字段缺失时不产出这一行，不当作 0。

实现（只动 Kraken 分支，没碰 feeds.ts）：

- `src/core/funding/official-instruments.ts`：KRAKEN 改读 `GET https://futures.kraken.com/derivatives/api/v3/instruments`。`result !== 'success'` 或 HTTP 失败都按 `native-source-failed` 处理。只收 `PF_`、`flexible_futures`、`quote USD`、`contractSize 1` 的记录。live 条件是 `tradeable && suspended === false`（官方文档说 tradeable 也包括“曾经可交易”的合约）。listing 时间取 `openingDate`。
- `src/core/funding/contract-evidence.ts`：`KRAKEN_PERPS` 五项精确合约 ID，五条经济标的证明（kraken.com/prices + 官方规格页），以及 `FUNDING_SPECS.KRAKEN` 和 `RATE_BASIS.KRAKEN = linear-index-notional-fraction`。
- `src/core/funding/pair-valuation.ts`：增加 Kraken 腿 `{ index, USD }`。只要价格口径或结算币有一项不同，就标为费率差估算，所以 Kraken×Lighter（同为 index、USD 对 USDC）也会标出。已有组合不受影响。
- 回归：`tests/unit/funding-kraken.test.ts`，共 14 例，覆盖：五币映射和证据；XBT/XDG/TSLAX/ETHFI 以及 base 写成 XBT、张数不为 1、已暂停、非 flexible 的记录都被拒；API 错误和 HTTP 失败都报 `native-source-failed`；五币与 CEX/HL 的配对和估算标识；小时费率与 8 小时腿的 current 对比；缺失费率不当作 0。

实测（只读公开端点）：用真实 instruments 加真实 CrossEx 规则，`KRAKEN_FUTURE_{BTC,ETH,SOL,XRP,DOGE}_USD` 都映射到 `PF_{XBT,ETH,SOL,XRP,DOGE}USD`。另外 201 个不在五币内，被 `FUNDING_ASSETS` 范围过滤，不上页面。

验证：`yarn verify` 通过（根 249 个文件、4294 例测试，web 150 个文件、2750 例测试，token budget ok）；`yarn --cwd web build` 通过。

剩余事项：
- Kraken 还没有历史来源（工单 04），所以它的配对现在只作为观察行，带当前费率对比；历史窗口显示 `no-history-source`，不进入历史排名，预览因 history-ineligible 被拦，不能开仓。
- Kraken×Aster 不配对：Aster 不在 `fundingRateEstimate` 的 CEX 列表里，这是原有行为。
