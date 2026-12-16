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

- 快照冻结候选、已汇总的历史和采样盘口中位数、持仓与借款输入、费率、Gate 公开风险档位、Risk 和取数时间。保留原币种、单腿批量及风险设置，可改持有期和展示条数。回放重新计算分层、换仓及回本，不访问 API 或数据库。明确标注历史快照时间，不能把快照中的 admission、余额及中位价格当作当前值。
- 快照不保存原始账户、订单和身份标识，仍含敏感财务数据。仅本机使用，禁止提交或外发。文件以 0600 新建，不覆盖。校验失败直接报告，不能退回实时查询。回放时远端报错文本和风险标签已脱敏。
- `--summary` 至多列三组效率和三组换仓，仅供定位。正式推荐用完整结果核实每个缺口，勿将整份 JSON 贴入上下文。

## 步骤

**1. 取数。** 运行 `screen.py`；默认参考单批规模为 `$2,000`（按每腿名义金额传 `--notional`，按币种筛传 `--coin`）。默认按 30 天比较，短持传 `--horizon 7` 或 `--horizon 14`。优先用 `--json` 一次获取同一快照的所有窗口和换仓明细。若用户追问现有持仓精确分段（Boros 锁定 vs 浮动）或真实历史损益，再调用 `review-floating-spreads` 技能。本机请求若被沙箱拒绝，在允许本机访问的环境重跑同一命令。

完成判据：拿到 `as-of` 台北时间、账户保证金与借款快照、分层候选清单（`Recommended` / `Watch / Rotate` / `Avoid / Traps`）及 `GAPS` 状态，或明确记录退出码 `1` 失败原因。

**2. 核对缺口。** 逐条处理输出里的 `GAPS`：

- **`feeds` 异常/`stale` 或 `history` 为 `restored`/`cutoffBehind`**：点名交易所或窗口；说明榜单不可排或数据时效，将缺失项保留为 `UNKNOWN`。
- **`account/interest rates` 异常（`interestRatesAvailable=False`）**：点名借款利率与负债未核实，保持 `UNKNOWN`，仅在核实利率与净值后再评估扩仓高息或负债币种。
- **`funding-history.sqlite` / `book-samples.sqlite` 缺失或局部未覆盖（含 `book-unverified`）**：对应稳定性、深度、成本或回本天数保留 `UNKNOWN`，仅以已有字段做对比。
- **`risk-limits:<合约>`**：公开档位缺失或越界，仅相关路径的保证金为 UNKNOWN。v3 旧快照无档位，保留收益、回本，不联网补数或给账户排名。
- **`risk_report` 失败或含 `UNKNOWN`（如 Gate 403 / 白名单阻断）**：标明组合 IM 缓冲未核实，可报告纯标的和条件收益，禁止账户推荐。
- **退出码 `1`**：直接报告终端不可达与报错并交由用户处理，等待终端恢复后再做推荐。

完成判据：每一条 `GAPS` 都在结论中点名并保留 `UNKNOWN`，全部数字均有实时输出或本地库依据。

**3. 比较同一批量的收益。** 先查 `accountComparison`。为假时可展示证据充分的标的经济性和回本情景，账户安全性标 UNKNOWN，不作可执行推荐。为真时对照原 `recommended` 回本顺序和 `economics.efficiencyRank`，核对下列情景。

- 按所选持有期的 `periods[天数].returnOnImPct` 降序。入榜须通过原推荐筛选、当前利差及稳定性有数据、净收益为正、可用保证金足以覆盖新增合约及借款 IM 与入场费、开仓后 IM 缓冲为正且 MM 健康度 ≥2.0x。排名为空时说明阻塞项。杠杆、采样盘口中位数、费率或借款缺失的组合不能据此扩仓。单个 symbols 或采样盘口缺口只影响相关组合。高息、同币、同所、已有仓位的风险标签仍需人工评估。
- 对每个首选列 7/14/30 天 `netUsd`、所选期资金费/往返/新增利息、扣息回本、两腿档位最高杠杆、增量合约 IM/MM、期内 IM 净回报、开仓后缓冲及 MM 健康度。比较 `stressNetUsd`，点明收益转负的情景。仅有 `beforeInterestUsd` 时标“未扣息”，扣息后为 UNKNOWN。
- 按 `rotationSources[].comparisons` 的 `targetId` 找到目标。合格方案（`IMPROVING` 与 `PASS`）均须通过 `1.12x` IM 护栏、`availableAfterReserveUsd >= 0` 与 `2.0x` MM 健康护栏，统一按所选持有期 `deltaVsRealizeUsd`（相对“持有旧仓并单独 `Realize uPnL`”的净增量）降序，仅在收益打平时优先 `IMPROVING`。若 `deltaUsd > 0` 但 `deltaVsRealizeUsd <= 0`，则标 `preferRealizeOnly=true` 并降入 `HOLD`。分别列明保留合约（或并行对比的 `replace both`）、换出和换入腿、匹配数量、`deltaUsd` 与 `deltaVsRealizeUsd`、已还借款与省息/调拨费（`debtRepay`）、扣息后日增收和**换仓回本天数**。独立比较各来源，不累加重叠方案。
- 单列 `RISK_REDUCTION_ONLY`（已触及 `1.12x` IM 或 `2.0x` MM 红线但终态改善且未恶化另一护栏），披露峰值风险与收益代价。`BLOCKED`、`UNKNOWN`、`HOLD` 分别表示触线、证据不足、经济性不足（含仅做 `Realize uPnL` 更优），均排除于常规推荐。没有合格项时明确建议不换或仅做 `Realize uPnL`。只读模拟的 `executionVerified=false`，需核对实际预览、临时单腿敞口和终端是否支持保留共同腿。

对比两轮换仓时，按来源、目标和保留腿匹配，区分新入榜与同一路径的变化。并列原首选，列出增量成本、日增收及回本天数。

完成判据为列明净收益和回本排名分歧、换仓相对持有的增量，以及决定能否新增的账户限制。证据不足时逐项标 UNKNOWN。

**4. 出推荐。** 按以下五段输出中文结论（每个数字带窗口名与 `as-of` 台北时间，严格区分单笔标的质量与账户组合约束）：

1. **账户约束与红线**：`marginBalance`、`availableMargin`、`IM` 覆盖率及距 IM 预警线缓冲、`MM` 健康度与最近强平距离（`liquidationDistancePct`）；`USDT` 借款负债与各场所/币种借款利率（点名高息且净值薄的桶）；现有单币/单所集中度及 `RotationSources`（含当期转负、低 Carry、近 24h 重度转负及高浮盈弱 Carry 仓位与触发原因）。
2. **首选推荐（表 + 逐项拆解）**：优先来自 `Recommended`，列出方向、30d/7d 排名、90d/30d/7d/24h/now APR、30d 胜率与最差单日、往返成本（Maker 平仓 vs 双 Taker）与保守回本天数、24h 中位入场价差、采样前 5 档深度与最高杠杆，并交代需防范的高息借款或集中度风险。
3. **次选 / 仅适合观望或换仓**：总结 `Watch / Rotate`，说明阻塞或待观察项（如已重仓同币种、`already-held`、基差显著劣于 24h 中位时建议在终端预览表单收紧入场价差下限再挂单、`book-unverified`、24h 小幅转负或瞬时 `current-reversed`）。
4. **明确排雷（看似排前但不开）**：总结 `Avoid / Traps` 中榜单靠前但触发硬淘汰项的组合，逐项引用 `disqualifiers` 原因字段与对应具体数字。
5. **执行与换仓建议**：明确 Maker / Hedge 腿分工与盘口单批规模（慢所做 Maker、快所做 Hedge），结合 `RotationSources`、`deltaVsRealizeUsd`（区分换仓与单独 `Realize uPnL` 省息）、`MM` 健康度与 `1.12x` IM 护栏评估直接换仓、仅做 `Realize uPnL` 还债还是轻仓新开。

完成判据：五段齐备，标明 `as-of` 时间与参考批量 `$notional`，且输出中仅包含脱敏后的指标与结论。

## 口径与计算边界

- **单一真值在脚本代码**（`screen*.py`）。解释保证金档位、回本时间、情景边界、减债调拨、并行换仓与 `current-reversed` / Deribit 阻尼区 / 高正基差 / 慢所 Maker / `rateEstimate` 等口径时，先读 [情景计算边界与口径陷阱](references/methodology.md)。
- **`current-reversed` 仅是时点警告**：瞬时 `now<=0` 降入 Watch/Rotate，不作硬淘汰；Avoid/Traps 只引实际命中的 `disqualifiers`。
