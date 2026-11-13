Type: task
Status: ready-for-agent

# 02：采样器接入 BINANCE、BYBIT、GATE

**What to build：** 中位数查询对 BINANCE、BYBIT、GATE 参与的交易所组合也能返回结果。

**Blocked by：** 01

**Status：** ready-for-agent

规格：`../spec.md`。

- [ ] 动手前查官方文档，确认三家的前 5 档快照频道和订阅上限。
- [ ] 沿用 01 的采样器结构，查询接口不变。
- [ ] 每家都有快照解析测试，并验证合约张数与币数量的换算和现有 REST 盘口一致。
