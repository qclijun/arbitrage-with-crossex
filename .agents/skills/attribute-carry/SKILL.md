---
name: attribute-carry
description: 只读归因全账户收益：拆分 CrossEx 资金费、Boros 结算、手续费、借款利息与开平仓基差，计算日均与折权益/保证金年化。用于「赚不赚钱」「近期 24h/7d 盈亏」「上周/某月/指定账期账户收益归因」。单笔浮动利差仓位的开仓复盘用 review-open，跨周期收益复盘用 review-two-leg-carry。
---

# 账户收益归因

只读拆分全账户 CrossEx 资金费、Boros 结算、手续费、借款利息与开平仓基差；全程不下单、不划转、不写账本。

## 步骤 1：按窗口选命令并执行

- **完整历史账期（自然月、自然周/上周、自定义起止）**：直接跑 `attribute:period`（不跑 `risk_report.py`）：

  ```bash
  yarn -s attribute:period --month 2026-11 ; echo EXIT=$?
  yarn -s attribute:period --from 2026-11-30 --to 2026-12-07 ; echo EXIT=$?
  ```

  - **时间与区间契约**：`--from`/`--to` 与 `--month` 均按**台北时间（`+08:00`）**解析，支持 `YYYY-MM-DD` 或 `YYYY-MM-DDTHH:MM[:SS]`；窗口为**左开右闭 `(from, to]`**。查自然周（周一至周日）传上周一与本周一日期（例：周一查上周传 `--from 2026-11-30 --to 2026-12-07`），自然月传当月 1 日与次月 1 日。参数细节可运行 `yarn -s attribute:period --help` 自查。
  - **快照复用**：预计会追问细项或做二次切片时，首跑加 `--dump <会话临时目录>/carry-<账期>.json`（存放在当前会话临时/scratch 目录，避免写 `/tmp` 或仓库目录），后续改用 `--from-dump <同一路径>` 复用快照，避免重复拉取 Gate 分页接口。

- **近期短窗口（默认 24h + 7d 或自定义回看小时）**：直接跑 `attribute:carry`（不跑 `risk_report.py`）：

  ```bash
  yarn -s attribute:carry --equity <精确权益> ; echo EXIT=$?
  yarn -s attribute:carry --hours 24,72,168 --json ; echo EXIT=$?
  ```

  （若需**同时**查持仓风险与近期 24h/7d 收益，改按 `check-risk` 跑 `python3 scripts/risk_report.py --carry ; echo EXIT=$?`，自动复用精确 Gate + Boros 权益；权益缺失或覆盖不完整时只报绝对收益。参数细节可运行 `yarn -s attribute:carry --help` 自查。）

- **执行方式**：直接完整运行并在末尾加 `; echo EXIT=$?` 读取真实退出码，避免接 `| head`/`| tail` 等管道吞掉退出码。

**完成判据**：命令返回真实退出码（`0` 正常、`2` 存在风险或覆盖缺口并附 `⚠`，`1` 查询或参数失败不得据以出结论）；历史账期已核对起止时间与台北口径一致。

## 步骤 2：按口径汇报

每个窗口并列完整分项（不省略原始负号与过程项）：

- 资金费（含分场所净额）
- Boros 净结算（`attribute:period` 主口径按结算时小时价折算，并对照期末价与现价）
- 毛净收益（资金费 + Boros 结算）
- 交易手续费（保留原始负号）
- 借款利息（保留原始负号）
- 扣费后净收益，并核对「毛净收益 + 交易手续费 + 借款利息 = 扣费后净收益」的舍入误差
- 日均收益、折权益年化（写明分母是期均权益、期末权益、保证金还是名义价值）

使用 `attribute:period` 回答完整账期时，同时讲清三层口径与两个易混项：

- **三层口径**：核心已实现息差 → 策略经济净收益（再计入开平仓基差与调仓换汇/提币费）→ 含 Boros 币本位抵押品涨跌的全口径净值变化；
- **平仓账面实现盈亏**：`TRANSACTION` 中的平仓实现盈亏会由残余持仓 UPNL 反向抵消，不是策略额外利润，跨所现金桥接已单独列出；
- **权益分母**：按期间日均时间加权权益折算年化（并与期末权益年化对照），避免期中大额充值拉低效率读数。
- **口语窗口说明**：用户问「上周」等口语窗口时，在开头显式写明按台北自然周（周一至周日）起止时间。

**完成判据**：上述每一项都有数值或明确标出缺失/缺口；三层口径与算术校验对平。

## 币种 × 策略拆分口径

- **固定利差（四腿/三腿）**：Boros 结算加上为它对冲的永续资金费；`attribute:carry` 按最近 24h 结算判定当前是否有 Boros 腿，`attribute:period` 按该账期内结算与交易流水逐笔还原仓位（含到期转浮动与已平仓）。
- **浮动利差（两腿）**：`funding-two-leg` 切片的两条永续。同名合约共用时，按 `/api/slices?movements=1` 的入账时间线拆分；若响应缺少 `movements`（顶部打 `⚠`），先按 `⚠` 说明重启服务，别把固定利差为负当业绩结论。
- 没有 Boros 腿的残差或落不到持仓的流水记作「未归类」（没有该策略时表格显示「—」，不是 0）。借款利息为账户级，不分摊到单币种。
- `attribute:carry` 用当前占用初始保证金（CrossEx `initialMargin` + `/api/asset-view` 的 Boros `imUsd`）算折保证金年化；遇到 `--from/--to` 或 `--month` 等过去窗口时，文本打 `⚠`（JSON `pastWindow: true`），此时保证金与权益仍为当前快照，年化仅作尺度参考。Boros 保证金读不到时固定利差保证金与年化留空。

## 数据源与异常处理

- **资金费**：CrossEx 账户流水（`listCrossexAccountBook`），`TRANSFER_IN/OUT` 为本金移动已排除。
- **Boros**：读取 `data/boros-ledger-<root>.json` 的 `settlementToken`，已含结算费，**不得二次扣费**；抵押品币价 MTM 假设期间无 Boros 充提且不含利率估值 UPNL。
- **计价**：USDT/USDC 按 1:1；`attribute:carry` 用 Gate 现货最新价（与风险报告略有小数差异正常）；`attribute:period` 按小时收盘价逐笔折算。
- **手续费校验**：成交流水（按 `transactionId` 去重）与账本差 0.5 USD 以上时标 `⚠`，此时只报总额，不拿分币费用下结论。
- **退出码**：`0` 正常、`2` 存在风险或覆盖缺口（见输出 `⚠`）、`1` 查询或参数失败。
- **Gate 403 白名单阻断**：`attribute:carry` / `attribute:period` 均不可用，改用 `.agents/skills/review-two-leg-carry` 从公开历史重建，并在结论标明「未核实当前持仓」；借款利息只看 `data/interest.json` 账户级累计。
- 不要用单日 Boros 结算给成本定性；报年化时写明分母是权益（月均或期末）、保证金还是名义价值。
