Type: task
Status: resolved

# 03：采样器接入 KRAKEN、LIGHTER

**What to build：** 中位数查询对 KRAKEN、LIGHTER 参与的交易所组合也能返回结果。

**Blocked by：** 01

**Status：** resolved

规格：`../spec.md`。

- [x] 先查官方文档。如果没有前 5 档快照频道，在"本地维护前 5 档"和"这两家每分钟用 REST 拉一次兜底"之间二选一，把选择和理由写进本票的 `## Answer`。
- [x] 如果选本地维护，要有序号或校验和检查，发现不一致就重新取快照。
- [x] 沿用 01 的采样器结构，查询接口不变。每家都有解析测试，数量换算与现有 REST 盘口一致。

## Answer

**选择：两家都用 REST，每分钟拉一次，不走 websocket。**

- 实测（2026-11-13，经代理）：
  - Kraken：websocket 是快照加逐档增量，`seq` 连续加 1（2561 条），可以检测跳号；但文本 ping 会被拒绝（"Bad websocket message"）。
  - Lighter：websocket 是全量加增量，`offset` 不连续（378 条里有 373 次跳号），丢了消息也查不出来，本地维护的盘口无法保证正确。
- 理由：Lighter 只能走 REST。Kraken 为了和 Lighter 共用一套拉取逻辑，也走 REST，省掉 delta 维护和协议层 ping。两家 REST 拉的都是 preview 自己用的同一个接口和解析函数，口径完全一致。
- 频率：每家每分钟 5 次请求，按币逐个拉，避免一次性占满和交易共用的代理连接池。Lighter 的上限是每个 IP 每分钟 60 次，历史读取最多用约 20 次。
- 代价：REST 数据比整分钟时刻晚到几秒，和 websocket 交易所同一分钟的样本会有几秒的时间差。拉取失败时按失败类别写日志，这一分钟记为缺失。
- 顺带修复：`nativeSymbol` 把 Kraken 的 BTC 拼成 `PF_BTCUSD`，Kraken 会返回 400，正确的是 `PF_XBTUSD`。原有单测断言的正是这个错误值，所以 preview 读 Kraken BTC 盘口一直是失败的。
- 本地实跑：两家各 5 个币都写入了数据。`yarn verify` 通过：后端 4281 个测试，前端 2727 个测试。
