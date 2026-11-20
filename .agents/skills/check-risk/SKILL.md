---
name: check-risk
description: 只读检查 arbitrage-with-crossex 项目的当前持仓风险指标，并输出中文总结报告；用于检查持仓风险、保证金、对冲和监控状态。
---

# 持仓风险检查

使用项目脚本读取终端的共享 Risk 判定，输出带快照时间、关键指标及证据缺口的中文总结。默认一次查询；使用现有账号和配置。

## 执行

从本项目根目录运行：

```bash
python3 scripts/risk_report.py
```

需要逐项核对证据或结构化结果时：

```bash
python3 scripts/risk_report.py --json
```

输出约百行、自带截断，直接完整运行：不要接 `| head`/`| tail` 等管道（会吞掉退出码，zsh 下 `PIPESTATUS` 也取不到），在命令末尾加 `; echo EXIT=$?` 读取真实退出码。

项目根目录是本 SKILL.md 向上四级的目录（含 package.json 与 scripts/risk_report.py）。脚本默认读取 data/risk-monitor/config.json，可用 --config 指定与终端配置一致的文件。

脚本复用 Collector.collect_report，认证请求 GET /api/risk/report?fresh=1，并读取既有 state.json 提交此前严重状态与恢复证据。只在内存处理结果：不取得监控锁、不改写状态/心跳/队列、不发送通知。不要用 risk_monitor.py 的命令行模式代替，它会取得锁并保存状态。

本机请求若被默认沙箱以 EPERM/Operation not permitted 拒绝，按当前工具权限流程在允许本机访问的环境重跑同一命令。终端不可达时报告 UNKNOWN；本 skill 不自动启动、重启终端或调整配置（重启步骤见 `docs/agents/development.md`）。

## 总结

以脚本结果为准，给出：

- 总体判定、台北时间的快照、CRITICAL/WARNING/UNKNOWN/OK/PAUSED 数量、覆盖是否完整。
- 优先报告严重、警告和 UNKNOWN 的原因及共享模型的应对建议，再列关键保证金、借款、对冲、估值、到期指标。
- 服务、独立监控和通知状态。Telegram OK 只表示历史确认送达及最新采集证据有效，不声称当前通道已完成发送测试。
- 暂停项的原因；PAUSED 不算通过。缺失、过期、部分覆盖或无法验证的值保留 UNKNOWN，不替换为零。

脚本退出码：0 为当前判定正常；2 为存在风险、UNKNOWN 或覆盖缺口，仍须读取输出；1 为查询或配置失败，不能据此判断持仓安全。失败时不使用旧报告冒充当前快照。JSON 已去除账户/钱包身份与原始 collection；不要额外打印 API token、配置凭据或完整响应。

按实际触发的阈值解释结果，不把初始保证金预警线当作交易所强平线。避免仅凭单腿浮亏或杠杆倍数判定整个对冲组合的风险。

## 追因（用户问“为什么报这个”时）

指标有契约表，也有两个独立生产者。先看契约，再定位是哪一侧算错了：

- 指标契约（单位、来源、TTL）：`docs/RISK-MONITOR-CONTRACTS.md`
- 终端报告的生产者与 reason 文案：`web/src/lib/riskSources.ts`
- 独立监控的生产者：`scripts/risk_monitor.py`；阈值与规则：`scripts/risk-monitor-rules.json`

两侧对照只读、不取锁。同一分钟的读数不一致，说明是生产者 bug，不是持仓变化：

```bash
journalctl --user -u arbitrage-risk-monitor --since "<快照前 30 分钟>" | grep -E "<指标名>"
```

同一指标时好时坏（偶发 UNKNOWN）优先怀疑两个快照被当成一个在比对，而不是数据缺失。用只读采样确认，再按上方指针查生产者：

```bash
python3 scripts/risk_sample.py --metric gate.interest_daily_usd --count 30
```

少数样本 incomplete = 竞态；全部 incomplete = 生产者或读取有问题。退出码 0 全 complete、2 有 incomplete、1 查询失败。

## 收益归因（问了“到底赚不赚钱”时）

风险判定之外，若要回答“Boros 那笔流出是不是成本”“这个仓位实际收益多少”，用只读脚本把两端的已实现收付拆开。权益只有风险报告里有，所以先拿报告，再一次跑全：

```bash
yarn -s attribute:carry --equity <Gate账户权益+Boros账户权益>   # 默认 24h / 72h / 168h + 折权益年化
yarn -s attribute:carry --hours 24 --json            # 单窗口 + 结构化（不报年化时用）
```

口径必须讲清：

- 资金费来自 CrossEx 账户流水（`listCrossexAccountBook`）：CROSSEX 腿是付方、HYPERLIQUID 腿是收方，净额才是结果，不要只报单边。
- Boros 侧读 `data/boros-ledger-<root>.json` 的 `settlementToken`，它已含费用，**不得二次扣费**。
- USDT/USDC 按 1:1；ETH/BTC 用 Gate 现货最新价，与风险报告（Boros 抵押品价）会有小数级差异，属正常。
- `TRANSFER_IN/OUT` 是本金移动，脚本已排除，报数时不要算成收益。
- 退出码 0 正常、2 存在覆盖缺口（看输出里的 ⚠）、1 查询失败；同样不接管道，末尾加 `; echo EXIT=$?`。

Gate 读取整体失败时（`403 … Request IP not in whitelist`），`attribute:carry` 也跑不通：持仓、成交、账户流水全不可读，风险页 `gate.*`、`hedge.*` 全 UNKNOWN，`risk_report.py` 退出码 2。此时改为用公开已结算资金费逐腿重建（`.agents/skills/review-two-leg-carry`），并在结论里标「未核实当前持仓」；借款利息只有 `data/interest.json` 的账户级累计，不可分摊到单笔。

不要用单日 Boros 结算给成本定性：它在正负之间切换，必须并列多窗口。折权益年化与折名义年化相差一个杠杆倍数，报数时指明用的是哪个。

范围是查询和报告；交易、转账、授权、测试通知及服务操作需要用户另行提出。

