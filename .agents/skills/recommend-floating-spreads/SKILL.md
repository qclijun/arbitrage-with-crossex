---
name: recommend-floating-spreads
description: 只读筛选终端 Funding Spreads 页面的双腿浮动利差（funding-two-leg）机会：用于新开仓选对、比较扣息收益与保证金效率、模拟等额换仓；查已持仓利差改用 review-floating-spreads，开仓复盘改用 review-open。
---
# 推荐浮动利差套利机会

全程只读，使用现有账号与本地数据库，仅执行查询、分析与分层推荐。

## 跑

从项目根目录直接完整运行（在命令末尾加 `; echo EXIT=$?` 读取真实退出码）：

```bash
python3 .agents/skills/recommend-floating-spreads/screen.py ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --coin BTC --notional 2000 ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --horizon 14 --json ; echo EXIT=$?
```

一次运行选一条命令。退出码 `0` 表示查询无 GAPS，`2` 表示有缺口但仍有可用数据，`1` 表示终端不可达或核心榜单读取失败。单项另查 `economics.missing` 和 `comparisons[].missing`。输出头部 `admission=OFF` 属终端默认关闭人工开仓的状态提示（非数据缺口），仅在下单前需先开启。

## 步骤

**1. 取数。** 运行 `screen.py`；默认参考单批规模为 `$2,000`（按每腿名义金额传 `--notional`，按币种筛传 `--coin`）。默认按 30 天比较，短持传 `--horizon 7` 或 `--horizon 14`。优先用 `--json` 一次获取同一快照的所有窗口和换仓明细。若用户追问现有持仓精确分段（Boros 锁定 vs 浮动）、真实历史损益或共同腿复用，再调用 `review-floating-spreads` 技能。本机请求若被沙箱拒绝，在允许本机访问的环境重跑同一命令。

完成判据：拿到 `as-of` 台北时间、账户保证金与借款快照、分层候选清单（`Recommended` / `Watch / Rotate` / `Avoid / Traps`）及 `GAPS` 状态，或明确记录退出码 `1` 失败原因。

**2. 核对缺口。** 逐条处理输出里的 `GAPS`：

- **`feeds` 异常/`stale` 或 `history` 为 `restored`/`cutoffBehind`**：点名交易所或窗口；说明榜单不可排或数据时效，将缺失项保留为 `UNKNOWN`。
- **`account/interest rates` 异常（`interestRatesAvailable=False`）**：点名借款利率与负债未核实，保持 `UNKNOWN`，仅在核实利率与净值后再评估扩仓高息或负债币种。
- **`funding-history.sqlite` / `book-samples.sqlite` 缺失或局部未覆盖（含 `book-unverified`）**：对应稳定性、深度、成本或回本天数保留 `UNKNOWN`，仅以已有字段做对比。
- **`risk_report` 失败或含 `UNKNOWN`（如 Gate 403 / 白名单阻断）**：标明组合 IM 缓冲未核实，仅输出纯标的利差对比。
- **退出码 `1`**：直接报告终端不可达与报错并交由用户处理，等待终端恢复后再做推荐。

完成判据：每一条 `GAPS` 都在结论中点名并保留 `UNKNOWN`，全部数字均有实时输出或本地库依据。

**3. 比较同一批量的收益。** 先查 `accountComparison`。为假时仅报告标的和缺口。为真时对照原 `recommended` 回本顺序和 `economics.efficiencyRank`，核对下列情景。

- 按所选持有期的 `periods[天数].returnOnImPct` 降序。入榜须通过原推荐筛选、当前利差及稳定性有数据、净收益为正、开仓后 IM 缓冲为正。排名为空时说明阻塞项。杠杆、实时盘口、费率或借款缺失的组合不能据此扩仓。单个 books/symbols 缺口只影响相关组合。高息、同币、同所、已有仓位的风险标签仍需人工评估。
- 对每个首选列 7/14/30 天 `netUsd`、所选期资金费/往返/新增利息、扣息回本、两腿杠杆、理论最低 IM、期内 IM 净回报和开仓后缓冲。比较 `stressNetUsd`，点明收益转负的情景。仅有 `beforeInterestUsd` 时标“未扣息”，扣息后为 UNKNOWN。
- 对 `rotationSources[].comparisons` 用 `targetId` 对应新仓。对比同期限 `holdUsd`、`switchUsd`、`deltaUsd` 及理论 IM 变化。负或零增量优先继续持有。正增量还需核对可减量、实际预览 IM、借款和成交成本。每项独立，多个来源指向同一目标时不能累加。没有可核实的比较时说明原因。

完成判据为列明净收益和回本排名分歧、换仓相对持有的增量，以及决定能否新增的账户限制。证据不足时逐项标 UNKNOWN。

**4. 出推荐。** 按以下五段输出中文结论（每个数字带窗口名与 `as-of` 台北时间，严格区分单笔标的质量与账户组合约束）：

1. **账户约束与红线**：`marginBalance`、`availableMargin`、`IM` 覆盖率及距 IM 预警线的缓冲；`USDT` 借款负债与各场所/币种借款利率（点名高息且净值薄的桶）；现有单币/单所集中度及 `RotationSources`（当期转负或低 Carry 在持仓位）。
2. **首选推荐（表 + 逐项拆解）**：优先来自 `Recommended`，列出方向、30d/7d 排名、90d/30d/7d/24h/now APR、30d 胜率与最差单日、往返成本（Maker 平仓 vs 双 Taker）与保守回本天数、Live vs 24h 中位入场基差、盘口前 5 档深度与最高杠杆，并交代需防范的高息借款或集中度风险。
3. **次选 / 仅适合观望或换仓**：总结 `Watch / Rotate`，说明阻塞或待观察项（如已重仓同币种、`already-held`、基差显著劣于 24h 中位时建议在终端预览表单收紧入场价差下限再挂单、`book-unverified`、24h 小幅转负或瞬时 `current-reversed`）。
4. **明确排雷（看似排前但不开）**：总结 `Avoid / Traps` 中榜单靠前但触发硬淘汰项的组合，逐项引用 `disqualifiers` 原因字段与对应具体数字。
5. **执行与换仓建议**：明确 Maker / Hedge 腿分工与盘口单批规模（慢所做 Maker、快所做 Hedge），结合 `RotationSources` 与 IM 缓冲评估先换仓释放 IM 还是轻仓新开。

完成判据：五段齐备，标明 `as-of` 时间与参考批量 `$notional`，且输出中仅包含脱敏后的指标与结论。

## 情景计算边界

- `screen_economics.py` 用 min(30d, 7d) APR、单腿名义 N、365 天单利和 Maker 平仓成本。开仓取实时一档，未来平仓取 7d 中位。最低 IM = N/空腿最高杠杆 + N/多腿最高杠杆。缓冲扣 1.15 × 新 IM 和入场手续费。收益率为所选期净收益除以最低 IM，实际保证金、维持保证金与强平距离另核。
- `borrow` 按各腿场所和币种汇总开仓手续费与浮盈亏，USDT 优先同名桶，缺失才用 CrossEx USDT。估算净值负缺口变化，减债最多到现有负债。基准价格不变，涨跌 10% 仅冲击这笔新增头寸，假定差额全期按当前利率计息。IM 不直接视为借款。忽略账户其他仓位联动、资金费再融资、转账与实际扣款时点。
- 压力情景各自独立，包括利差减半、等幅反转三天、平仓恶化 5bp、借款利率翻倍、涨跌引起的利息变化及双 Taker 退出。`venueStress` 以最近的 UTC 00、08 或 16 时为共同截止，按两腿前 7 个完整日的日均结算率和当前名义测算单所资金费归零的毛收入变化，报告覆盖组数，仅限已匹配的 funding-two-leg 切片。
- 换仓按单批和双腿可减名义的较小值，旧仓现在双 Taker 一档退出，新仓完整往返，对照旧仓继续收息再 Maker 平仓。两方案共用原开仓成本，差额中抵消。共同腿也按先平后开，部分批次沿用参考批量历史 bp，未计实时走簿、排队与额外执行损失。正差额仅是情景值。

## 口径与陷阱

- **单一真值在脚本代码**：分层阈值、评分权重与淘汰规则以 `screen.py` / `screen_sources.py` / `screen_market.py` / `screen_scoring.py` / `screen_economics.py` 为准。
- **`current-reversed` 不是硬淘汰**：瞬时 `now<=0` 只是时点警告（记入 `warnings`，降入 Watch/Rotate 且不进 Recommended；窗口强弱只影响 Watch 内排序，不影响分桶，也不得因此从分层清单中消失），不得以此一票否决结构干净的组合（如纯 USDC 低费腿）。只有命中下列硬淘汰项之一（`thin-book`/`adverse-entry-basis`/`recent-24h-severe-neg`/`unstable-30d`/`execution-blocked`）才进 Avoid/Traps，引用时只引实际命中的 `disqualifiers`。
- **Deribit 阻尼区与高息风险**：Deribit 标记价处于指数价 `±0.025%` 阻尼区时瞬时费率为 `0`，盘整期易长期提供低/零多头资金费；开仓前须核对 `DERIBIT USDC` 净值与借款年化（薄净值遇回调会立刻触发高息借款）。
- **Binance USDC 专属费率与 USDT 负债**：`BINANCE_FUTURE_*_USDC` 常享更低费率及更低 USDC 借款利率；当 `CROSSEX USDT` 已有借款负债时，优先选纯 USDC 组合以控制 USDT 负债扩张。
- **高正基差不是免费午餐**：常态 `midBasis` 为正说明该所对平时即存在溢价，开仓吃到的正基差会在平仓时吐出；往返成本区分中性基差不变与 7d 实测平仓基差，平仓优先走 Maker。
- **慢所做 Maker、快所做 Hedge**：当双腿 IOC 延迟差距显著或存在慢场所时，由慢所挂 Maker、快所吃单对冲，以缩短单腿裸露窗口。
- **`rateEstimate`（费率差估算）**：跨口径组合的榜单利差未计入各期价差/基差偏差，同等收益下优先选同口径组合。
