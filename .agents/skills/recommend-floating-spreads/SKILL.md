---
name: recommend-floating-spreads
description: 只读筛选并推荐终端 Funding Spreads 页面的双腿浮动利差（funding-two-leg）开仓或换仓机会：综合多窗口利差与 30/90 天稳定性、实付手续费与盘口基差回本、账户保证金缓冲、借款利率与持仓集中度排雷。用于「推荐浮动利差 / 选什么开仓 / Funding Spread 看哪些机会 / 换仓去哪里」；查现有持仓利差改用 review-floating-spreads，开仓复盘改用 review-open。
---
# 推荐浮动利差套利机会

只读筛选：一次采集终端榜单、账户保证金与借款利率、历史资金费稳定性、盘口深度与风险报告，再给出分层推荐。保持只读，使用现有账号与本地数据库，绝不下单、撤单、划转或改配置。

## 跑

从项目根目录运行（在命令末尾加 `; echo EXIT=$?` 读取真实退出码，不接管道吞掉退出码）：

```bash
python3 .agents/skills/recommend-floating-spreads/screen.py ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --coin BTC --notional 2000 ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --json ; echo EXIT=$?
```

约 5–15 秒。退出码 `0` 全证据覆盖、`2` 存在缺口或预警（仍输出可用数据）、`1` 终端不可达或核心榜单读取失败。

## 步骤

**1. 取数。** 运行 `screen.py`；默认参考单批规模为 `$2,000`（可按用户预算传 `--notional`，按币种筛传 `--coin`）。若用户同时追问现有持仓精确分段（Boros 锁定 vs 浮动）与换仓损益对比，补跑 `python3 .agents/skills/review-floating-spreads/spreads.py ; echo EXIT=$?`。本机请求若被沙箱拒绝，按工具权限流程在允许本机访问的环境重跑。

完成判据：拿到 `as-of` 台北时间、账户保证金与借款快照、分层候选清单（`Recommended` / `Watch` / `Avoid`）及 `GAPS` 状态，或明确记录退出码 `1` 失败原因。

**2. 核对缺口。** 逐条处理输出里的 `GAPS`：

- **`feeds` 失败或 `stale` / `history` 为 `restored` 或 `cutoffBehind`**：点名交易所或窗口；标注榜单不可排或数据时效，不将 `UNKNOWN` 当成 `0`。
- **`funding-history.sqlite` 或 `book-samples.sqlite` 缺失 / 样本不足**：对应稳定性、常态基差或盘口深度保留 `UNKNOWN`（回本仅能参考费率估算），不拿猜测值填补。
- **`risk_report` 失败或含 `UNKNOWN`（如 Gate 403 / 白名单阻断）**：标明组合 IM 缓冲未核实；账户字段缺失时只做纯标的利差比较，不声称账户可安全加仓。
- **退出码 `1`**：直接报告终端不可达与报错，停手交由用户处理，不使用旧缓存冒充当前推荐。

完成判据：每一条 `GAPS` 都在结论中点名并保留 `UNKNOWN`，无猜测填充。

**3. 出推荐。** 按以下五段输出中文结论（每个数字带窗口名与 `as-of` 台北时间，严格区分单笔标的质量与账户组合约束）：

1. **账户约束与红线**：`marginBalance`、`availableMargin`、`IM` 覆盖率及距 `1.20x` 预警线缓冲；`USDT` 借款负债与各场所/币种借款利率（点名高息且净值薄的桶）；现有单币/单所集中度及是否有 `RotationSources`（当期转负或低Carry在持仓位）。
2. **首选推荐（表 + 逐项拆解）**：优先来自 `Recommended`，列出方向、30d/7d 排名、90d/30d/7d/24h/now APR、30d 胜率与最差单日、往返成本（Maker 平仓 vs 双 Taker）与保守回本天数、Live vs 24h 中位入场基差、盘口前 5 档深度与最高杠杆，并交代需防范的单所集中度或高息借款风险。
3. **次选 / 仅适合观望或换仓**：总结 `Watch / Rotate`，说明阻塞项（如已重仓同币种、`already-held`、基差显著劣于 24h 中位需等 `entryFloorBp`、或 24h 小幅转负）。
4. **明确排雷（看似排前但不开）**：总结 `Avoid / Traps` 中榜单靠前但触发硬淘汰项的组合（`current-reversed`、`thin-book`、`adverse-entry-basis`、`unstable-30d`、`execution-blocked`），给出具体数字依据。
5. **执行与换仓建议**：明确 Maker / Hedge 腿分工与盘口单批规模（慢所做 Maker、快所做 Hedge），结合 `RotationSources` 与 IM 缓冲评估应「先换仓释放 IM」还是「轻仓新开」。

完成判据：五段齐备，标明 `as-of` 时间与参考批量 `$notional`，且不泄露 `userId`、钱包地址与凭据。

## 口径与陷阱

- **算法单一真值在 `screen.py` / `screen_sources.py` / `screen_market.py` / `screen_scoring.py`**：调整分层门槛或打分口径直接改脚本，不在此文件复写阈值。
- **Deribit 阻尼区与高息风险**：Deribit 标记价贴近指数价 `±0.025%` 阻尼区时瞬时费率为 `0`，盘整期易长期提供低/零多头资金费；但需同时核对 `DERIBIT USDC` 净值与借款年化（高息且低净值时回调易立刻触发高息借款）。
- **Binance USDC 专属费率与 USDT 负债**：`BINANCE_FUTURE_*_USDC` 常享更低做单/吃单费率及更低 USDC 借款利率；当 `CROSSEX USDT` 已有借款负债时，优先选纯 USDC 组合避免扩大 USDT 负债。
- **高正基差不是免费午餐**：常态 `midBasis` 为正说明平时该所对即有溢价，开仓吃到的正基差会在平仓时吐出；往返成本区分「中性基差不变」与「7d 实测平仓基差」，平仓优先走 Maker。
- **慢所做 Maker、快所做 Hedge**：当双腿交易所 `MARKET IOC` 中位延迟差 `>= 300ms`（如链上 DEX vs CEX）时，让慢所挂 Maker、快所吃单对冲，防止对冲时单腿长期裸露。
- **`rateEstimate`（费率差估算）**：跨口径（如 `index` vs `mark`、或 `USDC` vs `USDT`）组合的榜单利差未计入各期价差/基差偏差，同等收益下优先选同口径组合。
