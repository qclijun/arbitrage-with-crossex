# 06: Deribit 已结算历史，让 Deribit 配对参与 7–365 天窗口排名

Type: task
Status: resolved
Blocked by: 05

**What to build:** Deribit 5 个币种的配对在 7/30/90/180/365 天窗口按官方历史排名，而不是显示 history-leg-missing。

背景（2026-11-19 实测）：`/api/v2/public/get_funding_rate_history?instrument_name=BTC_USDC-PERPETUAL&start_timestamp&end_timestamp` 每小时一行 `{timestamp, interest_1h, interest_8h, index_price, prev_index_price}`。

- [x] 先证明该历史是实际计入持仓的最终资金费（连续计息的小时累计），且与 05 选定的周期模型一致；不成立就停下报告，不接入。
- [x] 缺期、重复、超出请求范围、分页停滞明确报错；周期由时间戳推算，不回填。
- [x] 若某窗口超出接口可回溯范围，显示"不支持"原因而非数据缺失。
- [x] 只对 5 个币种读取，不超出 Deribit 公共接口限额；把 Deribit 加入 `yarn sim:funding` 容量模拟并通过；重启后从已保存历史恢复。
- [x] 离线回归覆盖正/零/负费率、局部失败、与 8h 场所的周期归一化配对；`yarn verify` 和生产构建通过。

## Comments

- 2026-11-19：认领工单 06。完成官方文档与 5 币种 365 天公开只读审计（跨时段重读对照、`get_funding_rate_value` 多时段逐位比对、进行中小时排除与 744 行分页上限实测），见 [evidence/deribit-settled-history.md](../evidence/deribit-settled-history.md)。

## Answer

**Status: resolved。** Deribit 五币（`BTC/ETH/SOL/XRP/DOGE_USDC-PERPETUAL`）已接入官方已结算历史采集、1h 周期推断、持久化与 7–365 天窗口排名（与 8h CEX 及 1h HL 配对标 `rateEstimate`，与 Lighter 同为 `index / USDC` 口径直接配对）。

### 关卡证明

- 见 [evidence/deribit-settled-history.md](../evidence/deribit-settled-history.md)（采集脚本与摘要见 [evidence/deribit-history-check.py](../evidence/deribit-history-check.py) / [evidence/deribit-history-20261119.json](../evidence/deribit-history-20261119.json)）：
  - **最终资金费与 05 模型一致**：`get_funding_rate_history` 仅产出已完成整点小时（在 `03:08Z` 查询 `(03:00Z, now]` 返回 0 条）；跨 4+ 小时重读工单 05 的 48h 抓包（5 合约 × 48 行 = 240 行）全部逐条相等（`reread48hExactMatch: true`）；在 `latest` / `30dAgo` / `300dAgo` 共 15 个切点与 `get_funding_rate_value(t-1h, t)` 逐位一致（最大差 `4.24e-22`）。`interest_1h` 即工单 05 选定的每小时按起点 index 名义价值累计比例，与当前费率 `current_funding / 8` 口径一致；`interest_8h` 不可加，不读取。
  - **回溯与质量**：5 个合约均上市于 2022 年 3–4 月，700 天前仍可读；过去 365 天 5 个合约均为 **8,760 / 8,760** 条整点记录、0 缺期、0 非整点，全部 5 个排名窗口均为 `verified`。接口左开右闭 `(start_timestamp, end_timestamp]`，单次最多返回 744 行（31 天）。

### 实现摘要

- `src/core/funding/history-sources.ts`：新增 `DERIBIT_HISTORY_API`（`/api/v2/public/get_funding_rate_history`）并加入 `SETTLED_ENDPOINTS`；新增 `deribitTimestamp`（仅接受整点毫秒，拒绝秒级或非整点）与 `deribitRate`（仅接受有限数值，保留死区 `0` 为 `'0'`，展开科学计数法为精确十进制文本）；`normalizeOfficialSettlement` 仅读取 `interest_1h`，绝不回退 `interest_8h`。
- `src/core/funding/deribit-history.ts`：新增 `deribitHistorySource`，仅限 `FUNDING_ASSETS` 对应的 5 个 `*_USDC-PERPETUAL`，`maxSegmentDays: 30`，单页最大跨度 720h（< 744 行上限）按 `start_timestamp` 向后无重叠翻页；不回填 `rules`（由 refresher 从已结算时间戳推断 `1h` 周期）；校验 JSON-RPC 错误、`code 10028`/`too_many_requests`（`HistoryRateLimitError`）、超过 744 行（`pagination-stalled`）、合约不匹配、重复/倒序/非整点/超范围/缺失费率与多小时空页。
- `src/core/funding/official-history.ts` 与 `src/core/funding/official-public.ts`：注册 `deribitHistorySource` 并配置 `QUOTAS.DERIBIT = [120, 60_000]`。
- `tests/helpers/funding-capacity.ts`、`tests/unit/funding-history-capacity.test.ts`、`tests/bench/funding-history-capacity.sim.ts`：将 `DERIBIT` 纳入 9 场所容量模拟（`limit: 744, maxSegmentDays: 30`）。

### 验证

- 新增回归：
  - `tests/helpers/funding-deribit-fixture.ts`
  - `tests/unit/funding-deribit-history.test.ts`（5 合约半开区间读取、未审核合约零请求拒绝、超过 30 天按 30 天无重叠向后翻页、正/零/负与科学计数法精度及与 `parseDeribit` 一致性、禁读 `interest_8h`、各类异常/超 744 行/`10028` 限流拒绝）
  - `tests/unit/funding-deribit-ranking.test.ts`（365d ≤30 天分片采集与 1h 周期推断、整点后增量读取、缺期 `partial`、回填局部失败保留短窗、超回溯边界返回 `unsupported` / `historical-source-unsupported`、与 8h CEX、1h HL 及同口径 1h Lighter 跨窗口排名与 `positiveOnly` 过滤）
  - `tests/server/funding-deribit-restore.test.ts`（预算截断恢复续传、完整 365d 重启恢复及增量确认、启动目录失败时通过 `retainedLegs` 保留并恢复刷新）
- `yarn sim:funding`：通过（20 币 × 9 场所共 180 条腿，0 违规，115.11s，报告见 `.scratch/funding-history-records/capacity-2026-11-05.md`）。
- `yarn verify`：通过（token budget ok 1257 文件；后端 259 文件 / 4398 通过 / 8 跳过；web 150 文件 / 2750 通过）。
- `yarn --cwd web build`：通过（vite 生产构建成功，3717 模块）。
