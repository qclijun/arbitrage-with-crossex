# 01: 场所主报价收敛为一张表

Type: task
Status: resolved

**What to build:** 每个场所的"主报价"（盘口采样、降级估价用哪个合约）只在一处声明，接入新场所时不再多处同步。

背景：Deribit 接入（`.scratch/funding-deribit-book`）评审时发现同一映射散在多处，加一个场所要改 4 个文件：

- `src/server/routes/opportunities.ts:73` `fallbackQuote()`：if 链，HL/Lighter/Deribit→USDC，Kraken→USD，其余 USDT。
- `src/server/funding/book-samples/index.ts:22` `SAMPLED_BOOK_QUOTE`：每场所一个采样报价；`evidence.ts:88` 用它判断中位数可用性。
- `src/server/funding/book-samples/index.ts:26` `REST_POLL_VENUES`。
- `src/core/funding/feeds.ts:301` `FUNDING_QUOTES`：资金费报价，可多值（Binance `['USDT','USDC']`）。
- `src/core/estimate/book-parse.ts` `nativeSymbol` 的 Deribit/Kraken 分支各自写死报价约束。

注意：`FUNDING_QUOTES` 是"可交易报价集合"，主报价是"单值"，两者语义不同，不能直接取 `[0]` 代替而不写明。`SAMPLED_BOOK_QUOTE` 不含 ASTER，`fallbackQuote` 对未知场所默认 USDT——合并后这两点行为要保持或显式决定。

- [x] 一张主报价表（建议放 `core/funding` 或 `core/estimate`，与 `FUNDING_QUOTES` 相邻），`fallbackQuote` 与 `SAMPLED_BOOK_QUOTE` 都从它读。
- [x] 现有每个场所的主报价、未知场所默认值、采样覆盖范围不变（测试断言当前映射）。
- [x] 纯重构，无行为变化；`tests/server` 与 `tests/unit` 相关用例全过。

## Comments

- 2026-11-20：`src/core/funding/primary-quote.ts` 建表；`opportunities.ts` 的 `fallbackQuote` 删除改调 `primaryQuote()`，`book-samples/index.ts` 用 `SAMPLED_VENUES` 从表派生 `SAMPLED_BOOK_QUOTE`（不含 ASTER）。`FUNDING_QUOTES` 未动；单测 `tests/unit/funding-primary-quote.test.ts` 断言映射、USDT 默认、与 feed 报价集的一致性；`funding-deribit-book-samples.test.ts` 补断言 ASTER 不在采样表。commit 6e0a046。
- 2026-11-20 评审：只收敛了报价值。新增场所仍需改 `PRIMARY_QUOTE`、`SAMPLED_VENUES`（与 sampler `feeds` + `REST_POLL_VENUES` 重复）、`FUNDING_QUOTES` 与 `nativeSymbol`，"不再多处同步"未完全达成；重构前即如此，不在本单范围。删除 `FALLBACK_QUOTE` 导出，"主报价"入 `GLOSSARY.md`。
