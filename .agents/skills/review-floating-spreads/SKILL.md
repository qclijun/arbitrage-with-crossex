---
name: review-floating-spreads
description: 只读列出当前所有两腿 pair 的利差：有 Boros 覆盖的按入场锁定的利差算（含到期与覆盖量），没有 Boros 的按现在、24h、7d、30d 的已结算资金费利差算。用于看哪些 pair 已经锁定、锁了多少、浮动的那几对利差有没有收窄或反转；再次查看/相比上次时先报变化摘要。
---

# 两腿 pair 的利差

先分开三个维度：

- **经济配对**：一条永续空腿与一条永续多腿；`funding-two-leg`、`boros-hedge` 和未归属余量都可以形成 pair。
- **切片归属**：仓位记在哪个策略名下。未归属不代表未对冲，也不需要据此提出认领或减仓建议。
- **Boros 覆盖**：`funding-two-leg` 是有意浮动；只有 `boros-hedge` 与未归属余量参与锁定覆盖。活着的 Boros 腿按入场利率锁定，其余部分按浮动窗口报告。

## 跑

从项目根目录运行。读退出码时在命令末尾加 `; echo EXIT=$?`，不要用管道吞掉它。

```bash
python3 .agents/skills/review-floating-spreads/spreads.py
python3 .agents/skills/review-floating-spreads/spreads.py --coin ETH --coin DOGE
python3 .agents/skills/review-floating-spreads/spreads.py --address 0x… --hours 24,168 --json
python3 .agents/skills/review-floating-spreads/spreads.py --json --out /tmp/spreads-last.json  # 落盘供下次对比
```

约 30–60 秒：每个 (场所, 币) 只取一次已结算历史；锁定段不取历史。退出码 0 为覆盖完整，2 为有缺口，1 为读不到切片账本。`warnings` 中的归属提示不算缺口。

Boros 覆盖从 `/api/asset-view/<address>` 读；地址默认取 `data/risk-monitor/config.json` 的 `root`。Position 页跟踪的钱包存在浏览器里，可能不同；不一致时用 `--address` 指定。

## 步骤

**1. 取数。** 跑上面的命令。完成判据：每个持仓 pair 至少出现在一段里，且每个窗口要么有数字、要么有明确缺口；部分覆盖时在锁定段与浮动段分别出现。JSON 的 `pairOwnership` 保留三种归属数量，重复出现在同一 pair 的分段行上，不能跨行累加。

**2. 处理标出的行：**

- **`live positions unreadable`**：数量未核实；脚本只能沿用切片数量，把它作为首要问题报告。
- **`asset-view unreadable` / 没有地址**：覆盖未知，可配对余量会被读成浮动；先解决地址再重跑，不能声称这些 pair 没有锁。
- **某场所 `history` 缺口**：点名场所与窗口；重跑仍失败就报 UNKNOWN。
- **`spread page unreadable`**：只有 `now` 缺失（整列留空、不回退直读），已结算窗口仍有效。
- **`stale`**：窗口均值仍成立，但描述更早的市场；报出场所和年龄。
- **`ambiguous unattributed residuals`**：余量存在多个经济配对，脚本拒绝贪心猜测；这些数量是 UNKNOWN，不能拿合计利差代表它们。
- **`账本提示`**：只说明未归属数量。数值已纳入并按覆盖分段；不要把它写成交易所对账失败、未对冲或认领必要性。
- **`没有永续对上`**：活着的 Boros 腿没有对应永续，是独立利率敞口，单独报告。
- **`合计覆盖`**：该窗口只有部分行有价格或利差；加权利差和 USD/天只覆盖列出的行数与名义，不能当作全书结果。

完成判据：没有任何一行既无数字也无说明；每处缺口都点名场所、窗口、市场或余量。

**3. 报结论。** 表格照搬，并给出能指到具体行的判断：

- **锁定段**：报锁定利差、每个到期日、覆盖量与 pair 总量。不同到期日是独立 tranche，不能合并成一个持续到最晚日期的平均利率。这里折名义；Position 页头部的更高数字是同一 carry 折保证金。
- **浮动段**：并列 `now`、24h、7d、30d。`now` 偏离窗口只说明当期偏离，不能单独证明趋势；结合多个窗口和结算节奏判断。任一窗口为负的 pair 单独点出。
- **量与汇总行**：分别报两段名义；浮动表末行是汇总行，直接取 JSON `totals.floating`——名义 USD 与各列 `dailyUsd`（含 `now USD/天`）为该列已定价行的加和，`now` 与各窗口利差为名义加权，不另行心算。逐行 `now USD/天` = 该行名义 × `now%` ÷100÷365。两段不能相加成一个利差；某列覆盖不完整时，其加和与加权只含该列已定价行，保留缺口说明。
- **再次查看（与上一次运行对比）**：先给 delta 摘要——`now` 变号或 |Δ|≥1pp 的行逐行点名（旧值→新值）、两时点合计（`now`/24h/7d/30d 与 USD/天）并列、锁定段说明有无变化；其余行只点名变化最大的一两行或说与上次同量级。跨过结算点（尤其 8h 结算的 00:00/08:00 UTC）时注明 `now` 已换周期，两时点不能当同一序列连读；上次有 `--out` 落盘就读那份 JSON 的 `legs` 做腿级对比，没有则用上次的合计与行值。完成判据：变号或 ≥1pp 的行无一遗漏且带旧→新值，随后仍附完整两段表。

完成判据：两段表格与判断齐备，数字带窗口名和 as-of，口径一句话交代清楚。

## 口径

- **锁定利差** = 每个 tranche 内 Boros 腿的 `entryApr`（SHORT 收、LONG 付）减去各自 `settleFeeApr`，腿间相加，折名义。
- **到期**：不同 maturity 分成不同锁定行；singles 只配相同 maturity 的相反腿，spread 可以部分覆盖后由 singles 覆盖余量。
- **已到期的 Boros 腿不覆盖永续**；对应数量回到浮动段。
- **Boros spread**：X-Y 的 SHORT spread 对冲「空 X / 多 Y」，LONG 反过来。
- **部分覆盖**：只锁定实际覆盖量，剩余数量照浮动算。
- **汇总行**：金额列（名义、`now USD/天` 与其余窗口的 USD/天）逐行加和，百分号列（`now`、已结算窗口、锁定利差）按名义加权；每列按该列自己的已定价行计算，覆盖不一致时各列的加和与加权不可互相反推（脚本以 `totals.*.dailyUsd` 给出各列的 USD/天加和）。
- **浮动窗口** = 两腿已结算资金费在窗口内加总、按窗口年化，与 `collect.spread_apr` 同函数；`now` 取本 pair 两条腿的 Funding 页当期费率，不取页面 headline 的最佳 pair。已结算序列按持仓合约的报价取数（如 Binance USDC 腿读 `BTCUSDC` 而非默认 `BTCUSDT`）；页面有行但报价与持仓不一致、或缺该腿时按持仓合约直接取数（如 Binance 腿读 `BTCUSDC` 当期费率、GATE 腿读其 USDT 单合约当期费率，其余场所报缺口），不拿另一报价代用；页面整体不可读时 `now` 整列留空、不回退直读；同一 pair 的同一条腿同时含多报价时该腿 `now` 与窗口同报 UNKNOWN 缺口，不猜；不同 pair 在同场所各持不同报价（如一腿 `ETHUSDT`、另一腿 `ETHUSDC`）时按各自持仓合约取数，不互相污染。页面只保留每场所一个合约的源头在服务端 `buildFundingSpreads`（`src/core/funding/spreads.ts`）；改页面行为改那里，本技能不复刻页面逻辑。
- 场所口径只写在 `.agents/skills/review-two-leg-carry/funding_sources.py`；改口径改那里，两个技能同时生效。已结算历史优先读取本地已核验且无缺口的 `data/funding-history.sqlite`，不可用时回退实时接口（若外网异常再降级读取更早的本地快照并标 `stale`）。

## 陷阱

- **锁定 pair 的浮动资金费不是这笔锁的收益**，不能拿负窗口直接判断亏损或平仓。
- **Position 页只把 `funding-two-leg` 切片单独形成浮动卡**；`boros-hedge` 的永续仍与 Boros 配对。本技能遵循同一规则，并把未归属余量按可证明的 Boros 关系配对。
- **8h 场所的 24h 窗口只有 3 次结算**，1h 场所有 24 次；只作量级比较。
- **`now*`**：Deribit 的标记价相对指数价处于默认 ±0.025% 阻尼区时，官方公式会把瞬时 `current_funding` 置为 0。这是有效当期值，不是数据缺失；`now` 按 0 计算。`funding_8h` 是当前窗口的时间加权预测/累计值，不能替代瞬时费率，已结算 `interest_1h` 窗口也不受影响。
- **看的是市场，不是建仓历史**：30d 与仓位开了几天无关。
- **这不是入口价差**：`entrySpreadBp` 是价格，本技能报告资金费。

## 归属、认领或减仓追问

不要从本技能的提示推导操作效果。先读 `GLOSSARY.md` 的「经济配对」「Boros 覆盖」「未归属持仓」和 `docs/agents/architecture.md` 的切片导航，再按问题核对实现：

- Position 配对：`web/src/panels/assets/sliceUnits.ts`。
- 固定/浮动收益拆分：`scripts/attribute_carry.ts`、`scripts/strategy_split.ts`。
- 认领约束与 UI 承诺：`src/engine/claim-preview.ts`、`web/src/panels/assets/StrategyOwnership.tsx`。
