# 06: 交易所时间口径的 Maker 成交→对冲成交分段

Status: ready-for-agent
Progress: open
Source: [规格](../spec.md)
Blocked by: none
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格用户故事 27–28 与"成效统一用 Maker 成交到对冲成交（两端均为交易所时间）"。探索发现缺口（notes §7）：订单快照丢弃 `createTime`/`updateTime`，`observation-writer.cjs:19` 把 `sourceTime` 写死为 null。沿用既有观测契约（不新增观测系统），补齐交易所侧时间。

## Acceptance criteria
- [ ] 每笔 deal 观测报告含 Maker 成交、发现成交、登记、发送、对冲成交各时刻；Maker 成交与对冲成交取交易所时间，可得出"Maker 成交→对冲成交"交易所时长。
- [ ] 无法校准的跨时钟分段（交易所时间 vs 本地时间）标 UNKNOWN；部分成交只有最后一次 `updateTime` 时如实标注口径，不伪造逐笔时刻。
- [ ] 不新增交易写或额外读请求为度量服务（只用已在读的订单数据）；尽量不改 `loop.ts`（token 预算，03/05 在用）。
- [ ] 测试断言报告字段与 UNKNOWN 规则。
