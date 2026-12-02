# 收益归因

用只读脚本把 CrossEx 资金费、Boros 结算、手续费、借款利息与基差拆开；全程不下单、不划转、不写账本。

## 按问题选命令

直接完整运行，不要接 `| head`/`| tail` 等管道，在命令末尾加 `; echo EXIT=$?` 读取真实退出码：

1. **同时查风险 + 近期（24h / 7d）**：
   ```bash
   python3 scripts/risk_report.py --carry ; echo EXIT=$?
   ```
   自动复用同一份风险报告里的精确 Gate + Boros 权益算折权益年化；权益缺失或覆盖不完整时只报绝对收益。

2. **仅问近期短窗口（不查风险）**：直接跑归因脚本，**不跑 `risk_report.py`**：
   ```bash
   yarn -s attribute:carry --equity <精确权益> ; echo EXIT=$?          # 默认 24h + 7d
   yarn -s attribute:carry --hours 24,72,168 --json ; echo EXIT=$?    # 自定义回看窗口
   yarn -s attribute:carry --from 2026-11-01 --to 2026-12-01 --equity <权益> ; echo EXIT=$?
   yarn -s attribute:carry --month 2026-11 --equity <权益> ; echo EXIT=$?
   ```

3. **自然月或完整历史账期归因（如「11 月份收益归因」）**：直接跑 `attribute:period`，**不跑 `risk_report.py`**：
   ```bash
   yarn -s attribute:period --month 2026-11 ; echo EXIT=$?
   yarn -s attribute:period --from 2026-11-01 --to 2026-12-01 ; echo EXIT=$?
   ```
   预计会追问细项或需要二次切片分析时，首跑加 `--dump /tmp/carry-2026-11.json`，后续统计改用 `--from-dump /tmp/carry-2026-11.json` 复用本地快照，避免重复拉取 Gate 分页接口。

## 必须汇报的分项

每个窗口都必须并列完整分项（不得只报扣费后净额、日均和年化）：

- 资金费（含分场所净额）
- Boros 净结算（`attribute:period` 主口径按结算时小时价折算，并对照期末价与现价）
- 毛净收益（资金费 + Boros 结算）
- 交易手续费（保留原始负号）
- 借款利息（保留原始负号）
- 扣除费用后收益，并核对「毛净收益 + 交易手续费 + 借款利息 = 扣除费用后收益」的舍入误差
- 日均收益、折权益年化

使用 `attribute:period` 回答完整账期时，同时讲清三层口径与两个易混项：

- **三层口径**：核心已实现息差 → 策略经济净收益（再计入开平仓基差与调仓换汇/提币费）→ 含 Boros 币本位抵押品涨跌的全口径净值变化；
- **平仓账面实现盈亏**：`TRANSACTION` 中的平仓实现盈亏会由残余持仓 UPNL 反向抵消，不是策略额外利润，跨所现金桥接已单独列出；
- **权益分母**：按期间日均时间加权权益折算年化（与期末权益年化对照），避免月中大额充值拉低效率读数。

## 币种 × 策略拆分口径

- **固定利差（四腿/三腿）**：Boros 结算加上为它对冲的永续资金费；`attribute:carry` 按最近 24h 结算判定当前是否有 Boros 腿，`attribute:period` 按该账期内结算与交易流水逐笔还原仓位（含到期转浮动与已平仓）。
- **浮动利差（两腿）**：`funding-two-leg` 切片的两条永续。同名合约共用时，按 `/api/slices?movements=1` 的入账时间线拆分；若响应缺少 `movements`（顶部打 ⚠），先按 ⚠ 说明重启服务，别把固定利差为负当业绩结论。
- 没有 Boros 腿的残差或落不到持仓的流水记作「未归类」（没有该策略时表格显示「—」，不是 0）。借款利息为账户级，不分摊到单币种。
- `attribute:carry` 用当前占用初始保证金（CrossEx `initialMargin` + `/api/asset-view` 的 Boros `imUsd`）算折保证金年化；遇到 `--from/--to` 或 `--month` 等过去窗口时，文本打 ⚠（JSON `pastWindow: true`），此时保证金与权益仍为当前快照，年化仅作尺度参考。Boros 保证金读不到时固定利差保证金与年化留空。

## 数据源与异常处理

- **资金费**：CrossEx 账户流水（`listCrossexAccountBook`），`TRANSFER_IN/OUT` 为本金移动已排除。
- **Boros**：读取 `data/boros-ledger-<root>.json` 的 `settlementToken`，已含结算费，**不得二次扣费**；抵押品币价 MTM 假设期间无 Boros 充提且不含利率估值 UPNL。
- **计价**：USDT/USDC 按 1:1；`attribute:carry` 用 Gate 现货最新价（与风险报告略有小数差异正常）；`attribute:period` 按小时收盘价逐笔折算。
- **手续费校验**：成交流水（按 `transactionId` 去重）与账本差 0.5 USD 以上时标 ⚠，此时只报总额，不拿分币费用下结论。
- **退出码**：`0` 正常、`2` 存在风险或覆盖缺口（见输出 ⚠）、`1` 查询或参数失败。
- **Gate 403 白名单阻断**：`attribute:carry` / `attribute:period` 均不可用，改用 `.agents/skills/review-two-leg-carry` 从公开历史重建，并在结论标明「未核实当前持仓」；借款利息只看 `data/interest.json` 账户级累计。
- 不要用单日 Boros 结算给成本定性；报年化时写明分母是权益（月均或期末）、保证金还是名义价值。
