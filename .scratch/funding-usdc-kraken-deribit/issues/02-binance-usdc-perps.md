# 02: Binance USDC 永续（5 币种）进入当前与历史排名

Type: task
Status: ready-for-agent
Blocked by: 01

**What to build:** Funding 页面不再出现 `BINANCE_FUTURE_*_USDC: native-contract-unverified`。Binance BTC/ETH/SOL/XRP/DOGE 的 USDC 永续作为独立腿，与**其他场所**组成方向配对，按当前费率和 7–365 天已结算历史参与排名。

背景（2026-11-19 实测）：Binance `fundingInfo` 显示 USDC 与 USDT 同为 8h 周期、利率分量 0.01%/8h；cap 基本相同但 DOGE 不同（USDT 0.4875%，USDC 0.375%），须按合约读取，不得沿用 USDT 值。

- [ ] 每个 USDC 合约有经济标的证明与产品/单位证据（USDC 保证金与结算、线性、1 单位标的），并经当日官方 instrument 记录佐证；证据不成立的合约保持拒绝。
- [ ] 当前费率、周期、cap 按 USDC 合约本身读取。
- [ ] 历史使用官方已结算费率，并证明其为最终结算值（证据级别与现有场所相同）；缺期、重复、合约不符明确报错。
- [ ] **不允许同场所配对**：Binance USDT 与 Binance USDC 不组成候选（用户 2026-11-19 决定）；与其他场所的 USDT/USDC 腿正常配对。
- [ ] 仅限 FUNDING_ASSETS 的 5 个币种；不超出 Binance 公共接口限额，`yarn sim:funding` 通过。
- [ ] 离线回归覆盖 USDC 腿的映射、正/零/负费率、同场所配对被排除、重启恢复；`yarn verify` 和生产构建通过。
