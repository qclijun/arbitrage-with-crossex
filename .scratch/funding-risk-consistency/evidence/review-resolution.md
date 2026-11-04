# Spec findings resolution — 909dc267775f4d0519becf648f86110350493d2f

- **P2 Bybit连续历史：resolved。** 在`/tmp/funding-risk-review-fixes`核对当前源码，`scripts/risk_monitor_funding_gap.py:65`仅给永续symbol白名单加入BYBIT；:66保留交易所/符号匹配，:59的Boros venue名单完全不动。`tests/server/risk-monitor-sequence.test.ts:10-68`实际调用共享报告路由，再将原始collection传给Python公共生产者，覆盖BINANCE完整浮动及真实缺口、BYBIT完整浮动、0.1 ETH真实余量和无豁免缺口。断言包括跨消费者状态一致、初始及恢复fingerprint一致、UNKNOWN时整个history不变，以及缺口原started_at不变、confirmed_seconds按60→暂停后60→120增长。完整浮动恢复后gap为0。原报告所指旧跨服务夹具实际是BINANCE，并非OKX；Bybit缺陷和修复结论不受此笔误影响。
- **P2 旧partial读取断言：resolved。** `tests/unit/risk-producer.test.ts:31-46`先形成新缺口并积累50秒，再在+300/+400两次部分读取；精确断言整个history保持相等（含fingerprint、started_at、observed_at、confirmed_seconds）且中断标记仍为首次+300，没有改回删除历史的生产行为。

核对重点离线日志：`/tmp/funding-risk-review-focused-final.log`两文件9/9通过；`/tmp/funding-risk-review-monitor.log`184/184通过。此次未重复运行大套测试或实盘。限定两项修复内未发现剩余代码缺陷。

交接：本次目标是复核规格轴两项P2，固定检查909dc26提交及修复worktree源码，以源码回读补足该工作树图索引适用范围。永续Bybit支持和旧断言均已按原规格修正，Boros来源限制保持不变；新增真实报告到Python的序列回归覆盖浮动、真实余量、无豁免缺口及UNKNOWN期间身份与时长冻结。验证依据为修复代码、正式回归断言和9例/184例通过日志，详细路径见本文件。根代理尚需完成合并后全量verify、运行产物核对及三个正常自然周期；本复核不认证这些待完成验收，也不支持提前关闭02。

## 运行验收发现：混合账本被 Python 历史生产者整体拒绝（2026-11-04）

第1/3自然周期后发现：真实账户含 BTC Boros（token 1 池）、HL-GATE 价差市场与 `GATE_FUTURE_ETH_USDT` 永续，
`record_funding_gap` 固定校验 ETH 池 `…0002ffffff`、单一场馆名单及永续交易所白名单，整份数据被判为不可信，连续历史无法建立。
共享 Risk（`web/src/lib/accountRiskSources.ts`）则按各自 tokenId 校验池、展开价差两腿、只取 ETH。

修复（`scripts/risk_monitor_funding_gap.py`）对齐终端：按 tokenId 校验每个池；价差展开为 venue1 同向、venue2 反向；
只取 ETH；按（交易所，方向）汇总，并用精确 `sizeBase` 计算未覆盖量；指纹按 marketId 稳定排序（价差 venue1 在前）。

回归：`tests/server/risk-monitor-sequence.test.ts` 新增真实报告→Python 混合账本用例（未覆盖 1.19987 ETH 与终端相同，指纹一致）；
`tests/unit/risk-producer.test.ts` 夹具补齐 v2 字段（base/tokenId/sizeBase）。真实账本只读内存复核：Python 与终端均为 0 ETH。
