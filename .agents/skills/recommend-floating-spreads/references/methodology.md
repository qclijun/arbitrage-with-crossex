# 情景计算边界与口径陷阱

## 情景计算边界

- `screen_economics.py` 用 min(30d, 7d) APR、单腿名义 N、365 天单利和 Maker 平仓成本。不再拉取实时盘口；入场取采样盘口 24h 中位入场价差，未来平仓取 7d 中位。最低 IM = N/空腿最高杠杆 + N/多腿最高杠杆。缓冲扣 1.15 × 新 IM 和入场手续费。收益率为所选期净收益除以最低 IM，实际保证金、维持保证金与强平距离另核。
- `borrow` 按各腿场所和币种汇总开仓手续费与浮盈亏，USDT 优先同名桶，缺失才用 CrossEx USDT。估算净值负缺口变化，减债最多到现有负债。基准价格不变，涨跌 10% 仅冲击这笔新增头寸，假定差额全期按当前利率计息。IM 不直接视为借款。忽略账户其他仓位联动、资金费再融资、转账与实际扣款时点。
- 压力情景各自独立，包括利差减半、等幅反转三天、平仓恶化 5bp、借款利率翻倍、涨跌引起的利息变化及双 Taker 退出。`venueStress` 以最近的 UTC 00、08 或 16 时为共同截止，按两腿前 7 个完整日的日均结算率和当前名义测算单所资金费归零的毛收入变化，报告覆盖组数，仅限已匹配的 funding-two-leg 切片。
- **有共同腿默认保留；高浮盈伴随跨钱包欠款时并行对比全平**：按同合约同方向识别共同腿。保留共同腿时只交易变动腿（取双腿最大单笔与共同步长约束），只算这两笔 Taker 按参考价计的费用、各变动腿 24h 中位买卖价差半幅和增量借款，缺数标 UNKNOWN，不退回整组换仓。仅当存在可跨钱包偿还的计息借款且共同腿（多或空）在可划转钱包有正浮盈时，额外并行评估 `replace both` 全平变现还债路径。全平路径按旧仓双 Taker 平仓、新仓 Maker 加对冲腿开仓计费，转换价差按旧仓 7d 中位双 Taker 平仓价差与新仓 24h 中位入场价差计。两条路径均对照继续持有及单独 `Realize uPnL` 基准，未来退出沿用参考批量的 7d Maker 平仓中位，未计额外走簿、排队与执行损失。
- `screen_debt.py` 对称核算任意方向（多腿或空腿）盈利平仓腿释放的可转出净现金（严格限定 `CROSSEX/USDT`、`GATE/USDC`、`HYPERLIQUID/USDC`、`LIGHTER/USDC`、`DERIBIT/USDC` 五条真实通道；`BINANCE/USDC` 不跨所划转；`HYPERLIQUID` 1 万 USDC 内免息；`1.12x` IM 以下跨币调拨改按 `0.2%` Convert 计费；过滤期内省息未覆盖调拨费的方案），按高利率优先顺序减债并释放对应借款 IM/MM，同时给出不换仓仅单腿 `Realize uPnL` 的净收益基准。`screen_rotation.py` 的 `incrementalCostUsd` 包含当下换腿成本、跨钱包调拨费和未来退出成本差，除以扣息及省息后 `dailyDeltaUsd` 得 `paybackDays`（日增收非正记 `NO_CARRY_GAIN`，日增收为正且成本非正记立即回本）。
- `screen_margin.py` 以 `1.12x` IM 作为 Spot loop 与可执行护栏（`spotFloorBefore/Peak/After`）及 `availableAfterReserveUsd >= 0` 校验，以 `MM >= 2.0x` 作为清算健康护栏（`mmBefore/Peak/After` 与 `mmHealth`），并在减债后扣减释放的借款 IM/MM；旧腿按实际持仓 IM/MM 比例释放，新腿参考同向持仓实际占用率，缺证据只报理论值。峰值按新增先占用、旧仓尚未释放估算，保留腿不释放也不重复占用。JSON 金额和数量用十进制字符串，比较前转为十进制数值。

## 口径与陷阱

- **单一真值在脚本代码**：分层阈值、评分权重、换仓减债与淘汰规则以 `screen.py` / `screen_sources.py` / `screen_market.py` / `screen_scoring.py` / `screen_economics.py` / `screen_debt.py` / `screen_margin.py` / `screen_rotation.py` 为准。
- **`current-reversed` 不是硬淘汰**：瞬时 `now<=0` 只是时点警告（记入 `warnings`，降入 Watch/Rotate 且不进 Recommended；窗口强弱只影响 Watch 内排序，不影响分桶，也不得因此从分层清单中消失），不得以此一票否决结构干净的组合（如纯 USDC 低费腿）。只有命中下列硬淘汰项之一（`thin-book`/`adverse-entry-basis`/`recent-24h-severe-neg`/`unstable-30d`/`execution-blocked`）才进 Avoid/Traps，引用时只引实际命中的 `disqualifiers`。
- **Deribit 阻尼区与高息风险**：Deribit 标记价处于指数价 `±0.025%` 阻尼区时瞬时费率为 `0`，盘整期易长期提供低/零多头资金费；开仓前须核对 `DERIBIT USDC` 净值与借款年化（薄净值遇回调会立刻触发高息借款）。
- **Binance USDC 专属费率与 USDT 负债**：`BINANCE_FUTURE_*_USDC` 常享更低费率及更低 USDC 借款利率；当 `CROSSEX USDT` 已有借款负债时，优先选纯 USDC 组合以控制 USDT 负债扩张。
- **高正基差不是免费午餐**：常态 `midBasis` 为正说明该所对平时即存在溢价，开仓吃到的正基差会在平仓时吐出；往返成本区分中性基差不变与 7d 实测平仓基差，平仓优先走 Maker。
- **慢所做 Maker、快所做 Hedge**：当双腿 IOC 延迟差距显著或存在慢场所时，由慢所挂 Maker、快所吃单对冲，以缩短单腿裸露窗口。
- **`rateEstimate`（费率差估算）**：跨口径组合的榜单利差未计入各期价差/基差偏差，同等收益下优先选同口径组合。
