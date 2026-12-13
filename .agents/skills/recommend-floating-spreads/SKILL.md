---
name: recommend-floating-spreads
description: 只读筛选终端 Funding Spreads 页面的双腿浮动利差（funding-two-leg）机会：用于新开仓选对、评估榜单机会或寻找换仓目标；查已持仓利差改用 review-floating-spreads，开仓复盘改用 review-open。
---
# 推荐浮动利差套利机会

全程只读，使用现有账号与本地数据库，仅执行查询、分析与分层推荐。

## 跑

从项目根目录直接完整运行（在命令末尾加 `; echo EXIT=$?` 读取真实退出码）：

```bash
python3 .agents/skills/recommend-floating-spreads/screen.py ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --coin BTC --notional 2000 ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --json ; echo EXIT=$?
```

约 5–15 秒。退出码 `0` 为证据完整、`2` 为存在缺口或指标未核实（仍输出可用数据）、`1` 为终端不可达或核心榜单读取失败。输出头部 `admission=OFF` 属终端默认关闭人工开仓的状态提示（非数据缺口），仅在下单前需先开启。

## 步骤

**1. 取数。** 运行 `screen.py`；默认参考单批规模为 `$2,000`（按用户预算传 `--notional`，按币种筛传 `--coin`）。若用户同时追问现有持仓精确分段（Boros 锁定 vs 浮动）或换仓损益对比，再调用 `review-floating-spreads` 技能。本机请求若被沙箱拒绝，在允许本机访问的环境重跑同一命令。

完成判据：拿到 `as-of` 台北时间、账户保证金与借款快照、分层候选清单（`Recommended` / `Watch / Rotate` / `Avoid / Traps`）及 `GAPS` 状态，或明确记录退出码 `1` 失败原因。

**2. 核对缺口。** 逐条处理输出里的 `GAPS`：

- **`feeds` 异常/`stale` 或 `history` 为 `restored`/`cutoffBehind`**：点名交易所或窗口；说明榜单不可排或数据时效，将缺失项保留为 `UNKNOWN`。
- **`account/interest rates` 异常（`interestRatesAvailable=False`）**：点名借款利率与负债未核实，保持 `UNKNOWN`，仅在核实利率与净值后再评估扩仓高息或负债币种。
- **`funding-history.sqlite` / `book-samples.sqlite` 缺失或局部未覆盖（含 `book-unverified`）**：对应稳定性、深度、成本或回本天数保留 `UNKNOWN`，仅以已有字段做对比。
- **`risk_report` 失败或含 `UNKNOWN`（如 Gate 403 / 白名单阻断）**：标明组合 IM 缓冲未核实，仅输出纯标的利差对比。
- **退出码 `1`**：直接报告终端不可达与报错并交由用户处理，等待终端恢复后再做推荐。

完成判据：每一条 `GAPS` 都在结论中点名并保留 `UNKNOWN`，全部数字均有实时输出或本地库依据。

**3. 出推荐。** 按以下五段输出中文结论（每个数字带窗口名与 `as-of` 台北时间，严格区分单笔标的质量与账户组合约束）：

1. **账户约束与红线**：`marginBalance`、`availableMargin`、`IM` 覆盖率及距 IM 预警线的缓冲；`USDT` 借款负债与各场所/币种借款利率（点名高息且净值薄的桶）；现有单币/单所集中度及 `RotationSources`（当期转负或低 Carry 在持仓位）。
2. **首选推荐（表 + 逐项拆解）**：优先来自 `Recommended`，列出方向、30d/7d 排名、90d/30d/7d/24h/now APR、30d 胜率与最差单日、往返成本（Maker 平仓 vs 双 Taker）与保守回本天数、Live vs 24h 中位入场基差、盘口前 5 档深度与最高杠杆，并交代需防范的高息借款或集中度风险。
3. **次选 / 仅适合观望或换仓**：总结 `Watch / Rotate`，说明阻塞或待观察项（如已重仓同币种、`already-held`、基差显著劣于 24h 中位时建议在终端预览表单收紧入场价差下限再挂单、`book-unverified`、24h 小幅转负或瞬时 `current-reversed`）。
4. **明确排雷（看似排前但不开）**：总结 `Avoid / Traps` 中榜单靠前但触发硬淘汰项的组合，逐项引用 `disqualifiers` 原因字段与对应具体数字。
5. **执行与换仓建议**：明确 Maker / Hedge 腿分工与盘口单批规模（慢所做 Maker、快所做 Hedge），结合 `RotationSources` 与 IM 缓冲评估先换仓释放 IM 还是轻仓新开。

完成判据：五段齐备，标明 `as-of` 时间与参考批量 `$notional`，且输出中仅包含脱敏后的指标与结论。

## 口径与陷阱

- **单一真值在脚本代码**：分层阈值、评分权重与淘汰规则以 `screen.py` / `screen_sources.py` / `screen_market.py` / `screen_scoring.py` 为准。
- **`current-reversed` 不是硬淘汰**：瞬时 `now<=0` 只是时点警告（记入 `warnings`，降入 Watch/Rotate 且不进 Recommended；窗口强弱只影响 Watch 内排序，不影响分桶，也不得因此从分层清单中消失），不得以此一票否决结构干净的组合（如纯 USDC 低费腿）。只有命中下列硬淘汰项之一（`thin-book`/`adverse-entry-basis`/`recent-24h-severe-neg`/`unstable-30d`/`execution-blocked`）才进 Avoid/Traps，引用时只引实际命中的 `disqualifiers`。
- **Deribit 阻尼区与高息风险**：Deribit 标记价处于指数价 `±0.025%` 阻尼区时瞬时费率为 `0`，盘整期易长期提供低/零多头资金费；开仓前须核对 `DERIBIT USDC` 净值与借款年化（薄净值遇回调会立刻触发高息借款）。
- **Binance USDC 专属费率与 USDT 负债**：`BINANCE_FUTURE_*_USDC` 常享更低费率及更低 USDC 借款利率；当 `CROSSEX USDT` 已有借款负债时，优先选纯 USDC 组合以控制 USDT 负债扩张。
- **高正基差不是免费午餐**：常态 `midBasis` 为正说明该所对平时即存在溢价，开仓吃到的正基差会在平仓时吐出；往返成本区分中性基差不变与 7d 实测平仓基差，平仓优先走 Maker。
- **慢所做 Maker、快所做 Hedge**：当双腿 IOC 延迟差距显著或存在慢场所时，由慢所挂 Maker、快所吃单对冲，以缩短单腿裸露窗口。
- **`rateEstimate`（费率差估算）**：跨口径组合的榜单利差未计入各期价差/基差偏差，同等收益下优先选同口径组合。
