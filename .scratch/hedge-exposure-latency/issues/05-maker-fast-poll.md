# 05: D 挂单期间缩短观察间隔

Status: ready-for-agent
Progress: open
Source: [规格](../spec.md)
Blocked by: 01, 03
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格"D：挂单期间缩短观察间隔"。任一 deal 有 OPEN Maker 单时，空闲 pass 后下一轮改用既有快速间隔（`loop.ts:889` 附近 150ms）；条件消失后下一轮恢复。由 01 的 `makerFastPoll` 控制（默认开）。Blocked by 03 只因两者都改 `loop.ts`（token 预算），逻辑放新文件。

## Acceptance criteria
- [ ] 只在有 Maker 挂单期间缩短，结束后下一轮恢复；关闭开关恢复原间隔；C 开与关都生效。
- [ ] 公开行情读取次数不随间隔缩短增加：经真实 venue 适配器（`venueGate.ts:106` 的 1s 价格缓存）+ nock + 虚拟时钟证明（notes §6，测试 fake venue 无缓存）。
- [ ] 限流/错误按既有处理并在报告可见；不自动调频。新测试放新文件。
