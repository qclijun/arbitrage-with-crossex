# 06: 交易所时间口径的 Maker 成交→对冲成交分段

Status: ready-for-agent
Progress: resolved
Source: [规格](../spec.md)
Blocked by: none
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格用户故事 27–28 与"成效统一用 Maker 成交到对冲成交（两端均为交易所时间）"。探索发现缺口（notes §7）：订单快照丢弃 `createTime`/`updateTime`，`observation-writer.cjs:19` 把 `sourceTime` 写死为 null。沿用既有观测契约（不新增观测系统），补齐交易所侧时间。

## Acceptance criteria
- [x] 每笔 deal 观测报告含 Maker 成交、发现成交、登记、发送、对冲成交各时刻；Maker 成交与对冲成交取交易所时间，可得出"Maker 成交→对冲成交"交易所时长。
- [x] 无法校准的跨时钟分段（交易所时间 vs 本地时间）标 UNKNOWN；部分成交只有最后一次 `updateTime` 时如实标注口径，不伪造逐笔时刻。
- [x] 不新增交易写或额外读请求为度量服务（只用已在读的订单数据）；尽量不改 `loop.ts`（token 预算，03/05 在用）。
- [x] 测试断言报告字段与 UNKNOWN 规则。

## Answer
- `OrderSnapshot.updateTime` (Gate `updateTime`, already in every order read) rides on the existing `receipt` record as `sourceTime` (ms, status `last-order-update`); no new requests, `loop.ts` untouched.
- `scripts/latency_segments.py` (wired into `latency_report.py` as `exchangeTime`) gives per hedge fill: Maker fill (venue), detect/registered/send (local UTC), hedge fill (venue), and `makerFillToHedgeFillMs` on the venue clock; cross-clock segments fixed UNKNOWN; missing/negative times or evidence gaps → UNKNOWN.
- Partial maker fills are timed by the read that confirmed them (last order update), FIFO earliest; no per-trade times are invented. Docs: ENGINE-OBSERVATION.md, LATENCY-REPORT.md.

## Comments
- Review fix (ticket/hel-review-fixes): receipt 增加 `sourceState`（读单的 venue 状态）。Maker 读单只有未终结或 FILLED 状态才计时；CANCELLED、含义不明（FINISHED/CLOSED）或缺状态均为 UNKNOWN（撤单时刻不当成交时刻）。一次读单含多笔成交时取最晚一笔，文档注明该段可能偏短。
