---
name: review-two-leg-carry
description: 已持仓跨结算周期的双腿浮动利差（funding-two-leg）收益复盘：核算实际资金费与开仓预览的差距、拆成利差收窄与名义缩水、判断还值不值得继续持有。刚开仓（未跨周期）复盘成交过程、成本与选择合理性改用 review-open。
---
# 复盘双腿浮动利差的收益

只读：读接口、算数字、出报告。唯一要停手的是 Gate 鉴权失败——那时风险页与账户流水都不可信，把状态写进报告，交给用户处理。

## 跑

```bash
python3 .agents/skills/review-two-leg-carry/collect.py --coin ETH
python3 .agents/skills/review-two-leg-carry/collect.py --deal fi-… --json
```

10–30 秒。退出码 0 全腿覆盖、2 有缺口、1 读不到 deal。

## 步骤

**1. 取数。** 跑上面的命令。完成判据：每条腿占一行，要么有数字，要么记了缺口，二者必居其一。

**2. 补缺口**（只碰被标记的腿）。按分支：

- **Gate 鉴权可用**：用 CrossEx 账户流水的 `FUNDING_FEE`，按 `businessId` 前缀（= positionId）筛腿，按结算时该仓数量占该合约总持仓的比例分摊；脚本的重建值降为平行校验。
- **Gate 403 `Request IP not in whitelist`**：账户流水、持仓、成交全不可读，风险页 `gate.*`／`hedge.*` 全是 UNKNOWN。仓位是否还在只能引用 `/api/slices` 并标「未核实」，同时把这条故障单独报告给用户——它比复盘本身更要紧。
- **Deribit 503 或 Lighter 异常**：稍后重跑；仍失败就把 UNKNOWN 连同腿名和时段写进报告。
- **开仓不足一个结算周期**：pending，脚本已按此处理，不是缺口。

完成判据：没有任何一条腿既没有数字又没有说明。

**3. 校验。** 与上一份 `docs/review/*-FUNDING-REVIEW-*.md` 里从账户流水得到的数字对齐同一检查点，净额误差 ≤3% 才继续往下写。超过 3% 先查四件事：价格来源、时区、方向符号、场所单位。

完成判据：报出误差百分比，或写明没有可比的检查点。

**4. 归因。** 预期 × 持有天数 − 名义缩水 − 利差收窄 = 实际到手。三项相加必须等于实际值（这是自查算术的地方），再给逐日净资金费表定位转折日。

完成判据：三项相加与实际值对平。

**5. 出报告。** 结构固定八节：结论 / 对象 / 预期 vs 实际 / 归因 / 逐日 / 当前利差与继续持有的算术 / 未建模成本＋局限 / 建议。存入 `docs/review/<COIN>-FUNDING-REVIEW-<YYYY-MM-DD>.zh-CN.md`。

完成判据：八节齐，每个数字带来源与 as-of 时间。

## 口径（脚本里没有的部分）

- **预期**只取 intents 预览的 `content.amounts.daily`：30 天已结算资金费的均值 × 开仓中间价名义，名义不随价格变。它是利率上限的参考，不是承诺。
- **净额** = 已实现资金费 + 开仓价差 − 开仓费 − 平仓费（taker × 两腿 × 当前名义，未计盘口深度）。
- **借款利息**是账户级（`data/interest.json`），单列，不进净额。
- 年化说明是折名义还是折权益，两者差一个杠杆倍数。
- 双腿对冲下价格 P&L 只剩开仓价差；价格下跌的真实伤害是名义缩水，让 U 计的日资金费同比例变小。

## 当前要不要继续拿

24h / 72h / 7d 利差 APR 与入场时的 30 天均值并列。平仓费现在付和以后付基本相同，所以结论只取决于未来利差能否覆盖；给出「剩余成本 ÷ 当前日收益 = 还要多少天」。

## 陷阱

- `docs/review/` 在 `.gitignore` 里，报告只留本地。
- `/api/deals` 的 `mode: DONE` 只表示开仓结束，与是否已平仓无关。
- `purposeContext`、`reportJson` 是 JSON 字符串，需要 `json.loads`。
- `aFilled = 0` 的 deal（stopped）不是仓位，脚本已过滤。
- 口径的唯一出处在 `collect.py`：场所差异（结算周期、Lighter 的无符号每小时百分比、Deribit 的 `interest_1h`）都编码在那里，改口径就改脚本；`funding_sources.py` 会优先读取本地已核验且无缺口的 `data/funding-history.sqlite`（1h 场所滞后 ≤2h、8h 场所 ≤9h），不可用时回退实时交易所接口（遇传输异常时再降级读取更早的本地快照）。
