# 03: 展期证据复用报告资产快照

**What to build:** 生成风险报告时，展期证据（supplement）直接使用报告本轮已经取到的资产快照，不再把 asset-view 整个重跑一遍。旧腿是否为碎片也用同一份快照判断。这样 supplement 段的耗时明显下降，"下一期机会"和"原子展期预检"也不会因为快照超过 120 s 而显示 UNKNOWN。单独调用 `/risk/evidence` 的行为不变。

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

## 背景

现在 supplement 在报告的并行批次之后串行运行。这时 live（2 s）和 boros（30 s）子缓存已经过期，于是 asset-view 被完整重算；报告用的是 `rebates=0`，supplement 不带这个参数，所以 rebates 只在 supplement 里冷读一次。02:29 那次报告的 supplement 用了 20.2 s，`risk.observedAt` 也超过了 120 s 门限。碎片判断需要持仓数量，不能放到读快照之前做。

## Acceptance criteria

- [ ] 报告路径中的 supplement 不再触发第二次资产视图组合读，有测试或计时证据。
- [ ] 复用的快照必须属于同一凭据、地址和子账户，范围不一致时 fail-closed。
- [ ] 快照真的过期，或持仓不完整时，仍然显示 UNKNOWN；120 s 门限的语义不放宽。
- [ ] 当前这种碎片状态（每条腿 ≤ 最小下单额）的判定结果与改动前一致。
- [ ] 单独调用 `/risk/evidence` 的结果与改动前一致。
- [ ] 离线验证和生产构建通过。
