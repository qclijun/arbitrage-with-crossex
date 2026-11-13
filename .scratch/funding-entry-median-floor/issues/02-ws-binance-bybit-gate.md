Type: task
Status: resolved

# 02：采样器接入 BINANCE、BYBIT、GATE

**What to build：** 中位数查询对 BINANCE、BYBIT、GATE 参与的交易所组合也能返回结果。

**Blocked by：** 01

**Status：** resolved

规格：`../spec.md`。

- [x] 动手前查官方文档，确认三家的前 5 档快照频道和订阅上限。
- [x] 沿用 01 的采样器结构，查询接口不变。
- [x] 每家都有快照解析测试，并验证合约张数与币数量的换算和现有 REST 盘口一致。

## Answer

- 频道实测（2026-11-13，经代理）：
  - Binance：`depth5@100ms` 是 5 档快照，数量单位是币，用 combined stream `wss://fstream.binance.com/stream` 订阅，以 `LIST_SUBSCRIPTIONS` 作保活。
  - Gate：`futures.order_book` 加参数 `[合约, "5", "0"]`，只推 `all` 全量快照（40 秒内 389 次，没有 `update`），数量单位是张，用 `quanto_multiplier` 换算；快照里数量为 0 的档位会被丢弃；`futures.ping` 不带 `time` 也能收到 pong。
  - Bybit：没有 5 档快照频道。经用户确认，订阅 `orderbook.50`，在本地按快照加增量维护。实测连续 1827 条增量的 `u` 都是逐条加 1，所以一旦跳号，这个币的盘口立即作废并返回 `resync`，采样器断开重连，拿新快照重新开始。`u = 1` 当作快照处理。
- 数量换算：三家都用和 REST 相同的解析函数（`parseBinanceBook`、`parseGateBook`、`parseBybitBook`）；Gate 的换算倍数与 REST 共用同一份缓存。
- 本地实跑 70 秒：5 家 × 5 个币都写入了数据，没有 resync，也没有错误。`yarn verify` 通过：后端 4280 个测试，前端 2727 个测试。
- 审查中未采纳的几条：Bybit 存 50 档（实际入库时已截成 5 档）；Gate 有增量（实测没有）；Bybit 每条增量都重建盘口（估算约占 0.25% CPU，忽略）；Binance 的保活请求（每 20 秒 1 次，远低于每秒 10 条的限制）。
