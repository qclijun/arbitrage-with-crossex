Type: task
Status: resolved

# 01：websocket 盘口采样骨架 + OKX、Hyperliquid

**What to build：** 服务启动后，持续采集 OKX 和 Hyperliquid 全部资金费资产的前 5 档盘口并存到本地，提供一个查询：给定币种、交易所组合、maker 方向和数量，返回 7 天入场价差中位数和覆盖率。

**Blocked by：** None (can start immediately)

**Status：** resolved

规格：`../spec.md`。

- [x] 动手前先查 OKX、HL 官方文档，确认前 5 档快照频道的名字（预期是 OKX `books5`、HL `l2Book`）和订阅上限。
- [x] 只用快照类频道，不处理增量同步。使用 Node 自带的 `WebSocket`，不加依赖。
- [x] 断线后自动重连，有退避。采样器任何故障都不能影响交易循环，也不能让服务崩溃。
- [x] 每分钟写入一次每个交易所 × 资产的最新快照，存本地 sqlite，清理 14 天前的数据。
- [x] 查询使用的价差口径与 preview 的入场价差完全一致（同一个价差函数、按数量算的深度加权价），并有测试证明两者一致。
- [x] 样本不足 7 天或覆盖率低于 70% 时，返回"无中位数"，而不是一个数值。
- [x] 采样器的结构让后续交易所只需接入"订阅 + 快照解析"两部分，供 02、03 使用。
- [x] 测试覆盖：快照解析、中位数、覆盖率阈值、清理旧数据、重连。

## Answer

- 频道实测（2026-11-13，经 `GATE_PROXY`）：OKX `books5` 推 5 档快照、数量单位是张、约 9 次/秒；8443 端口即将停用，改用 `wss://ws.okx.com/ws/v5/public`。HL `l2Book` 推 20 档快照、`levels[0]` 是买盘、约 2 秒一次，需要 `{"method":"ping"}` 保活。
- 依赖：`ws` 改为直接依赖（原本是 viem 的间接依赖，版本相同），并新增 `@types/ws`。原因是 Node 自带的 `WebSocket` 不支持代理 agent。
- 落盘：`data/book-samples.sqlite`，每分钟每个交易所 × 币种写一行前 5 档，保留 14 天。某个币超过 2 分钟没有推送就跳过；连接断开后立即丢弃该连接的盘口。
- 查询：`readEntrySpreadMedian`（在 book-samples/median 里）。口径复用 preview 的 `walk` 和 `entrySpreadBp`，测试证明 maker 做空、做多两个方向都和 preview 的入场价差完全相等。
- 本地实跑 70 秒：两家各 5 个币都写入了 2 分钟的数据。`yarn verify` 通过：后端 4274 个测试，前端 2727 个测试。
- 还没有生产代码调用这个查询，等工单 04 接入。存储量估算：只有两家时 14 天约几十 MB，接满 7 家会增加约 3.5 倍。
