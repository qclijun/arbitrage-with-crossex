# Boros Spread：收益、保证金与风险

核对日期：2026-11-07。本文解释用户截图，截图数字不作为当前报价。未访问账户、钱包或密钥，未交易。所有示例忽略费用、清算和实际不足整日的期限，计算结果为推导。

## 现金流

HL-Gate 的浮动标的是 `D = HL funding − Gate funding`。Long 支付成交固定价差 K，收取实际 D；Short 收 K，付 D。1 BTC YU 对应两场所各 1 BTC 名义规模的资金差，不意味着买入或能赎回 1 BTC。HL-Gate 按较慢一腿的周期结算，HL 每小时、Gate 每8小时的例子中取 HL 期间平均值。

来源：[Spread Markets](https://docs.pendle.finance/boros-docs/about-boros/spread-markets)、[Market Types](https://docs.pendle.finance/boros-docs/about-boros/market-types)。

保持规模 N 至到期，T 按年计，实际期间平均差为 Dbar：

`Long 的结算净收益 = N × (Dbar − K) × T`。

Short 取反。此式只描述结算，不包括提前退出损益；没有再把“按最初价差估计的收益”额外叠加一遍。期间 implied 的变化另影响当前估值，最终到期的合计现金流取决于实现路径的时间加权平均。

## 截图计算及 ROI 边界

用户截图 BTC：Underlying 16.64%，Implied 2.98%，剩19天，ROI 264.54%。Underlying 是浮动观测而非未来平均值；实际开仓 K 由成交价确定，不保证等于列表数值。

按以上数字假定持续：`1 BTC × (16.64%−2.98%) ×19/365 = 0.007110685 BTC`，即名义规模的约0.7111%。ETH 对应 `1 ETH ×(11.06%−3.70%)×19/365 = 0.003831233 ETH`。

官方当前 [Spread 页面](https://boros.pendle.finance/spread) 的搜索可读文本说明：ROI 假设价差维持到期，按仓位所需保证金计算，未扣费用。不能直接称年化收益。截图旧版 Long/Short Rate ROI 的具体保证金参数与 tooltip 未提供，无法精确复算旧数字。若截图264.54%采用同样口径，反推分母约 `0.007110685/2.6454 = 0.002687943 BTC`；这是解释分母的条件推导，**不是确认的保证金要求或安全资金预算**。

相同仓位多放保证金不增加资金差收入，只降低资金回报率并增加风险缓冲。所需初始保证金按规模、绝对利率及其下限、期限及其下限和风险系数计算，并非名义规模固定百分比。来源：[开发者 Margin](https://docs.pendle.finance/boros-dev/Mechanics/Margin)。

### 未来平均价差情景

1 BTC 名义规模、K=2.98%、19天，未清算持有到期、费用前：

| 未来平均价差 | Long 净结算 BTC |
| --- | ---: |
| 16.64% | +0.007111 |
| 6.00% | +0.001572 |
| 2.98% | 0 |
| 0 | −0.001551 |
| −3.00% | −0.003113 |

表中是理论现金流，低保证金仓位可能先清算，不能把最后一行当作可持有到期的保证结果。原文过去一个月8.64%−5.76%=2.88%，与截图即时16.64%不是同一个时间口径；若未来平均2.88%，K=2.98%的 long 在费用前已经略亏。

## 风险

- **实际价差收窄或反转**：HL 可能下降、Gate 可能上升；历史结构不能保证余下期限的平均值。
- **盯市与路径**：Long 在 implied 下跌时浮亏，Short 相反；不利实际结算也会扣款。净值低于维持保证金可清算，最终方向猜对也可能中途退出。`每1个百分点敏感度 = N×剩余年数×1%`；1 BTC、19天约0.00052055 BTC。来源：[Sizing](https://docs.pendle.finance/boros-docs/about-boros/implied-apr-and-position-sizing)、[Margin & Liquidations](https://docs.pendle.finance/boros-docs/boros-systems/margin-and-liquidations)。
- **流动性与费用**：OI、24h成交量不能证明退出深度。吃单、持续结算、首次入市与清算可能收费；maker免成交费并不免结算费，具体费率按市场核对。来源：[Fees](https://docs.pendle.finance/boros-docs/boros-systems/fees)。
- **担保品与系统**：以BTC/ETH计价的抵押和利润折算美元仍受币价影响；链、合约、预言机与极端情况下ADL等风险仍在。Cross同抵押品区可相互影响，isolated限于单一市场。来源：[Market Types](https://docs.pendle.finance/boros-docs/about-boros/market-types)、[Protective Mechanisms](https://docs.pendle.finance/boros-docs/boros-systems/protective-mechanism)。

## 四腿、三腿和 PT/YT 类比

同数量、标的、期限、计价和结算经济口径匹配时，空HL永续、多Gate永续得到浮动D；加short Spread得到 K−D，合计资金费现金流为K。传统四腿是这两个永续加short HL YU和long Gate YU；Spread合并两个Boros仓位，使组合变成三腿。

来源：[Fixed Return Funding Arbitrage](https://docs.pendle.finance/boros-academy/advanced-strategies/fixed-return-funding-arbitrage)。

单独short Spread不等于固定收益，它仍付浮动D，可能亏损。完整组合也保留跨所价格基差、成本、独立保证金和清算、时点和计价匹配等风险；固定的是匹配部分的资金费率，不是无条件的美元本金与净利润保证。

Long Spread像YT的类比只描述浮动收益敞口；Boros不是拆出可赎回本金的PT，四腿也没有PT式本金赎回权。对手方可用永续浮动收益对冲自己的short Spread，因而接受支付给long的未来浮动差，并不能推出报价“错误”。来源：[YU](https://docs.pendle.finance/boros-academy/the-basics/chapter-1-yield-units-yu)、[PT](https://docs.pendle.finance/pendle-v2/ProtocolMechanics/YieldTokenization/PT)。

## 交接

目标是解释截图的高ROI与实际风险，已完成官方机制、ROI口径、费用、清算及四腿/三腿关系核查，并对19天示例和情景表复算。只新增本研究笔记，无代码或账户操作、无提交；工作区原有修改未变。本阶段无运行测试需求，算术由独立公式计算核对。截图未提供当时tooltip、成交档位、保证金参数与准确剩余秒数，因此264.54%的精确复算和实时交易可行性仍未知。未来引用应保留这一限制，并把截图观测与未来均值分开。证据为正文官方链接；独立风险核查留在/tmp/boros-spread-risk-research.md，主交付以本文件为准。
