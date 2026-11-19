# 签名连接池启用后复核

日期：2026-11-20。只读，没有下单、改配置或重启终端。
工单：`.scratch/signed-order-connection-reuse/issues/02-post-enable-verification.md`。
前置：[11-08 启用记录](engine-signed-pool-readonly-2026-11-08.zh-CN.md)、[11-04 taker 延迟](venue-taker-latency-2026-11-04.zh-CN.md)。

## 数据

- 来源：`data/engine-observation/details`。本机保留的观测文件覆盖 2026-11-15 到 11-19，共 4 个 run，全部在 11-08 启用之后。启用前的观测文件已不在本机，所以基线只能用 11-04 和 11-08 文档里的数字。
- 运行时配置（`engine-config.json`）：`signedPool` 开启，4 个连接；`makerFastPoll` 开启（150 ms）；`hedgeNotionalLowerBound`、`skipUnrelatedMakerWait` 也开启。下面的暴露改善是这几项共同作用的结果，不能全部算在连接池头上。
- 复现：`python3 -I .scratch/signed-order-connection-reuse/evidence/observation_calls.py data/engine-observation/details`。脚本输出各调用的 outcome 计数、没有回执的发送数、按 run 的分位数和最大并发、慢调用（>600 ms），以及按 `latency_report.execution_report` 有效性门槛计算的对冲暴露。

## 1. 下单路径耗时（池内 SDK 调用，本机单调时钟，ms）

| 调用 | n | p50 | p95 | 最大 |
|---|---|---|---|---|
| sdk-create（Bybit / Lighter） | 44 | 75–135 | ≤144 | 259 |
| sdk-confirm | 44 | 81–136 | ≤136 | 160 |
| sdk-cancel | 65 | 128–130 | ≤139 | 219 |
| sdk-order-read | 2545 | 79–129 | ≤271 | 1594 |
| sdk-leverage-read / sdk-leverage | 14 / 2 | — | — | 850（Lighter 杠杆读取固定约 0.8 s） |

p50 和 p95 按 run 分别统计，上表给出各 run 的范围。启用前，"登记 → CrossEx 收到"约 1.0 s（11-08 记录），签名读取 p50 为 1398 ms。启用后，下单从 1 s 左右降到约 0.13 s，有 44 笔真实下单为证。

上表合计 2714 次签名调用。没有回执的发送为 0；传输错误为 0。27 次 `sdk-cancel` 返回 HTTP 422（撤一个已结束的订单），属于业务应答，不是连接问题。慢于 600 ms 的读取有 11 次（0.4%），和下单时间对不上（大多在下单后 37–57 s），每次下单后的确认和后续读取都在 120–270 ms。没有看到"每次下单丢一条连接"的生产迹象。

## 2. 挂单成交 → 对冲成交（交易所时钟）

| run | deal | 对冲腿 | 挂单最后成交 → 对冲成交 | 本地登记 → 发出 | 引擎 create（含确认） |
|---|---|---|---|---|---|
| 72707c22 | Pni0PvH9 | Bybit | 530 | 1 | 272 |
| 8d07028b | _ZaZn4tB | Bybit | 235 | 0 | 242 |
| 8d07028b | _ZaZn4tB | Bybit | 598 | 0 | 248 |
| 8d07028b | tcWZgttZ | Bybit | UNKNOWN（挂单读回状态不可计时） | 1 | 248 |
| 8d07028b | tcWZgttZ | Bybit | 410 | 0 | 256 |
| 8d07028b | 5ZCnqPTK | Bybit | 638 | 0 | 258 |
| ea92a898 | htXDNaVX | Bybit | 256 | 0 | 155 |

6 笔可计时对冲均通过 `execution_report` 的有效性门槛（gaps 为空且有锚点）。启用后，这 6 笔的挂单成交到对冲成交为 **235–638 ms**。启用前，11-04 同口径 5 笔为 2053–4664 ms，其中唯一一笔对冲在 Bybit 的（fi-a51e1c33）为 2519 ms；11-08 记录的 fi-70510414 约 3.5 s。11-08 预期的"约 0.5 s"基本达到。

限制：

- 启用后对冲腿全是 Bybit。HL 本身执行就要 0.7–1.1 s，HL 对冲没有启用后样本，不能外推。
- 基线和启用后样本都很少（5 和 6 笔），只够判断量级，不能当成稳定分布。

## 3. 排队

- 连接池的唯一使用者是引擎的 Gate venue（`src/server/index.ts` 中 `gateVenue(..., fn => engineTransport.use(fn))`）。服务端各路由用的是默认客户端；资金费读取用的是独立的连接池；引擎里的 slice-claims 证据读取用 `Promise.race` 加 1 s 上限，走的也是默认客户端（`claimReader(getClients, …)`），超时后在后台继续跑也不占连接池。引擎内部对 venue 的调用没有并发（`src/engine` 下没有 `Promise.all`）。
- 生产观测中，4 个 run 共 2714 次签名调用，同时进行的签名调用**最多 1 个**（没有回执的发送按持续到 run 结束计算，实际为 0），从未接近 4 个连接的上限。

结论：按现有引擎结构和观测数据，对冲下单不会因为连接池上限而排队，不需要调整连接数或分池。如果以后引擎改成并发下单，需要重新评估。

## 4. 离线安全审计

| 场景 | 覆盖 |
|---|---|
| 真实 TLS 下，写请求被重置 → `unknown`，写只到达一次 | 已有：`tests/server/engine-pool-connection.test.ts` |
| ECONNRESET / ETIMEDOUT → `unknown`，不重发 create 和 cancel | 已有：`tests/server/engine-signed-pool.test.ts`（在 axios 适配器层注入） |
| 5xx → 不确定；拒绝签名重定向 | 已有：同上 |
| 已接受但确认读取失败 → 记为 NEW，下一 tick 再观察 | 已有：同上 |
| 拿不到连接池会话 → `unknown`，不回退到原客户端 | 已有：同上 |
| 不确定写 → 保持 PENDING，按原 client id 探测，不再次 create | 已有：`tests/server/engine-pool-lifecycle.test.ts` |
| 回退或关闭连接池时有调用在途 → 排空，PENDING 或已确认状态保留 | 已有：`tests/server/engine-optimization-rollback.test.ts` |
| **代理或源站关闭了空闲连接（客户端已察觉并清出连接池），下一笔下单** → 正好再开 1 条隧道，下单和确认共用它，写只一次 | **新增**：`engine-pool-connection.test.ts` 中的 idle-close |
| 关闭和下单同时发生（FIN 还在路上就复用了这条连接） → ECONNRESET → `unknown` → 保持 PENDING，按原 id 探测，不重发 | 由真实 TLS 的写重置用例和不确定写用例组合覆盖；这个竞态本身无法稳定复现，没有单独测试 |
| **进程重启时有 PENDING 写** → 新连接池读同一个磁盘 deal，探测原 id，create 总数为 1 | **新增**：`engine-pool-lifecycle.test.ts` |

idle-close 用源站在响应后 50 ms 主动断开、Keep-Alive 头保持默认的方式模拟。如果改用 `keepAliveTimeout` 小于 1 s，服务端会发出 `Keep-Alive: timeout=0`，客户端会自己丢弃连接，测不到我们关心的路径。

## 结论

**建议维持现状**：`signedPool` 保持开启，4 个连接。

- 已证明：真实下单耗时约 0.13 s（44 笔）；对冲暴露为 0.2–0.6 s（6 笔，均为 Bybit）；生产中并发最多 1 个，没有排队；离线不确定性场景全部有测试覆盖。
- 仍未验证：HL 对冲腿启用后的暴露；更大样本下的分布；暴露改善中连接池与快速轮询、跳过无关挂单等待各自贡献多少。
