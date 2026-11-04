# 04: C 引擎签名连接池启用入口

Status: ready-for-agent
Progress: open
Source: [规格](../spec.md)
Blocked by: 01
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格"C：启用引擎签名连接池"。把 01 的 `signedPool` 接到已有 `EngineTransport.configure({maxSockets})`（`src/core/engine-transport.ts:88`），启动时调用一次；默认关闭。不新增传输实现。

## Acceptance criteria
- [ ] 默认关闭时行为与现状逐字节一致；配置无效保持关闭并告警（01 已负责告警，此处验证接线）。
- [ ] 启用后：超时/重置/5xx 仍为 UNKNOWN 且不重发、按原标识探测；凭据切换不串账号（沿用池生命周期测试 + 本机合成 HTTPS/CONNECT 服务）。
- [ ] 在 `docs/ENGINE-OPTIMIZATION-ROLLOUT.md` 注明启用入口与回退（关配置+重启）；验收门禁仍未满足，不得写成已可启用。不在生产启用或重启。
