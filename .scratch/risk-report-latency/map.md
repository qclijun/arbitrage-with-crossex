# 风险报告延迟工作地图

Label: wayfinder:map
Status: open
Updated: 2026-11-20 Asia/Taipei

## Destination

在 Gate 链路慢但可用（单请求 2–4 s）时，默认配置的风险报告仍能在预算内完成。不再出现两类假判定：整份报告超时导致的 UNKNOWN、展期证据过期导致的 UNKNOWN。

## 背景（2026-11-20 诊断与复核）

- 02:29 那次报告用了 52 s，其中 asset 23.1 s、supplement 20.2 s。
- 根因一：只读 Gate 调用每次都新建 CONNECT/TLS 隧道。Axios 自带的 `https-proxy-agent@5` 每次请求后都会关闭 socket；改用 `@7` 加 keepAlive 后，第二次起降到约 0.12–0.35 s。
- 根因二：`fresh=1` 让历史账本缓存不命中。
- 根因三：supplement 在子缓存过期后，又把 asset-view 整个重跑一遍。
- 根因四：快照超过 120 s 的新鲜度门限后，展期证据被判为 UNKNOWN。
- 修好 supplement 后，距到期不足 14 天时会重新串行读取 `/opportunities`（曾实测 63 s），需要一并处理。

## Decisions

- [01 — Gate 只读调用复用代理连接](issues/01-gate-readonly-connection-reuse.md)：open。
- [02 — 报告 fresh 不强制重拉历史账本](issues/02-ledger-cache-under-fresh.md)：open。
- [03 — 展期证据复用报告资产快照](issues/03-rollover-evidence-shared-snapshot.md)：open。
- [04 — 临近到期时机会读取不拖垮报告](issues/04-opportunities-within-report-budget.md)：open，被 03 阻塞。

## 边界

- 引擎下单、撤单、查单的连接复用已实现并在 2026-11-08 启用（[signed-order-connection-reuse/01](../signed-order-connection-reuse/issues/01-gate-signed-connection-reuse.md)，done）。剩余验收见 [02](../signed-order-connection-reuse/issues/02-post-enable-verification.md)。本地图不处理这部分。
- 不改风险阈值和判定语义；放宽报告总预算要另行决定。
