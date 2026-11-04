# 工单02运行验收

运行版本：集成分支 `4ece005`（含 909dc26 Bybit 修复与混合账本修复）。常驻监控 `arbitrage-risk-monitor.service` 重启后 PID 954062，配置哈希不变（5d5f6efe…），300 秒周期未缩短，未手动清理状态或队列，无交易、无测试通知。

离线：`yarn verify` 后端 217 文件 3977 通过/8 跳过，前端 137 文件 2658 通过；Python 监控 184 通过；生产 UI 构建此前在 2b6342a 通过，4ece005 只改 Python 生产者与测试。慢读/暂缺/UNKNOWN 恢复序列由 risk-report-freshness、risk-monitor-sequence 及 test_funding_* 离线覆盖。

三个自然周期（`runtime-cycles-02.json`，已去身份）：

| 周期 | 心跳 | 监控 | 只读报告 | 待发队列 | 浮动证据 | 缺口历史 |
|---|---|---|---|---|---|---|
| 1 | 1793752216 | 21 OK / 3 PAUSED | 同 | 0 | HL 空 0.5 / Bybit 多 0.5 | 已建立，未覆盖 0 ETH，无中断 |
| 2 | 1793752519 | 21 OK / 3 PAUSED | 同 | 0 | 同 | 同 |
| 3 | 1793752818 | 21 OK / 3 PAUSED | 同 | 0 | 同 | 同 |

未覆盖为 0 时不计时长（与终端 `uncovered === 0 → 0 秒` 一致），故每轮 started_at 随观测更新。首轮验收（2b6342a）曾发现真实混合账本被 Python 拒绝，已修复并重新采集，见 review-resolution.md。
