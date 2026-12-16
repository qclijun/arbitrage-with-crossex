# 收益页：逐日盈亏拆解与三层汇总

Status: ready-for-agent
Label: ready-for-agent

## Problem Statement

交易者要回答「每天赚多少、拆在哪」时，只能在代理会话里临时运行 CLI 归因（`attribute:period`），终端里没有对应视图。逐日拆解（资金费、Boros 结算、手续费、借款利息谁拖累了哪一天）要靠人工读报告，调仓日手续费吃掉利润这类结论无法一眼看见。30 天冷采集约 61 秒，每次打开都重复拉取 Gate 分页接口，既慢又消耗限额。全口径数字还随采集时刻的现价与当前持仓漂移，同一区间两次打开可能对不上账。

## Solution

在终端新增只读「收益 / PnL」页：柱状图按日堆叠核心分量（资金费、Boros 结算、手续费、借款利息），菱形标记每日净值；支持近7日、近30日（完整台北自然日）与最长 31 天的自定义范围；配套逐日数据表与点击下钻（分场所、固定/浮动拆分）。页顶汇总两层：核心已实现息差，与计入开平仓基差、换汇/内部桥接费的策略经济净收益。已完结且无缺口的天数按天永久缓存：重复打开秒开且读数稳定。

## User Stories

1. As a trader, I want a PnL tab in the terminal, so that I can see daily profit without leaving the terminal or running a CLI.
2. As a trader, I want each day's net shown as a marker over its stacked components, so that I can see both the result and what drove it at once.
3. As a trader, I want funding, Boros settlement, trading fees and interest as separate stacks, so that I can tell a fee-heavy rebalancing day from a spread-reversal day.
4. As a trader, I want positive and negative components stacked on opposite sides of zero, so that the net is visually honest.
5. As a trader, I want the last 7 completed days with one click, so that a week review needs no date picking.
6. As a trader, I want the last 30 completed days with one click, so that a month review is equally quick.
7. As a trader, I want presets to mean complete Taipei calendar days, so that yesterday is never a half-counted partial day.
8. As a trader, I want an optional today-so-far bar, clearly labelled partial and excluded from preset totals, so that intraday information never contaminates completed-day figures.
9. As a trader, I want custom start and end dates up to 31 days, so that I can inspect a specific episode like one rebalance week.
10. As a trader, I want an over-long or inverted custom range rejected with a plain message, so that I learn the limit instead of watching a multi-minute load.
11. As a trader, I want the range in the URL, so that refresh, sharing and revisiting keep the exact view.
12. As a trader, I want an invalid URL range to fall back to the 7-day preset with a visible notice, so that a stale link never shows a blank page.
13. As a trader, I want a visible elapsed timer on first load, so that a 60-second cold fetch reads as progress, not a hang.
14. As a trader, I want completed days cached permanently per day, so that reopening a range is instant and its numbers never drift.
15. As a trader, I want a manual refresh that forces recollection, so that I can correct a day if the venue ever restates a ledger row.
16. As a trader, I want every date labelled Taipei time, so that the day boundaries match my settlement mental model wherever the browser runs.
17. As a trader, I want a data-table twin of the chart with a totals row, so that exact figures are readable and copyable without hovering.
18. As a trader, I want clicking a day (chart or table row) to open its drill-down with selection kept in sync, so that chart, table and detail always refer to the same day.
19. As a trader, I want per-venue funding and fee splits in the drill-down, so that I can see which venue's fee or funding caused a bad day.
20. As a trader, I want fixed and floating strategy nets per day, so that I can judge each strategy's contribution separately from account-level interest.
21. As a trader, I want Boros settlement split by pool in the drill-down, so that fixed-leg cost is visible without the CLI.
22. As a trader, I want the two-layer totals at the top, so that core carry and economic net are both answerable without computing anything.
23. As a trader, I want coverage gaps shown in a banner verbatim, so that missing data is never mistaken for zero profit.
24. As a trader, I want a genuinely quiet day rendered as zero when coverage is complete, so that flat days are distinguishable from missing days.
25. As a trader, I want the as-of time of the data displayed, so that I know how fresh a cached view is.
26. As a trader, I want the hidden tab to cost no polling, so that opening PnL adds no background load to the terminal.
27. As a trader, I want chart values also reachable as table text, so that the page works with keyboard and screen readers.
28. As a trader, I want Chinese and English labels, so that the page matches the rest of the terminal.
29. As a trader, I want amounts in USD with two decimals and plain minus signs, so that figures match the CLI reports I already read.

## Implementation Decisions

- 新增只读顶级页签（次级组、Fees 之后）；沿用现有挂载隐藏与查询机制，不轮询，手动刷新。
- 两层口径：核心已实现息差 = 资金费 + Boros 结算（结算时小时价）+ 手续费 + 借款利息；策略经济净收益再加开平仓基差、换汇价差与内部桥接费。全口径（Boros 抵押品币价涨跌）、现价诊断字段、权益与折年化不进页面与接口；CLI 行为不变。
- 时间语义：内部区间左开右闭；预设为以昨日为末尾的最近 7/30 个完整台北自然日；自定义为台北整日闭区间、含首尾共至多 31 天；选到今日自动含部分日并单独标注。全部日期按 Asia/Taipei 解释。
- 接口契约：只读归因接口接受 `from`/`to`（台北日期）与可选强制重拉参数；服务端负责换算为区间秒并截断到观测时刻；校验失败（格式、逆序、超限、未来日期）走现有错误信封。响应含区间、观测时刻、完整性标记、缺口原文、两层合计与逐日行（四分量、分场所、固定/浮动、Boros 分池、经济层分项、部分日标记）；不返回原始流水或账本行。
- 采集层从 CLI 抽为共用模块，CLI 与服务端共用同一采集与纯计算核心；slice 时间线的读取改为注入（CLI 走回环请求、服务端走内部注入调用），避免服务端自环。
- 逐日切分与区间直算共用同一纯计算核心；验收口径为同一快照下逐日四分量与经济层之和与区间总账对平（内部转账配对若跨午夜，按天组装可能有每次至多 5 USD 的分类差，须在结果中如实呈现而不静默修正）。
- 缓存为按天聚合文件（运行数据目录、仅所有者可读）：某日完结满 1 小时宽限且无缺口、非部分、未截断时永久定版，此后只读组装；宽限内与今日走短 TTL 不落盘；有缺口的天永不永久化。强制重拉绕过并覆盖。同一区间并发请求由现有缓存机制合并。
- 图表为手写 SVG（不新增图表库）：正负分开堆叠、零线加粗、颜色按分量编码现有语义色、净值菱形标记、部分日降透明度加虚线边框；hover 提示、点击选中；表格为同等信息的可读回退。
- 下钻为图下方内联面板（非弹窗），显示当日分场所资金费/手续费、固定/浮动净额、Boros 分池、剔除转账笔数与当日经济净；图、表、下钻选中态一致。
- 缺失与真实零严格区分：有缺口显示横幅与原文、不渲染为零；覆盖完整且无活动的日渲染为零。
- 界面文案中英双语；金额 USD 两位小数、负号直写。

## Testing Decisions

- 最高测试接缝为服务端只读归因接口：以注入的假采集器喂入夹具快照，经现有服务测试的注入调用方式断言外部行为——参数校验与 31 天上限、缺口透传、按天永久化条件（宽限内外、有无缺口）、强制重拉覆盖、响应数值与区间总账一致。沿用现有 server 路由测试范式（真实 HTTP 封堵）。
- 纯计算接缝验证切分不变量：同一夹具快照下逐日核心分量与经济层求和等于区间直算的对应合计，沿用现有归因单元测试的夹具风格；不测内部实现细节。
- 前端接缝经现有面板测试范式验证外部行为：堆叠与净值标记渲染、预设切换改写 URL 参数、非法 URL 回落提示、部分日标记、缺口横幅原文、下钻与选中同步、表格合计行。
- 验证按范围执行：快速类型/预算检查 + 定向单元与面板测试 + 前端类型检查；不跑实盘测试。

## Out of Scope

- 全口径净值变化（Boros 抵押品币价涨跌）、现价折算的诊断字段、权益与年化——页面与接口 v1 不算，CLI 保留。
- 币种 × 策略矩阵、CSV 导出、任意大于 31 天的长区间（用 CLI 离线生成）。
- 口径切换器、三层同图切换；引入第三方图表库。
- 实时轮询、自动刷新与盈亏告警；对账本的任何写入或修正。

## Further Notes

- 30 天冷采集实测约 61 秒（2026-12-16），是长加载提示与按天永久缓存的直接动因；按天文件约 1–2 KB/日，年增长约 0.5 MB，永久保存无空间压力。
- 逐日聚合在完结且本地 Boros 账本同步后为定值（账本行只追加、小时价收盘后不变），1 小时宽限覆盖同步滞后；强制重拉是交易所更正账本时的纠错路径。
- 动机样例（2026-12-11 至 12-15 台北时间）：核心已实现息差合计 +7.16 USD（资金费 +54.42、Boros −1.26、手续费 −38.52、利息 −7.47），亏损日主因是调仓日手续费；同区间全口径为 +2.15 USD，差异主要来自抵押品币价下跌——此差异正是 v1 不展示全口径的原因，CLI 仍可查。
- 页面/API 与 CLI 的刻意差异仅限于排除字段；核心与经济两层在同一快照下必须与 CLI 一致，差异须以缺口形式明示而非静默。
- slice 时间线不可用时固定/浮动拆分可能误分类（核心分量不受影响），以横幅告警呈现，不下策略结论。
