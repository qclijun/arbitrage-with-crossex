# 05: Deribit（5 币种）合约映射与当前费率

Type: task
Status: resolved
Blocked by: None (can start immediately)

**What to build:** Funding 页面不再出现 `DERIBIT_FUTURE_*_USDC: native-source-unwired`。Deribit BTC/ETH/SOL/XRP/DOGE 的 USDC 线性永续获得官方原生合约映射和当前费率，与其他场所组成配对参与排名（历史见 06）。

背景（2026-11-19 实测）：Deribit 无现有 feed（代码注释明确未覆盖）。原生合约为 `*_USDC-PERPETUAL`；资金费**连续计息**，ticker 给 `funding_8h`/`current_funding`，历史接口给每小时 `interest_1h`/`interest_8h`；需按合约逐个读取。BTC/ETH 费率常为 0（死区）。CrossEx 上这些合约 `max_market_size` 为空，可能只支持限价单（本工单不处理执行，只在诊断中如实反映）。

- [x] **先证明**连续计息能无损映射到现有"按结算周期归一化"的模型（例如按小时 `interest_1h` 作为 1h 周期）；不能证明就停下报告，不接入。
- [x] 接入 Deribit 官方 instrument 来源与逐合约当前费率读取；读取失败按 `native-source-failed` 语义处理。
- [x] 为每个合约补经济标的证明与产品/单位证据（USDC 线性、合约单位、index 口径）。
- [x] 未知值不当作零；真实的 0 费率与缺失可区分。
- [x] 仅限 FUNDING_ASSETS 的 5 个币种，逐合约读取不超出 Deribit 公共接口限额。
- [x] 离线回归覆盖映射、证明不成立分支、零费率、与 CEX/HL 的配对；`yarn verify` 和生产构建通过。

## Comments

- 2026-11-19：Claude 认领。先做关卡，证据见 [evidence/deribit-mapping-current.md](../evidence/deribit-mapping-current.md)。

## Answer

关卡通过：Deribit 连续计息可以无损映射到每小时周期，已接入。Deribit 5 个币种的 USDC 线性永续有官方映射和当前费率，可以和 CEX/HL/Lighter 配对排名。

- 关卡证据（2026-11-19，只读公共接口与官方知识库）：
  - 官方公式：瞬时费率以 8 h 口径表示，按"费率 × USDC 头寸 × 时段/8h"连续计入；示例按 index 计头寸。
  - 历史每小时一行，无缝无重；`interest_1h` 与 `get_funding_rate_value(t−1h, t)` 逐位一致。
  - 分母是小时起点 index（`prev_index_price`）：Σ(`interest_1h` × 起点 index) 能复原任意 8 h 窗口值（205 个窗口，最大相对误差 3e-4）。所以按小时相加不丢金额，口径同 Lighter（`linear-index-notional-fraction`）。
  - `interest_8h`/`funding_8h` 的分母是窗口起点 index，不可加，不能作为周期费率。
  - 当前费率取 `current_funding / 8`，周期 1 h，与 06 要存的 `interest_1h` 同一周期。分钟采样中，`current_funding` 的时间积分与已计值一致。
  - 死区内的 `0.0` 是真实零；缺失、`null` 或非数字时整个场所读取失败，不当作零。
- 实现：
  - `official-instruments.ts`：`get_instruments?currency=USDC&kind=future`，只收 `BASE_USDC-PERPETUAL` 的 USDC 线性永续；`is_active && state=open` 才算 live。读取失败按 `native-source-failed` 处理。
  - `contract-evidence.ts`：`nativeFundingId`。5 个经济标的证明：`get_currencies` 的 `currency_long`，其 UUID 与合约 `base_currency_uuid` 一致。产品证据为 Linear Perpetual 规格，资金费规格为 Funding Specifications，费率口径为 index。
  - `feeds.ts`：只对 FUNDING_ASSETS 逐个读 ticker，每轮 5 次，远低于公共限额每秒 20 次。精确十进制 `eighth()`，周期 1 h；`FUNDING_QUOTE.DERIBIT = 'USDC'`。
  - `pair-valuation.ts`：Deribit 为 index/USDC 口径；与 CEX(mark)、HL(oracle) 配对时标"费率差估算"，与 Lighter 同口径直接配对。
  - `feed-errors.ts`：失败诊断保留 `instrument_name`，能看出是哪个合约失败。
- 回归：新增 `tests/unit/funding-deribit.test.ts`，覆盖映射、未审核/关闭/非 USDC 拒绝、API 错误 → `native-source-failed`、正/负/零费率、缺失不当作零、与 CEX/HL 配对。`tests/server/funding-spreads.test.ts` 的 Deribit 从 `no-feed` 改为读取失败。`yarn verify` 全过（后端 249 文件 / 4291 测试，UI 150 / 2750），`yarn --cwd web build` 通过。
- 未做：历史（06）；执行约束（`max_market_size` 为空，只限价）；Deribit 订单簿/深度。
- 风险：`current_funding` 是瞬时点值，按 1e-8 取整，分钟间跳动大，当前费率排名比"本期累计预测"型场所更噪。06 接入前，Deribit 配对在 7–365 天窗口仍是 history-leg-missing。
