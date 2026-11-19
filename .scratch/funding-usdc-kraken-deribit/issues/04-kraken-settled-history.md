# 04: Kraken 已结算历史，让 Kraken 配对参与 7–365 天窗口排名

Type: task
Status: resolved
Blocked by: 03

**What to build:** Kraken 5 个币种的配对在 7/30/90/180/365 天窗口按官方已结算历史排名，而不是显示 history-leg-missing。

背景（2026-11-19 实测）：`/derivatives/api/v4/historicalfundingrates?symbol=PF_XBTUSD` 每小时一行 `{timestamp, fundingRate, relativeFundingRate}`；`fundingRate` 是**每张合约的绝对 USD 金额**（如 1.27），`relativeFundingRate` 才是比例（如 2.04e-5/h）。

- [x] 先证明该接口返回的是已结算的最终费率；不成立就停下报告，不接入。
- [x] 只使用 `relativeFundingRate`；把绝对值误当比例的情况由回归防住。
- [x] 周期由已结算时间戳推算（每小时），不回填今天的周期；缺期、重复、合约不符、分页停滞明确报错。
- [x] 若某窗口超出接口可回溯范围，显示"不支持"原因而非数据缺失。
- [x] 只对 5 个币种、临近结算时读取，不超出 Kraken 公共接口限额；把 Kraken 加入 `yarn sim:funding` 容量模拟并通过；重启后从已保存历史恢复。
- [x] 离线回归覆盖正/零/负费率、局部失败、与 8h 场所的周期归一化配对；`yarn verify` 和生产构建通过。

## Comments

- 2026-11-19：认领工单 04（基于 `dev` `d929a01`）。完成官方规格文档、OpenAPI 规范与实盘跨时段对照取证，见 [evidence/kraken-settled-history.md](../evidence/kraken-settled-history.md)。

## Answer

**Status: resolved。** Kraken 五币（`PF_XBTUSD`、`PF_ETHUSD`、`PF_SOLUSD`、`PF_XRPUSD`、`PF_DOGEUSD`）已接入官方已结算历史采集、周期推断、持久化和 7–365 天窗口排名（与 8h CEX 及 1h HL/Lighter 配对均保留 `rateEstimate` 估算标识）。

### 关卡证明

- 见 [evidence/kraken-settled-history.md](../evidence/kraken-settled-history.md)（采集脚本与摘要见 [evidence/kraken-history-check.py](../evidence/kraken-history-check.py) / [evidence/kraken-history-20261119.json](../evidence/kraken-history-20261119.json)）：
  - **已结算终态**：Kraken 合约规格规定每小时末自动滚转结算，下一小时费率在上一 1 小时计算窗口结束时锁定；`/v4/historicalfundingrates` 返回已锁定/已结算周期（与 `/v3/tickers` 中的 `fundingRatePrediction` / `relativeFundingRatePrediction` 分离）。将 2026-11-18T22:25Z 留存的 tickers 与 4 小时后读取的 `/v4/historicalfundingrates` `2026-11-18T22:00:00Z` 行逐一比对，5 个合约的 `fundingRate` 与 `relativeFundingRate` 全部逐位一致。
  - **单位与回溯**：只取 `relativeFundingRate`（每小时按指数计的比例，严格处于官方 `[-0.005, +0.005]` 上下限内），与 `parseKraken` 当前费率口径一致；5 个合约当前回溯起点均为 `2025-11-17T09:00:00Z`（约 366.7 天，全部 7/30/90/180/365 天窗口均为 `verified`）。

### 实现摘要

- `src/core/funding/contract-evidence.ts`：导出 `KRAKEN_PERPS` 五项审核合约映射表。
- `src/core/funding/history-sources.ts`：新增 `KRAKEN_HISTORY_API`（`/derivatives/api/v4/historicalfundingrates`）并写入 `SETTLED_ENDPOINTS`；新增 `krakenTimestamp`（仅接受整点 UTC ISO 时间）与 `krakenRate`（仅接受 `[-0.005, +0.005]` 有限数值，展开科学计数法为精确十进制文本）；`normalizeOfficialSettlement` 仅读取 `relativeFundingRate`，绝不读取绝对 USD 金额 `fundingRate`。
- `src/core/funding/kraken-history.ts`：`krakenHistorySource` 仅放行 `KRAKEN_PERPS` 五个合约，不回填 `rules`（由 refresher 从已结算时间戳推断 `1h` 周期）；校验响应结构、`apiLimitExceeded`（`HistoryRateLimitError`）、合约不匹配、超大数组/非空游标（`pagination-stalled`）、乱序/重复/非整点/超范围/无效费率与空结果。
- `src/core/funding/official-history.ts` 与 `src/core/funding/official-public.ts`：注册 `krakenHistorySource` 并配置 `QUOTAS.KRAKEN = [60, 60_000]`。
- `tests/helpers/funding-capacity.ts`、`tests/unit/funding-history-capacity.test.ts`、`tests/bench/funding-history-capacity.sim.ts`：将 `KRAKEN` 纳入 8 场所容量验收模拟。

### 验证

- 新增回归：
  - `tests/helpers/funding-kraken-fixture.ts`
  - `tests/unit/funding-kraken-history.test.ts`（映射、时间过滤、正/零/负与科学计数法精度、禁止 `fundingRate` 冒充 `relativeFundingRate`、重复/倒序/非整点/超界/错合约/空页/游标停滞/超长/限流拒绝）
  - `tests/unit/funding-kraken-ranking.test.ts`（365d 冷启动与 1h 周期推断、整点后增量读取、缺期 `partial`、回填局部失败保留短窗、超回溯边界返回 `unsupported` / `historical-source-unsupported`、与 8h CEX 及 1h HL 跨窗口排名与 `positiveOnly` 过滤）
  - `tests/server/funding-kraken-restore.test.ts`（预算截断恢复续传、完整 365d 重启恢复及增量确认、启动目录失败时通过 `retainedLegs` 保留并恢复刷新）
- `yarn sim:funding`：通过（20 币 × 8 场所共 160 条腿，0 违规，144.73s，报告见 `.scratch/funding-history-records/capacity-2026-11-05.md`）。
- `yarn verify`：通过（token budget ok 1257 文件；后端 256 文件 / 4365 通过 / 8 跳过；web 150 文件 / 2750 通过）。
- `yarn --cwd web build`：通过（vite 生产构建成功，3717 模块）。
