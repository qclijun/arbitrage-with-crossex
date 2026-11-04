# 05: D 挂单期间缩短观察间隔

Status: ready-for-agent
Progress: resolved
Source: [规格](../spec.md)
Blocked by: 01, 03
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格"D：挂单期间缩短观察间隔"。任一 deal 有 OPEN Maker 单时，空闲 pass 后下一轮改用既有快速间隔（`loop.ts:889` 附近 150ms）；条件消失后下一轮恢复。由 01 的 `makerFastPoll` 控制（默认开）。Blocked by 03 只因两者都改 `loop.ts`（token 预算），逻辑放新文件。

## Acceptance criteria
- [x] 只在有 Maker 挂单期间缩短，结束后下一轮恢复；关闭开关恢复原间隔；C 开与关都生效。
- [x] 公开行情读取次数不随间隔缩短增加：经真实 venue 适配器（`venueGate.ts:106` 的 1s 价格缓存）+ nock + 虚拟时钟证明（notes §6，测试 fake venue 无缓存）。
- [x] 限流/错误按既有处理并在报告可见；不自动调频。新测试放新文件。

## Answer
- `src/engine/maker-fast-poll.ts` + one line in `startLoop`: an OPEN maker counts as "acted", so the next pass uses FAST_TICK_MS; `LoopDeps.makerFastPoll` is off when unset, and `index.ts` sets it from `engine-config.json` (default true).
- `tests/unit/engine-maker-fast-poll.test.ts`: fast only while the maker is OPEN, back to 1s after Stop, 1s when the switch is off.
- `tests/server/engine-maker-fast-poll-reads.test.ts`: real gateVenue + nock + fake timers, signed pool on and off. Signed reads go up 3x, public book reads stay within off+1 (fails with PRICE_TTL_MS=0). Rate limits and errors use the existing handling. No code added for them.

## Comments
- Review fix (ticket/hel-review-fixes): 每个 `tick-start` 观测记录带 `makerFastPoll`，`latency_report.py` 汇总为 on/off/mixed/UNKNOWN，用于归因限流/错误上升（需 `ENGINE_OBSERVATION=1`，已写入文档）；`LoopDeps.makerFastPoll` 注释说明未设置即关闭、配置默认 true。
