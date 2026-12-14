---
name: recommend-floating-spreads
description: 只读筛选终端 Funding Spreads 页面的双腿浮动利差（funding-two-leg）机会：用于新开仓选对、比较扣息收益与保证金效率、模拟换仓和回放本地筛选快照；查已持仓利差改用 review-floating-spreads，开仓复盘改用 review-open。
---
# 推荐浮动利差套利机会

账户、终端和数据库始终只读。只有显式指定 `--snapshot-out` 时才新建本地模型输入文件。

## 跑

从项目根目录直接完整运行（在命令末尾加 `; echo EXIT=$?` 读取真实退出码）：

```bash
python3 .agents/skills/recommend-floating-spreads/screen.py ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --coin BTC --notional 2000 ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --horizon 14 --json ; echo EXIT=$?
```

一次运行选一条命令。退出码 `0` 表示查询无 GAPS，`2` 表示有缺口但仍有可用数据，`1` 表示终端不可达或核心榜单读取失败。单项另查 `economics.missing` 和 `comparisons[].missing`。输出头部 `admission=OFF` 属终端默认关闭人工开仓的状态提示（非数据缺口），仅在下单前需先开启。

## 单次取数与离线复算

同一轮分析只取一次实时数据。需要复算、验证模型或比较持有期时，用下列首条筛选命令替代前面的实时命令。终端只返回摘要，需要具体指标时从同一份快照回放，JSON 保存到私有目录，按字段提取所需行。

```bash
d=$(mktemp -d)
python3 .agents/skills/recommend-floating-spreads/screen.py --snapshot-out "$d/inputs.json" --summary ; echo EXIT=$?
python3 .agents/skills/recommend-floating-spreads/screen.py --snapshot-in "$d/inputs.json" --horizon 14 --json >"$d/report.json" ; echo EXIT=$?
```

- 快照冻结候选、已汇总的历史和采样盘口中位数、持仓与借款输入、费率、Risk 和取数时间。保留原币种、单腿批量及风险设置，可改持有期和展示条数。回放重新计算分层、换仓及回本，不访问 API 或数据库。明确标注历史快照时间，不能把快照中的 admission、余额及中位价格当作当前值。
- 快照不保存原始账户、订单和身份标识，仍含敏感财务数据。仅本机使用，禁止提交或外发。文件以 0600 新建，不覆盖。校验失败直接报告，不能退回实时查询。回放时远端报错文本和风险标签已脱敏。
- `--summary` 至多列三组效率和三组换仓，仅供定位。正式推荐用完整结果核实每个缺口，勿将整份 JSON 贴入上下文。

## 步骤

**1. 取数。** 运行 `screen.py`；默认参考单批规模为 `$2,000`（按每腿名义金额传 `--notional`，按币种筛传 `--coin`）。默认按 30 天比较，短持传 `--horizon 7` 或 `--horizon 14`。优先用 `--json` 一次获取同一快照的所有窗口和换仓明细。若用户追问现有持仓精确分段（Boros 锁定 vs 浮动）或真实历史损益，再调用 `review-floating-spreads` 技能。本机请求若被沙箱拒绝，在允许本机访问的环境重跑同一命令。

完成判据：拿到 `as-of` 台北时间、账户保证金与借款快照、分层候选清单（`Recommended` / `Watch / Rotate` / `Avoid / Traps`）及 `GAPS` 状态，或明确记录退出码 `1` 失败原因。

**2. 核对缺口。** 逐条处理输出里的 `GAPS`：

- **`feeds` 异常/`stale` 或 `history` 为 `restored`/`cutoffBehind`**：点名交易所或窗口；说明榜单不可排或数据时效，将缺失项保留为 `UNKNOWN`。
- **`account/interest rates` 异常（`interestRatesAvailable=False`）**：点名借款利率与负债未核实，保持 `UNKNOWN`，仅在核实利率与净值后再评估扩仓高息或负债币种。
- **`funding-history.sqlite` / `book-samples.sqlite` 缺失或局部未覆盖（含 `book-unverified`）**：对应稳定性、深度、成本或回本天数保留 `UNKNOWN`，仅以已有字段做对比。
- **`risk_report` 失败或含 `UNKNOWN`（如 Gate 403 / 白名单阻断）**：标明组合 IM 缓冲未核实，可报告纯标的和条件收益，禁止账户推荐。
- **退出码 `1`**：直接报告终端不可达与报错并交由用户处理，等待终端恢复后再做推荐。

完成判据：每一条 `GAPS` 都在结论中点名并保留 `UNKNOWN`，全部数字均有实时输出或本地库依据。

**3. 比较同一批量的收益。** 先查 `accountComparison`。为假时可展示证据充分的标的经济性和回本情景，账户安全性标 UNKNOWN，不作可执行推荐。为真时对照原 `recommended` 回本顺序和 `economics.efficiencyRank`，核对下列情景。

- 按所选持有期的 `periods[天数].returnOnImPct` 降序。入榜须通过原推荐筛选、当前利差及稳定性有数据、净收益为正、可用保证金足够支付最低 IM 与入场费用、开仓后 IM 缓冲为正。排名为空时说明阻塞项。杠杆、采样盘口中位数、费率或借款缺失的组合不能据此扩仓。单个 symbols 或采样盘口缺口只影响相关组合。高息、同币、同所、已有仓位的风险标签仍需人工评估。
- 对每个首选列 7/14/30 天 `netUsd`、所选期资金费/往返/新增利息、扣息回本、两腿杠杆、理论最低 IM、期内 IM 净回报和开仓后缓冲。比较 `stressNetUsd`，点明收益转负的情景。仅有 `beforeInterestUsd` 时标“未扣息”，扣息后为 UNKNOWN。
- 按 `rotationSources[].comparisons` 的 `targetId` 找到目标。先报 `IMPROVING`（增收且缓冲改善），再报 `PASS`。分别列明保留合约、换出和换入腿、匹配数量、持有与换仓收益差、扣息后日增收和**换仓回本天数**。独立比较各来源，不累加重叠方案。
- 单列 `RISK_REDUCTION_ONLY`（已触线但终态缓冲改善），披露峰值风险与收益代价。`BLOCKED`、`UNKNOWN`、`HOLD` 分别表示触线、证据不足、经济性不足，均排除于常规推荐。没有合格项时明确建议不换。只读模拟的 `executionVerified=false`，需核对实际预览、临时单腿敞口和终端是否支持保留共同腿。

完成判据为列明净收益和回本排名分歧、换仓相对持有的增量，以及决定能否新增的账户限制。证据不足时逐项标 UNKNOWN。

**4. 出推荐。** 按以下五段输出中文结论（每个数字带窗口名与 `as-of` 台北时间，严格区分单笔标的质量与账户组合约束）：

1. **账户约束与红线**：`marginBalance`、`availableMargin`、`IM` 覆盖率及距 IM 预警线的缓冲；`USDT` 借款负债与各场所/币种借款利率（点名高息且净值薄的桶）；现有单币/单所集中度及 `RotationSources`（当期转负或低 Carry 在持仓位）。
2. **首选推荐（表 + 逐项拆解）**：优先来自 `Recommended`，列出方向、30d/7d 排名、90d/30d/7d/24h/now APR、30d 胜率与最差单日、往返成本（Maker 平仓 vs 双 Taker）与保守回本天数、24h 中位入场价差、采样前 5 档深度与最高杠杆，并交代需防范的高息借款或集中度风险。
3. **次选 / 仅适合观望或换仓**：总结 `Watch / Rotate`，说明阻塞或待观察项（如已重仓同币种、`already-held`、基差显著劣于 24h 中位时建议在终端预览表单收紧入场价差下限再挂单、`book-unverified`、24h 小幅转负或瞬时 `current-reversed`）。
4. **明确排雷（看似排前但不开）**：总结 `Avoid / Traps` 中榜单靠前但触发硬淘汰项的组合，逐项引用 `disqualifiers` 原因字段与对应具体数字。
5. **执行与换仓建议**：明确 Maker / Hedge 腿分工与盘口单批规模（慢所做 Maker、快所做 Hedge），结合 `RotationSources` 与 IM 缓冲评估先换仓释放 IM 还是轻仓新开。

完成判据：五段齐备，标明 `as-of` 时间与参考批量 `$notional`，且输出中仅包含脱敏后的指标与结论。

## 情景计算边界

- `screen_economics.py` 用 min(30d, 7d) APR、单腿名义 N、365 天单利和 Maker 平仓成本。不再拉取实时盘口；入场取采样盘口 24h 中位入场价差，未来平仓取 7d 中位。最低 IM = N/空腿最高杠杆 + N/多腿最高杠杆。缓冲扣 1.15 × 新 IM 和入场手续费。收益率为所选期净收益除以最低 IM，实际保证金、维持保证金与强平距离另核。
- `borrow` 按各腿场所和币种汇总开仓手续费与浮盈亏，USDT 优先同名桶，缺失才用 CrossEx USDT。估算净值负缺口变化，减债最多到现有负债。基准价格不变，涨跌 10% 仅冲击这笔新增头寸，假定差额全期按当前利率计息。IM 不直接视为借款。忽略账户其他仓位联动、资金费再融资、转账与实际扣款时点。
- 压力情景各自独立，包括利差减半、等幅反转三天、平仓恶化 5bp、借款利率翻倍、涨跌引起的利息变化及双 Taker 退出。`venueStress` 以最近的 UTC 00、08 或 16 时为共同截止，按两腿前 7 个完整日的日均结算率和当前名义测算单所资金费归零的毛收入变化，报告覆盖组数，仅限已匹配的 funding-two-leg 切片。
- **有共同腿只算保留方案**。按同合约同方向识别。保留空腿时卖旧多、买新多，保留多腿时买回旧空、卖新空。单批与切片双腿可减量取小，先受各变动腿最大单笔限制，再按共同步长向下取整，校验最小数量和名义金额。只算这两笔 Taker 按参考价计的费用、各变动腿 24h 中位买卖价差半幅和增量借款，缺数标 UNKNOWN，禁止退回整组换仓。无共同腿时才按旧仓双 Taker 平仓、新仓 Maker 加对冲腿开仓计费，转换价差按旧仓 7d 中位双 Taker 平仓价差与新仓 24h 中位入场价差计。分别核对四笔订单的数量规则，新旧标的各自按整手后的名义计算，披露未转入余量。两条路径均对照继续持有，未来退出沿用参考批量的 7d Maker 平仓中位，未计额外走簿、排队与执行损失。
- `screen_rotation.py` 的 `incrementalCostUsd` 包含当下换腿成本和未来退出成本差。除以扣息后 `dailyDeltaUsd` 得 `paybackDays`。日增收非正时记 `NO_CARRY_GAIN`，不报回本天数。日增收为正且成本非正记立即回本。区分这一回本期和新开仓回本期。
- 按 `screen_margin.py` 列换前、峰值、换后的 IM、覆盖率、预警缓冲及释放和新增 IM。旧腿按实际持仓 IM 比例释放，新腿参考同向持仓实际占用率和有效杠杆，缺证据只报理论值。峰值按新增 IM 先占用、旧 IM 尚未释放估算。单独核对 `availableAfterReserveUsd`（可用额减新增 IM 和预留成本），为负阻断，缺值报 UNKNOWN。无论是否入选都保留已知的释放额、新增额及覆盖率。保留腿不释放也不重复占用。JSON 金额和数量用十进制字符串，比较前转为十进制数值。

## 口径与陷阱

- **单一真值在脚本代码**：分层阈值、评分权重与淘汰规则以 `screen.py` / `screen_sources.py` / `screen_market.py` / `screen_scoring.py` / `screen_economics.py` 为准。
- **`current-reversed` 不是硬淘汰**：瞬时 `now<=0` 只是时点警告（记入 `warnings`，降入 Watch/Rotate 且不进 Recommended；窗口强弱只影响 Watch 内排序，不影响分桶，也不得因此从分层清单中消失），不得以此一票否决结构干净的组合（如纯 USDC 低费腿）。只有命中下列硬淘汰项之一（`thin-book`/`adverse-entry-basis`/`recent-24h-severe-neg`/`unstable-30d`/`execution-blocked`）才进 Avoid/Traps，引用时只引实际命中的 `disqualifiers`。
- **Deribit 阻尼区与高息风险**：Deribit 标记价处于指数价 `±0.025%` 阻尼区时瞬时费率为 `0`，盘整期易长期提供低/零多头资金费；开仓前须核对 `DERIBIT USDC` 净值与借款年化（薄净值遇回调会立刻触发高息借款）。
- **Binance USDC 专属费率与 USDT 负债**：`BINANCE_FUTURE_*_USDC` 常享更低费率及更低 USDC 借款利率；当 `CROSSEX USDT` 已有借款负债时，优先选纯 USDC 组合以控制 USDT 负债扩张。
- **高正基差不是免费午餐**：常态 `midBasis` 为正说明该所对平时即存在溢价，开仓吃到的正基差会在平仓时吐出；往返成本区分中性基差不变与 7d 实测平仓基差，平仓优先走 Maker。
- **慢所做 Maker、快所做 Hedge**：当双腿 IOC 延迟差距显著或存在慢场所时，由慢所挂 Maker、快所吃单对冲，以缩短单腿裸露窗口。
- **`rateEstimate`（费率差估算）**：跨口径组合的榜单利差未计入各期价差/基差偏差，同等收益下优先选同口径组合。
