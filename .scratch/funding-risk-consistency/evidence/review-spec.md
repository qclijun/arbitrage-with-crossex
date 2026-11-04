# Spec review — 390967b...e01d4da

1. **P2 — 已明确要求的 Bybit 场景仍不能产生连续缺口证据。** 工单01:15要求“针对已对账HL空0.5/Bybit多0.5……三个入口对浮动数量及Boros覆盖要求给出一致解释”；工单02:11要求“真正的未覆盖数量仍被持续监控”。`scripts/risk_monitor_funding_gap.py:65`只接受HL/BINANCE/OKX永续来源，Bybit直接走:70中断返回，故共享报告可以证明豁免或真实余量，独立生产者却永远不建立对应历史。最小离线复现：使用`tests/monitor/test_funding_applicability.py:23`的collection夹具，仅将OKX持仓/交易所/豁免符号一致替换BYBIT，数量改为HL空0.5/Bybit多0.5，两边豁免0.5；在NOW、+300、+600调用record_funding_gap，期望gap=0，实际无history。HL空改0.6时，期望gap=0.1、confirmed_seconds=600，实际仍无history。现有跨Python服务序列`tests/server/risk-monitor-sequence.test.ts:11-16`继承辅助夹具的BINANCE腿而未覆盖规定的Bybit（辅助夹具第52行核对）。建议仅补齐受支持永续来源验证、保持symbol/exchange匹配；不要放宽:59的Boros venue名单。回归应覆盖实际report→Python身份、已核验时长、UNKNOWN暂停与恢复。

2. **P2 — 正式全量回归仍包含与新契约相反的断言。** spec.md:27要求“全量离线检查……通过后”才进入运行验收；工单02:16要求“缺证据时保留既有严重状态和历史”。`tests/unit/risk-producer.test.ts:40`仍要求不完整持仓删除funding_gap，根代理全量verify实际因此失败（3972通过、8跳过、1失败；`/tmp/funding-risk-verify-final.log`）。应更新断言验证保留原身份、started_at、observed_at、confirmed_seconds，设置中断标记且未知期间不延长；不可恢复删除生产历史的旧实现。

**待验收要求，不计代码缺陷：** 工单02:19-20的全量离线通过、运行产物重载确认、三个正常300秒周期仍待根代理完成；不能提前resolved。未发现应单列的范围扩张。optional slices错误不进入errors沿用既有语义，UNKNOWN仍由fundingEvidence和fundingApplicability=null传递，生产者会暂停历史，未证明由此错误安全。

交接：本轮仅审规格轴，固定比较390967b至e01d4da，未修改仓库、运行服务、账户状态、通知或持仓。已检查末端一次重读、真实来源时间戳、12秒边界、数量匹配、部分豁免、独立危险及暂停时长实现；依赖源码均完成图覆盖检查并结合当前源码核对。确认Bybit连续历史缺口并完成三周期合成复现；另记录根代理全量检查中的过期断言。详细结论及复现条件保存在本文件；根代理应修复两项后完成全量验证、运行重载和三个自然周期，只在证据完备后关闭02。
