---
name: review-open
description: 只读复盘刚通过 Funding 页面新建（或近期开立）的双腿浮动利差（funding-two-leg）开仓：逐 tick 成交过程、发现延迟与滑点、手续费与跨所基差成本、标的与组合选择合理性。用于「开仓复盘 / 刚开的仓 / 交易过程和成本是否符合预期」；已跨结算周期的资金费盈亏归因改用 review-two-leg-carry。
---
# 复盘双腿浮动利差开仓

只读：一次运行采集接口、观测日志、本地资金费/盘口库与风险报告，再出结论。绝不下单、撤单或改配置。

## 跑

从项目根目录运行（末尾加 `; echo EXIT=$?` 读取真实退出码）：

```bash
python3 .agents/skills/review-open/collect_open.py --latest --coin DOGE ; echo EXIT=$?
python3 .agents/skills/review-open/collect_open.py --deal fi-… ; echo EXIT=$?
python3 .agents/skills/review-open/collect_open.py --deal fi-… --json ; echo EXIT=$?
```

约 10–15 秒。退出码 `0` 全证据覆盖、`2` 有缺口（仍输出可用数据）、`1` 读不到 deal 或终端。

## 步骤

**1. 取数。** 运行 `collect_open.py`。如需顺便核对近期账户级借款利息与已实现 carry，再补跑：

```bash
yarn -s attribute:carry --hours 24,168 ; echo EXIT=$?
```

完成判据：拿到目标 `deal` / `intent`、`timings`、`cost` 与 `risk` 快照，或明确记录失败项。

**2. 核对缺口。** 逐条处理输出里的 `GAPS`：

- **`/api/trades` 未命中**：说明成交已滑出最近 50 笔成交窗口；保留「费用按 intent 费率推算」标注，不冒充交易所明细。
- **观测日志缺失**：只报成交级指标与 `orders` 时间戳，不编造 tick 与发现延迟。
- **资金费或盘口库缺口**：标注缺失窗口为 UNKNOWN；`risk_report` 失败时注明组合缓冲未核实。

完成判据：每一项缺口都有说明，未用猜测值填充。

**3. 出复盘。** 固定四段 + 局限与建议：

1. **核心结论表**：交易过程 / 交易成本 / 交易选择 三行判定与核心数字。
2. **交易过程与延迟**：关键 tick 时间轴、杠杆准备耗时、发现延迟、单腿敞口、422 撤单竞争、与同 pair 历史开仓对比。
3. **成本对照与跨所基差**：实际手续费与入口价差 vs 预览 / floor、常态跨所 mid 基差、双 Taker vs Maker 退出往返成本与多情景回本天数。
4. **单笔标的 vs 组合时机**：区分「该 pair 排名与 90 天结构稳定性」和「Gate IM 覆盖缓冲、借款利息、单币种/单所集中度」。

完成判据：四段齐备，数字带出处与观测时间。

**4. 按需归档。** 仅当用户要求保存时，存入 `docs/review/<COIN>-OPEN-REVIEW-<YYYY-MM-DD>.zh-CN.md`（使用仓内相对路径，受 `.gitignore` 忽略）。

## 口径与陷阱

- **预览 `normalOneTime` 口径**（`src/core/funding/scenario.ts`）：各腿滑点相对**本所 mid** 计算（Maker 挂在 mid 内侧记 `0`），不含两所常态 mid 基差；高基差 pair 若入场未吃到基差且双 Taker 平仓，实际往返成本会高于预览，平仓应优先走 Maker。
- **entry floor 默认公式**（`src/server/funding/entry-floor.ts`）：`max(当前价差, 历史中位数) - max(2 bp, 3 × 对冲腿最小跳动)`；它只能在成交前撤单，挡不住挂单瞬间被扫穿的逆向选择。
- **观测日志哈希**（`src/engine/observation.ts`）：`obs-*.jsonl` 的 `deal`/`client`/`order` 使用单次进程随机盐 SHA-256（`base64url`），不能用明文 `fi-…` 直接 grep；`collect_open.py` 已按时间窗 + `market` + `registered` 数量自动定位。
- **保证金缓冲线**（`scripts/risk-monitor-rules.json`）：`gate.im_coverage < 1.15` 触发 WARNING、`< 1.10` 触发 CRITICAL；`risk_report.py` 退出码 `2` 表示存在 WARNING/缺口，stdout 仍是有效报告。
