# Funding 风险监控一致性工作地图

目标：修复组合采集跨过归属证据有效期时的风险判定不一致，保留安全约束与历史证据。

| 工单 | 分诊状态 | 工作进度 | 阻塞 |
|---|---|---|---|
| [01：最终风险判定的证据新鲜度与未知状态](issues/01-fresh-risk-evidence.md) | ready-for-agent | resolved | 无 |
| [02：常驻监控一致性、恢复与历史验收](issues/02-monitor-recovery-validation.md) | ready-for-agent | resolved | 无 |

全部工单已resolved。01已完成并解除阻塞；执行前按项目约定记录claimed，完成后追加Answer及验证证据并标记resolved。

2026-11-04：已用真实报告路由和合成HL/Bybit持仓完成确定性根因复现；已发布修复规格及两张工单。复现不是修复验收：当前12.001/20秒两个断言仍失败，见[根因证据](evidence/root-cause.md)。

2026-11-04：01离线实施完成，保持claimed，待主代理全量检查及真实只读验收。已纳入正式边界/超时/部分数量/混合来源回归，新增共享证据解释及逐源计时，见[实施证据](evidence/implementation-01.md)。02继续被01阻塞。

2026-11-04：01已resolved，实施00ffaff集成232f728，全量验证及真实只读复核通过；见[evidence/acceptance-01.md](evidence/acceptance-01.md)。02已解除阻塞，继续历史/恢复与三周期验收。

2026-11-04：02已claimed并完成离线修复，主循环失败冻结、已核验时长暂停续算、旧状态升级空档及通知恢复序列已纳入；见[evidence/implementation-02.md](evidence/implementation-02.md)。保持claimed，待集成全验、运行重载及三次自然周期只读验收。

2026-11-04：02已resolved。审查修复909dc26、混合账本修复4ece005；常驻监控三个自然周期验收通过，见[evidence/acceptance-02.md](evidence/acceptance-02.md)。
