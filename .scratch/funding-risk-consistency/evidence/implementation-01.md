# 工单01离线实施证据

基于 integration/funding-risk-consistency@b88e23f；隔离分支 ticket/funding-risk-01。未运行实盘下单、改仓、通知、历史清理或服务重启。

## TDD与结果

- 正式回归 `tests/server/risk-report-freshness.test.ts` 经真实 `app.inject` 报告路由：初始0/12秒通过、12.001/20秒失败（CRITICAL应为OK）；末端刷新后四例通过。合成生产者在各自实际完成时输出 observedAt。
- 第二片：刷新失败初始错误CRITICAL；修复后UNKNOWN，保留 prior CRITICAL 与独立保证金危险。加入10秒挂起源测试，初始诊断failed，修复为timeout；无第二次刷新循环。
- 共享模型初始允许单边浮动豁免；两腿相连拒绝后，部分实际数量不足不再豁免另一半。含部分成交、部分平仓剩余0.3、部分数量浮动、0.36 Boros/3.67浮动、共享HL旧3/新浮动0.5、原有Binance3/新增Bybit0.5。
- 陈旧、未来、身份不符、未对账、数量不一致保留UNKNOWN。ETH归属未知时独立BTC缺口仍为CRITICAL；真实已对账空切片仍证明需要Boros覆盖。价格净敞口逻辑未变。
- UI从20秒旧切片进行一次刷新后展示与报告相同的0.5豁免、证据年龄与拒绝原因。UI测试单独拆文件，不增长文件预算基线。

重点命令：

```sh
yarn -s vitest run tests/server/risk-report-freshness.test.ts tests/server/risk-report-floating.test.ts tests/server/slices.test.ts
yarn --cwd web -s test src/lib/fundingApplicability.test.ts src/lib/riskSources.test.ts src/panels/RiskPanel.funding.test.tsx
yarn -s typecheck
yarn --cwd web -s typecheck
```

服务重点21例通过；共享模型/页面重点123例通过（后补部分平仓共124例），原RiskPanel11例通过。首次全web2648通过/4失败，均为旧风险fixture未声明已读取的空切片；补可信空证据后riskSources103例通过。全量verify、UI构建及Python由主代理合并后统一运行。

## 产品契约

报告版本仍为2。`collection.fundingEvidence` 提供known、evaluatedAt、maxAgeSeconds=12、positions/slices的observedAt与ageSeconds及reasons。`diagnostics.completedAt`和`sources.<name>[]`记录每次读取的startedAt/completedAt/durationMs/observedAt/result/ageSeconds；无凭据或账户响应原文。最后最多并发重读positions和slices一轮，每源10秒，最终仍检查实际源时间与数量。

`/slices`保留底层position cache的observedAt/stale并支持fresh=1，避免用返回时间伪造持仓新鲜度。UNKNOWN只让受影响来源的资金覆盖成为未知，已证明危险用现有下界机制保留；先前CRITICAL不能凭未知恢复。监控需继续以fundingApplicability=null维护未知期间历史，02负责连续时间/恢复验收。

## 待验收

01保持claimed；未标resolved。主代理需完成全量检查、真实持仓只读复核并更新运行版本证据；之后推进02。源请求超时后其只读底层请求可仍在结束途中，报告不再等待或重试它，不发任何交易。
