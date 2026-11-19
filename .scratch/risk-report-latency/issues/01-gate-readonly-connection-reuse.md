# 01: Gate 只读调用复用代理连接

**What to build:** 资产视图、账户、持仓、利息和账本这些 Gate 只读调用，改为复用 keepAlive 代理隧道，不再每次重新做 CONNECT/TLS 握手。风险报告和资产页的 Gate 读取耗时应明显下降。引擎的下单、撤单、查单已经走独立的签名连接池，不在本票范围（见 signed-order-connection-reuse）。

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

## 背景

Axios 内置代理用的是 `https-proxy-agent@5` / `agent-base@6`，每次请求完成后都会关闭 socket。仅设置 `keepAlive` 无效。2026-11-20 实测连续 5 次请求：现有写法 1.1–2.1 s，且每次都新建连接；`https-proxy-agent@7` 加 keepAlive 后，第二次起降到 0.12–0.35 s。仓库里已有签名的 keepAlive 连接池 `EngineTransport`，由 `createSignedTransports` 统一创建、退役和关闭。目前引擎和资金费读取各用一个实例。本票只需按资金费读取池的方式，再加一个只读实例，接到报告和资产视图的 Gate 只读调用上，不另写连接池。

## Acceptance criteria

- [ ] 用本机合成的 CONNECT/HTTPS 服务证明：连续只读请求的新建连接数减少。不能只检查 Agent 对象是不是同一个。
- [ ] 签名只读请求的认证头、签名、TLS 证书和主机名校验保持不变。切换凭据后不串用身份。
- [ ] 新实例与引擎池、资金费读取池互相隔离，报告读取不会占用引擎的下单连接；凭据切换和关闭时随 `createSignedTransports` 一起退役。
- [ ] 下单、撤单、查单仍走原有客户端，传输行为不变；用测试或代码路径证明。
- [ ] 上游关闭空闲连接、连接失败、代理配置变化后，请求能恢复，资源能清理。不新增自动重试。
- [ ] 未配置代理时行为不变。
- [ ] 记录 asset-view 的 server-timing（`gate`、`ledgers`）改动前后的对照。
- [ ] 离线验证和生产构建通过。不重启运行中的终端；上线前由用户审阅。

## 验证对照记录（2026-11-20）

- **合成 CONNECT 代理（100ms CONNECT 延迟，连续 2 次 `/api/asset-view/:addr?fresh=1&rebates=0`）**：
  - 改动前（无只读复用池）：`tunnels = 9`，`r1: gate;dur=140, ledgers;dur=119, assemble;dur=113`，`r2: gate;dur=118, ledgers;dur=0, assemble;dur=113`。
  - 改动后（`readOnly` keepAlive 池）：`tunnels = 3`（第 2 次 0 新建隧道），`r1: gate;dur=119, ledgers;dur=111, assemble;dur=2`，`r2: gate;dur=4, ledgers;dur=0, assemble;dur=3`。
- **运行中终端（`127.0.0.1:6688`，旧代码未重启，只读采样基线）**：
  - `#1: gate;dur=1654, ledgers;dur=2191`；`#2: gate;dur=653, ledgers;dur=4875`。新分支上线需用户审阅后重启终端生效。
