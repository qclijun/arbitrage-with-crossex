Type: grilling
Status: needs-triage

# 01：入场 basis 保护

**What to build：** maker+对冲两腿开仓时，两边交易所的价差（basis）超出用户可接受范围就不挂单或撤单，使入场 basis 不会在成交那一刻失控。

**Blocked by：** 无（可立即开始；需先追问再写规格）

**Status：** needs-triage

## 背景

- 「固定价」和「最优价」报价都只管 maker 腿的价格。对冲腿是市价 IOC，不带价格带，所以成交那一刻的 basis 是多少就是多少，两种模式都不保护 basis。
- 资金费套利按天赚资金费差，入场 basis 是一次性成本或收益，直接影响回本天数。
- 从「资金费两腿改用最优价」的讨论中拆出（见 `.scratch/funding-best-quote/`），刻意不放进那次改动。

## 待决问题（先 grilling）

- basis 用什么定义：两边中间价之差，maker 挂价对对冲侧盘口，还是按成交均价事后计算？
- 阈值用绝对价还是 bp？默认值来自预览当刻的 basis，还是由用户输入？
- 超出阈值时：撤掉 maker 等待、暂停 deal、还是停止？部分成交后再超出怎么处理？
- 是否也用于四腿的永续两腿？
- 对冲腿是否要改成带价格带的 IOC，与 basis 保护如何分工？
- 确认页和 deal 弹窗如何展示与修改阈值？

## 验收标准

- [ ] 上述问题在 grilling 中逐一定案，写成 `spec.md`，再拆分为可交给代理的工单。
