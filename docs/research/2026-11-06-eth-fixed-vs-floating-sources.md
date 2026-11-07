# ETH 空 Hyperliquid、多 Gate：固定与浮动资金费率套利

核对日期：2026-11-06。仅官方一手资料；下文“推导”与“本地快照”分别标注。本地快照由主任务提供，非本笔记重新查询账户或实盘报价；未读取密钥、账户或下单。

## 结论

锁定的是**匹配规模、币种与期限下的资金费率流**，不是两永续的价格差、抵押资产美元价值或最终美元利润。浮动双永续省去 Boros 费用、保证金及其清算/合约风险，但承担未来资金差收窄、翻负的风险。三腿 Spread 比四腿传统 Boros 锁差少一单、单一价差清算维度；不代表不会清算。[官方策略总览](https://docs.pendle.finance/boros-docs/arbitrage-with-crossex/overview)、[交易风险](https://docs.pendle.finance/boros-docs/arbitrage-with-crossex/risks-and-security)

## 三种结构与现金流

设 HL、Gate 的浮动年化率分别为 `fH、fG`，同等匹配名义本金为 `N`。以下是忽略费用、基差、币种换算及名义本金变动的简化模型：

| 结构 | 头寸与简化净资金流 | 锁定程度 |
| --- | --- | --- |
| 双永续浮动 | 空 HL、多 Gate；收 `fH−fG` | 无锁定，未来每期可翻负 |
| 传统四腿 | 同上；Boros 空 HL Funding（收固定 KH、付 fH），多 Gate Funding（收 fG、付固定 KG） | 合计 `KH−KG`，两 Boros 腿须同期限、匹配规模 |
| Spread 三腿 | 同上；空 HL−Gate Spread（收固定 K、付 fH−fG） | 合计 K，一个 Boros 市场/订单 |

方向与正负率规则见 [Rate Settlement](https://docs.pendle.finance/boros-docs/about-boros/rate-settlement)、[Spread Markets](https://docs.pendle.finance/boros-docs/about-boros/spread-markets)。负价差不改变互换公式，不能因此擅自反转已锁定组合的永续方向。市场定义的 A−B 顺序必须核实。

## 多维比较

| 维度 | 双永续浮动 | Boros 固定（四腿/三腿） |
| --- | --- | --- |
| 收益来源 | 实现的资金差随时间变化；当前/历史均值只是观察值 | 收固定、付浮动，用互换抵掉永续浮动；费用及匹配误差仍影响净值 |
| 价格与 basis | 两腿 ETH 数量匹配抵消共同价格变动，跨所价格差仍变动 | 同样保留；Boros 对冲资金率，不对冲两永续交易价格差 |
| 清算 | CrossEx 统一保证金可抵消跨所 PnL，价差异动仍可清算 | 同左，并增加独立 Boros 保证金池；永续盈利不会自动变成链上补仓款 |
| 四腿 vs 三腿 | 不适用 | 四腿两套 Boros 风险线，单所利率剧变可伤一腿；三腿仅看价差的一套风险线 |
| 资金占用 | 同一永续规模下无 Boros 保证金 | 增加 Boros 保证金及备用金；本次三腿需求低于四腿，但需按市场参数核算 |
| 提前退出 | 关两永续，确认累计 funding、basis、双边价差和手续费 | 还须按当前 implied APR 关闭 Boros，产生 MTM、费用和流动性影响；不能直接兑现原到期预测 |
| 期限与续期 | 永续无到期日，可继续暴露浮动资金流 | 只固定至该 Boros 到期日；新一期利率未知，续期需重新成交 |
| 操作/平台 | 托管、CrossEx、交易所执行与规则风险 | 同左，增加 Boros 智能合约、预言机、订单簿、链上操作风险；三腿减少一单和拆腿步骤 |

表中 basis、独立保证金补仓与成本对比是现金流推导；官方分别说明 [CrossEx 统一保证金](https://www.gate.com/crossex)、[跨所价格偏离和拆腿风险](https://docs.pendle.finance/boros-docs/arbitrage-with-crossex/risks-and-security)、[Boros 保证金与清算](https://docs.pendle.finance/boros-docs/boros-systems/margin-and-liquidations)、[平仓与续期](https://docs.pendle.finance/boros-docs/arbitrage-with-crossex/monitoring-and-closing)。

### basis 与短期退出的量级（推导）

同样持有 `q ETH` 时，永续价格 PnL 为：

`q × [(Gate退出价−HL退出价) − (Gate开仓价−HL开仓价)]`

因此 `$10,000/leg` 的头寸遇到不利 **0.1%** 跨所价格差变化，约损失 **$10**；1% 约 $100。共同方向 delta 接近零仍保留这项风险。永续无到期交割，不存在必须在 Boros 到期时消失的跨所 basis。[Hyperliquid 合约规格](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/contract-specifications)、[官方价格偏离风险](https://docs.pendle.finance/boros-docs/arbitrage-with-crossex/risks-and-security)

Boros 空 spread 在 implied spread 上升时有 MTM 损失；到期前即使未来资金流最终可以抵消，也可能先触发保证金不足。期限越长，单位利率变化的价值影响通常越大：`Rate Sensitivity = 名义本金 × 剩余天数/365 × 1%`。平仓只能按实际可成交的市场价。[Spread 方向](https://docs.pendle.finance/boros-docs/about-boros/spread-markets)、[风险敏感度与维持保证金](https://docs.pendle.finance/boros-docs/boros-systems/margin-and-liquidations)

### 担保品、稳定币与“固定美元利润”

- **本次本地模型**：12/25 ETH 组 `collateral='ETH'`；仅表明模型按 ETH 类担保品计价。未核验实际链上 token 地址或包装资产，不能据此称为 WETH。
- **官方 Boros 规则**：每个 YU 对应一个单位担保品的资金流，保证金与结算进入该市场的担保品账户。因此若本次市场实际为 ETH 类担保品，抵押本金与以 ETH 实现的收益折算美元仍有 ETH 价格敞口；用额外空 ETH 或借 ETH 处理需另计成本和风险。两永续的互相对冲不会自动对冲额外抵押 ETH。[Boros Overview](https://docs.pendle.finance/boros-docs/Introduction)、[Rate Settlement](https://docs.pendle.finance/boros-docs/about-boros/rate-settlement)
- **Hyperliquid ETH 合约规格**：USDC 保证金、USDT 价格计量；官方明确 USDC/USDT 不做汇率换算，属于 quanto 结构。因此稳定币脱锚可影响跨场所经济对冲。此为底层合约事实；本次 CrossEx 实际清算、扣款币种与换算路径未核验。[Contract specifications](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/contract-specifications)
- **CrossEx**：官方允许多资产组成统一保证金池，HL 对应转入/转出有 USDC 限制；不能由“统一保证金”推出只需一种稳定币、无折扣或无借币成本。本次实际资产构成、折扣、负债和借款利率均 UNKNOWN。[Gate CrossEx FAQ](https://www.gate.com/crossex)

### 现金流匹配边界

Boros 采用被验证的底层资金率；Spread 按较慢一腿的周期结算，较快一腿取期间均值。永续各按原周期收付，故现金流不会逐笔同时抵消，需保证流动性。HL 实际 funding 为 `position_size × oracle_price × funding_rate`，价格使用 oracle 而非 mark；这说明相同初始美元名义规模不是所有未来美元现金流永远精确相消的证明。需核对两场所真实 ETH 数量、资金费率计价基准、Boros YU/担保品和收付币种。[Rate Settlement](https://docs.pendle.finance/boros-docs/about-boros/rate-settlement)、[Hyperliquid Funding](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/funding)

## 本次快照的解释边界

主任务提供的 2026-11-06 19:26 台北快照，每永续腿 $10,000、余 48.52 天：

| 路径 | 锁差 APR | close 净 APR（名义本金口径） | 模型资本 | Boros IM | 估计净利润 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Spread 242 | 3.17% | 1.8888% | $883.65 | $68.6459 | $25.11 |
| Funding 128+228 | 3.06% | 1.7788% | $935.53 | $69.0404+$51.4856 | 未在本笔记另行计算 |

Spread 总成本 $17.03。本次三腿资本少约 $51.88，不是所有市场通则。名义本金净 APR 与资本回报不同；`$25.11/$883.65×365/48.52≈21.38%` 为最低模型资本的简单年化，实际额外备用金会降低回报。官方解释 Opportunities 按最低需求资本建模、实仓按实际抵押余额显示；并明确到期估计需要纳入开仓、退出、冲击与结算成本。[Opening a Position](https://docs.pendle.finance/boros-docs/arbitrage-with-crossex/opening-a-position)、[Position PnL](https://docs.pendle.finance/boros-docs/arbitrage-with-crossex/position-pnl)

同一快照当前浮动差 11.4975%；7/30/90/180/365 天均值分别 4.7881%/2.7583%/4.6867%/4.5739%/4.7054%。`netAnnualized` 仅两腿资金率相减，未扣交易费；历史缓存虽标记 complete/eligible/fresh，仍不能预测未来。比较时应使用同一规模、持有天数、basis 与双边退出成本，扣除 Boros 成本后再比较固定方案；不可把“当前11.50%”当未来48.52天保证利率。[资金率可正可负且每小时支付](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/funding)

主任务同成本比较文件 `/tmp/eth-fixed-floating-20261106/comparison.md`：双腿共同永续执行成本 $13.0447，Spread 额外 Boros 成本 $3.9880，T=48.521 天。推导的未来平均浮动资金差临界约 **2.87% APR**（对比三腿）及 **2.76%**（对比四腿）；超过相应临界才在该费用假设下胜过固定。若未来恰等于过去30天均值，双腿约 $23.62、三腿约 $25.11；这是情景推演。双腿模型 IM $815，额外保证金及资本机会成本需另计。

## 交接

目标已完成：以官方资料核对 ETH 空 HL、多 Gate 的浮动双永续、传统四腿及 Spread 三腿，整理 cashflow、basis、清算、资本、退出、担保品和期限差异；证据均为正文链接。未修改代码、无账户访问或交易、未提交。本地数字由主任务快照提供，未重复刷新；实际 Boros token、CrossEx 换算与扣款币种仍需核验，本文保留 UNKNOWN。文档为研究证据，无运行测试需求；后续结论应保留“资金率锁定不等于美元本金/利润锁定”的条件。证据路径即本文件。
