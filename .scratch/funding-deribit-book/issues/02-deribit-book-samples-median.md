# 02: Deribit 进入分钟盘口采样，7 天中位数可用

Type: task
Status: resolved
Blocked by: 01

**What to build:** 含 Deribit 腿的配对在 Open this pair 预览中出现 7-day median，不再长期显示「No median」。入场价差下限按现有规则取 max(预览, 7 天中位数) − 2bp，不再只靠预览价。

背景：每分钟盘口采样器只覆盖 OKX/HL/Binance/Bybit/Gate（WebSocket）和 Kraken/Lighter（REST 轮询）。中位数查询要求 maker/hedge 两腿所在场所都登记了采样报价，Deribit 没有登记，所以中位数永远为空。没有中位数不阻断开仓，只是下限质量下降。

- [x] Deribit 按 REST 轮询加入采样，与 Kraken/Lighter 同一模式，采样报价登记为 USDC，覆盖现有资金费资产集合。
- [x] 请求频率在 Deribit 公共限额内（每分钟每资产一次，远低于每秒 20 次），单次读取失败只跳过该分钟，不影响其他场所采样。
- [x] 满足现有最少 1 天样本后，含 Deribit 腿的预览显示 7-day median，入场价差下限按中位数规则计算。
- [x] 离线测试：Deribit 轮询写入样本、失败跳过、Deribit 配对能读到 spread history。

## Comments

- 2026-11-20：接续工单 01，沿用 Kraken/Lighter 的逐币串行 REST 轮询模式将 `DERIBIT` 纳入每分钟盘口采样（`SAMPLED_BOOK_QUOTE.DERIBIT = 'USDC'`，覆盖 `FUNDING_ASSETS` 全部 5 个资产，每分钟共 5 次请求，每币串行一次，不占满代理池并远低于每秒 20 次公共限额）。

## Answer

**Status: resolved。** Deribit 线性 USDC 永续已接入每分钟盘口采样器与 7 天入场价差中位数计算：

- `src/server/funding/book-samples/index.ts`：
  - `SAMPLED_BOOK_QUOTE` 新增 `DERIBIT: 'USDC'`，供 `spreadHistoryOf` 校验（非 `USDC` 报价的 Deribit 合约不借用 `USDC` 样本）。
  - 导出 `restBookPolls()`，统一生成 `['KRAKEN', 'LIGHTER', 'DERIBIT']` 的逐币 REST 轮询项并传给 `createBookSampler`；单次读取失败仅跳过该币该分钟并记录安全日志（不暴露上游报文），不影响其他币种或其余场所采样。
- 离线验证：
  - `tests/server/funding-deribit-book-samples.test.ts`：覆盖 `DERIBIT: 'USDC'` 注册、`FUNDING_ASSETS`（5 币）每分钟串行轮询写入 `book-samples.sqlite`（含 BTC 小数数量与 DOGE 整数数量）、单币/整场失败跳过而不影响 Kraken/Lighter 与其他币种、`MIN_MINUTES - 1` 返回 `few-samples`、满足 1 天样本后 Deribit 作 maker（BUY/SELL）与作 hedge 均返回 `entryMedian`（`known`）并按 `max(preview, median) - 2bp` 计算 `entryFloorBp`、以及非 `USDC` Deribit 符号拒绝借用 `USDC` 样本。
  - `yarn verify`：通过（token budget ok 1270 文件；后端 261 文件 / 4421 通过 / 8 跳过；web 150 文件 / 2750 通过）。
  - `yarn --cwd web build`：通过（vite 生产构建成功，3717 模块）。
