# 风险指标追因

指标有契约表，也有两个独立生产者。先看契约，再定位是哪一侧算错了：

- 指标契约（单位、来源、TTL）：`docs/RISK-MONITOR-CONTRACTS.md`
- 终端报告的生产者与 reason 文案：`web/src/lib/riskSources.ts`
- 独立监控的生产者：`scripts/risk_monitor.py`；阈值与规则：`scripts/risk-monitor-rules.json`

需要完整采集耗时与来源年龄时，运行 `python3 scripts/risk_report.py --diagnostics`；默认输出也会保留异常来源。

两侧对照只读、不取锁。同一分钟的读数不一致，说明是生产者 bug，不是持仓变化：

```bash
journalctl --user -u arbitrage-risk-monitor --since "<快照前 30 分钟>" | grep -E "<指标名>"
```

同一指标时好时坏（偶发 UNKNOWN）优先怀疑两个快照被当成一个在比对，而不是数据缺失。用只读采样确认，再按上方指针查生产者：

```bash
python3 scripts/risk_sample.py --metric gate.interest_daily_usd --count 30
```

少数样本 incomplete = 竞态；全部 incomplete = 生产者或读取有问题。退出码 0 全 complete、2 有 incomplete、1 查询失败。
