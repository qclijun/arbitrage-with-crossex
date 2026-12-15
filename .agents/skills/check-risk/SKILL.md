---
name: check-risk
description: 只读检查 arbitrage-with-crossex 项目的当前持仓风险、服务与监控状态、指标异常追因，以及到期仓位展期、转浮动或平仓的比较。纯账户收益归因改用 attribute-carry。
---

# 持仓风险检查

使用项目脚本读取终端的共享 Risk 判定，输出带快照时间、关键指标及证据缺口的中文总结。默认一次查询；使用现有账号和配置。

## 场景路由

- **当前持仓风险（默认）**：按本文件下文运行 `python3 scripts/risk_report.py`。
- **风险 + 近期（24h/7d）收益合并查**：运行 `python3 scripts/risk_report.py --carry ; echo EXIT=$?`，按本文件 `## 总结` 汇报风险，并按 `attribute-carry` 技能的汇报口径展开收益分项。
- **纯账户收益归因（近期 / 上周 / 某月 / 历史账期）**：直接调用 `attribute-carry` 技能。
- **到期决策（展期、转浮动还是平仓）**：先读 [到期决策](references/rollover-decision.md)，按步骤用 `yarn -s roll:candidates` 逐批比较。
- **指标追因（「为什么报这个」）**：先读 [风险指标追因](references/diagnosis.md)，再定位契约、生产者和采样证据。

## 执行

从本项目根目录运行：

```bash
python3 scripts/risk_report.py
```

需要逐项核对证据或结构化结果时：

```bash
python3 scripts/risk_report.py --json
```

默认省略正常来源的逐项采集诊断，异常来源仍保留；完整诊断使用 `--diagnostics`。直接完整运行：不要接 `| head`/`| tail` 等管道（会吞掉退出码，zsh 下 `PIPESTATUS` 也取不到），在命令末尾加 `; echo EXIT=$?` 读取真实退出码。

项目根目录是本 SKILL.md 向上四级的目录（含 package.json 与 scripts/risk_report.py）。脚本默认读取 data/risk-monitor/config.json，可用 --config 指定与终端配置一致的文件。

脚本复用 Collector.collect_report，认证请求 GET /api/risk/report?fresh=1，并读取既有 state.json 提交此前严重状态与恢复证据。只在内存处理结果：不取得监控锁、不改写状态/心跳/队列、不发送通知。不要用 risk_monitor.py 的命令行模式代替，它会取得锁并保存状态。

本机请求若被默认沙箱以 EPERM/Operation not permitted 拒绝，按当前工具权限流程在允许本机访问的环境重跑同一命令。终端不可达时报告 UNKNOWN；本 skill 不自动启动、重启终端或调整配置（重启步骤见 `docs/agents/development.md`）。

## 总结

以脚本结果为准，给出：

- 总体判定、台北时间的快照、CRITICAL/WARNING/UNKNOWN/OK/PAUSED 数量、覆盖是否完整。
- 优先报告严重、警告和 UNKNOWN 的原因及共享模型的应对建议，再列关键保证金、借款、对冲、估值、到期指标；钱包借款须同时报告预估每日利息（`gate.interest_daily_usd`），该值为 UNKNOWN 时原样报告，不写 0。
- 服务、独立监控和通知状态。Telegram OK 只表示历史确认送达及最新采集证据有效，不声称当前通道已完成发送测试。
- 暂停项的原因；PAUSED 不算通过。缺失、过期、部分覆盖或无法验证的值保留 UNKNOWN，不替换为零。

脚本退出码：0 为当前判定正常；2 为存在风险、UNKNOWN 或覆盖缺口，仍须读取输出；1 为查询或配置失败，不能据此判断持仓安全。失败时不使用旧报告冒充当前快照。JSON 已去除账户/钱包身份与原始 collection；不要额外打印 API token、配置凭据或完整响应。

按实际触发的阈值解释结果，不把初始保证金预警线当作交易所强平线。避免仅凭单腿浮亏或杠杆倍数判定整个对冲组合的风险。

范围是查询和报告；交易、转账、授权、测试通知及服务操作需要用户另行提出。

