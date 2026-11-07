# 签名连接池真实只读对照

日期：2026-11-08（采集于 11-07 晚至 11-08，+08）。只读，未下单。
脚本：`npx tsx scripts/signed_pool_bench.ts <venueOrderId> 100 3 4`。
前置文档：[离线验证](engine-signed-pool-2026-10-16.md)、[验收与回退](../ENGINE-OPTIMIZATION-ROLLOUT.md)、[taker 延迟](venue-taker-latency-2026-11-04.zh-CN.md)。

## 动机

deal `fi-70510414`（HL maker 卖 → Binance taker 买，4.464 ETH）从 maker 成交到对冲成交约 3.5 s（CrossEx 时钟）：

| 段 | 耗时 |
|---|---|
| maker 最后成交 → 引擎发现 | ≈2.4 s |
| 本地决策 → 登记对冲单 | 0.14 s |
| 登记 → CrossEx 收到 IOC | ≈1.0 s |
| Binance 执行 | 3 ms |

`makerFastPollMs: 150` 已生效，但它只缩短两轮之间的空闲；签名池关闭时每个签名请求都经 `GATE_PROXY` 新建 TCP+TLS。

## 方法

- 操作：`getCrossexOrder` 查同一笔已结束订单（引擎挂单期间轮询的同一调用），经 `EngineTransport.use`，与生产路径相同。
- 配置：baseline = `configure(null)`（原客户端）；pool = `maxSockets: 4`。
- 同一机器、账号、代理；串行，间隔 150 ms；3 组交替 baseline → pool，每组 100 次；每组首次请求单列为冷连接。

## 结果（ms）

| 配置 | 热样本 | 错误 | p50 | p95 | 最大 | 冷连接首次 |
|---|---|---|---|---|---|---|
| baseline | 296 | 1（TLS 建立前断开） | 1398 | 3358 | 5347 | 978 / 3159 / 3115 |
| pool | 297 | 0 | **133** | **553** | 1507 | 1448 / 2768 / 1007 |

| 组 | baseline p50 / p95 | pool p50 / p95 |
|---|---|---|
| 1 | 1332 / 3508 | 134 / 587 |
| 2 | 1441 / 3358 | 130 / 550 |
| 3 | 1384 / 3485 | 134 / 550 |

对照 pool-vs-baseline 门槛：合并 p95 改善 84%（≥10%）、3/3 组改善（≥2/3）、p50 与逐组 p95 无回归 —— **PASS**。

## 范围与限制

- 只覆盖签名读取。`createCrossexOrder` 走同一池但未为测速下单；对冲发单那一段的收益为推算（≈1.0 s → 亚秒）。
- 只测串行；`maxSockets 4` 无并发对照（引擎为单写者串行，4 不是瓶颈）。
- 未做：观测开销、离线安全/回退审计、下单类每配置 100 样本。不是 ROLLOUT 意义上的完整验收。
- 预期：deal 暴露从 ≈3.5 s 降至 ≈0.5 s。须用启用后的自然成交按上表口径复核。

## 决定

2026-11-08 经用户批准启用：`engine-config.json` 设 `"signedPool": { "enabled": true, "maxConnections": 4 }`，重启生效。
回退：改为 `false` 并重启。
