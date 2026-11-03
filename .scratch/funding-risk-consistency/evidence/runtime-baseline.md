# 运行基线（修复前）

- 采集时间：2026-11-04T07:22:36.908000+08:00。只读 `python3 scripts/risk_report.py --json` 成功；共享报告完整，21项OK、3项PAUSED，0项CRITICAL/WARNING/UNKNOWN。PAUSED不算验收通过。
- 当前服务来自本仓库的 `yarn start`，监听127.0.0.1:6688；原服务进程746436，启动早于本次修复。当前Git基点390967b，不能据此声称运行进程已加载该提交。
- 常驻 `arbitrage-risk-monitor.service` 为active，命令`risk_monitor.py --watch --notify`，间隔300秒；未发送测试通知。

目标是在集成分支修复证据时序及未知状态，验证相同数量的浮动策略不会因慢读取产生确证缺口。本基线只证明当前可读取，不是慢读取修复或连续三周期验收。默认沙箱的本机访问受限，已在获准的宿主只读查询中复核；无交易、改仓、手动清理状态或队列。后续需记录修复产物的运行版本、三个自然监控周期、心跳和恢复依据。原始脱敏脚本结果暂存`/tmp/funding-risk-baseline.json`。

后续采证预检再次出现运行不一致：监控上一轮心跳1793748667.0356088为21项OK、3项PAUSED；只读共享报告1793748716.531为1项CRITICAL、1项WARNING、20项OK、2项PAUSED，complete=true。覆盖项`hedge.hl_size_gap_eth`因material_gap_ratio=1及unmatched=true为CRITICAL，而净ETH敞口及到期检查仍OK，`fundingApplicability=null`。旧版本缺乏逐来源时序，不能由该记录指认某一慢上游，也不能单凭净敞口声称全部持仓数量未变。脱敏预检摘要暂存`/tmp/funding-risk-observer-preflight.json`。
