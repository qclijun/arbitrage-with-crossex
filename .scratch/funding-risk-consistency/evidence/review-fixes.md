# 最终审查修复

目标是关闭[规格审查](review-spec.md)的两项P2；[规范审查](review-standards.md)无整改项。本提交只在Python永续合约符号校验补入BYBIT，保留交易所与符号匹配及Boros平台限制，避免真实HL空、Bybit多组合被拒绝建立历史。回归通过真实报告到Python公共边界，覆盖双方各0.5的完整浮动、HL空0.6留下0.1余量、无豁免真实缺口；验证相同指纹、缺口起点、未知冻结与恢复后仅累计已核验秒数。旧partial读取断言改为先积累50秒、再两次部分读取，精确保留整个历史和首次中断标记。两项均有红绿证据，重点服务5例、生产者4例和Python监控184例通过。未操作生产状态、服务、通知或交易。待主代理完成全量verify、UI构建、运行产物核对及三个自然监控周期，02继续claimed。

## 离线证据

- 旧断言：`/tmp/funding-risk-review-producer-red.log`（1失败/3通过）→`/tmp/funding-risk-review-producer-green.log`（4通过）。
- Bybit：`/tmp/funding-risk-review-bybit-red-host.log`（Bybit三例失败、原两例通过）→`/tmp/funding-risk-review-bybit-green-host.log`（5通过）。
- Python监控：`/tmp/funding-risk-review-monitor.log`（184通过）。
- 合并最新集成文档后：`/tmp/funding-risk-review-focused-final.log`（两文件9例通过）；暂存文本预算和`git diff --cached --check`通过。
- 沙箱Node/Python stdin读取超时：`/tmp/funding-risk-review-bybit-red.log`；正式红绿使用宿主离线执行，没有改超时。
