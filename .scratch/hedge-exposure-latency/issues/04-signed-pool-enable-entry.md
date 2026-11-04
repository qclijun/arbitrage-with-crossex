# 04: C 引擎签名连接池启用入口

Status: ready-for-agent
Progress: resolved
Source: [规格](../spec.md)
Blocked by: 01
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格"C：启用引擎签名连接池"。把 01 的 `signedPool` 接到已有 `EngineTransport.configure({maxSockets})`（`src/core/engine-transport.ts:88`），启动时调用一次；默认关闭。不新增传输实现。

## Acceptance criteria
- [x] 默认关闭时行为与现状逐字节一致；配置无效保持关闭并告警（01 已负责告警，此处验证接线）。
- [x] 启用后：超时/重置/5xx 仍为 UNKNOWN 且不重发、按原标识探测；凭据切换不串账号（沿用池生命周期测试 + 本机合成 HTTPS/CONNECT 服务）。
- [x] 在 `docs/ENGINE-OPTIMIZATION-ROLLOUT.md` 注明启用入口与回退（关配置+重启）；验收门禁仍未满足，不得写成已可启用。不在生产启用或重启。

## Answer
新增 `signedPoolOptions(config)`（`src/server/engineConfig.ts`），`src/server/index.ts` 在读取配置并告警后调用一次 `engineTransport.configure(...)`；关闭/无效时传 `null`，引擎仍用原客户端。
`tests/server/engine-config.test.ts` 经真实 `EngineTransport` 验证：缺文件/关闭/无效/不可解析 → 原客户端，启用 → 专用池客户端。启用后的 UNKNOWN/不重发/凭据切换沿用既有池生命周期、连接与回退测试（未改传输，全部通过）。
ROLLOUT 文档新增"签名连接池启用入口"一节：入口、回退（关配置+重启），并写明门禁未满足、不可启用。

## Comments
- Review fix (ticket/hel-review-fixes): 缺少 `engine-config.json` 现经启动告警渠道提示一次（连接池保持关闭），测试已更新；ENGINE-OPTIMIZATION-ROLLOUT.md、ENGINE-SIGNED-POOL.md 改为 06 RSS 已于 2026-10-23 复测通过，与 LATENCY-REPORT.md 一致；其余门禁未降低。
