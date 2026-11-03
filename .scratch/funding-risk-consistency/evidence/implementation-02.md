# 02 离线实施与验证

基线为集成分支c6f0e9c；实施分支ticket/funding-risk-02。保持claimed，运行版本与三次自然周期验收由主代理负责。

## 已证实缺陷与修复

- main在不完整报告或取报告异常时删除funding_gap；坏归属证据亦删除。现均保留原历史，另记funding_gap_interrupted_at，不改原fingerprint、started_at、observed_at或既有告警。
- 原显式null虽冻结历史，但恢复同gap沿用墙钟起点，会把600秒未知间隔纳入确证风险。现以confirmed_seconds记录已核验时长下界：未知时冻结，恢复同身份同缺口或既有narrowed子集时续用已证明秒数；仅随后有效相邻采样段增加时长。扩大gap或身份改变仍按既有规则新建历史。
- 超过3600秒或旧版state.observed_at已推进但gap.observed_at落后时，不追补空档。旧状态只以原observed_at-started_at初始化已证明秒数，无迁移或历史回写。
- /risk/evidence显式提供fundingGapConfirmedSeconds、fundingGapInterruptionExcluded，保留原始时间戳；UNKNOWN中断尚未恢复则不给当前历史证明。页面/报告共用适配器只展示已证明下界，不因访问页面增加时间。details明确UNKNOWN区间被排除，存在正缺口时标lowerBound。
- 只读CLI保留共享fundingApplicability、最终证据年龄/拒绝原因和逐源采集计时；敏感字段仍过滤，状态/文件不写、通知不发送。

## TDD证据

按已确认的报告/CLI/监控/历史/通知公共边界逐项执行，未创建实现细节测试。

| 红灯 | 绿灯 | 行为 |
|---|---|---|
| /tmp/funding-risk-02-red1.log | green1.log | 600秒未知间隔被误计；后按规格明确为confirmed_seconds保留先前60秒 |
| red2.log | green2.log | 坏豁免删除旧历史 |
| red3.log | green3.log | main不完整/运输异常/报告无效时删除历史；complete=true+null仍中断 |
| red4.log | green4.log | 证据API缺少显式已核验时长 |
| red5.log | green5.log | ETH-cross与account页面显示660秒，正确为60秒且访问不增加 |
| red6.log | green6.log | 旧版冻结状态恢复误追补到600秒，正确只保留60秒 |
| red7.log | green7.log | 只读CLI丢失最终证据诊断 |

路径表中省略的后续日志均为/tmp/funding-risk-02-前缀。实际共享报告路由还用原始v2输出贯穿Python历史、通知及只读sanitize，验证浮动→UNKNOWN→浮动和真实gap→UNKNOWN→同gap的相同状态、豁免与历史。main+CLI完整序列另验证真实队列落盘、发送失败后重启重试、UNKNOWN保留CRITICAL、有效OK两轮恢复一次，以及重复轮询不重复报警；发送器仅离线假函数。既有UNKNOWN消息策略未改，不把它当缺口CRITICAL。

## 验证及边界

- Python监控184例通过；重点UI125例通过；重点服务48例通过，另跨运行时序列及证据API3例通过（含真实共享报告两条序列），见/tmp/funding-risk-02-cross-runtime.log。
- 根目录与web类型检查通过；完整verify/build由主代理合并后统一执行。暂存文件预算17个文本文件通过，git diff --check无错误。
- 图覆盖原有依赖路径均metadata_match；新建文件尚未入图，使用实际工作树源代码与执行结果验证，不将旧图视为修改后证明。
- sandbox会令node spawnSync的stdin读取永久等待或git EPERM，最小Python JSON stdin复现也超时；相同重点服务宿主运行48例通过，未改变测试超时。相关日志server.log/server-retry.log/server-host.log。
- 未运行实际监控、重启服务、发送真实通知、读写生产状态、下单或改仓。没有补造删除过的历史；既有历史和通知身份不迁移。

阶段交接：02已完成已证实消费者缺陷修复，保留原历史身份与时间戳，以显式已核验秒数暂停未知区间并在同gap恢复后续算。main异常、不完整及坏证据路径不再清历史；页面和报告展示下界，CLI保留最终证据与采集计时。已补公共接口红绿及共享报告跨Python序列、假发送器持久队列与去抖恢复回归，Python184例、UI重点125例、服务重点48例及两端类型检查通过，证据日志见本文件。尚待主代理合并后的全量verify/build、相同运行环境重载和现有0.5ETH持仓三次自然周期只读验收；工单维持claimed，不冒充resolved。
