Type: task
Status: resolved

# 04：preview 默认下限改用中位数，并在页面显示

**What to build：** 资金费 preview 的默认入场下限变为 `max(preview, 7 天中位数) − 5bp`。preview 页面显示 preview 价差、中位数和下限：preview ≥ 中位数为绿色，否则红色，没有中位数时灰色"无中位数"。

**Blocked by：** 01

**Status：** resolved

规格：`../spec.md`。

- [x] 有中位数时，默认下限 = `max(preview, 中位数) − 5bp`；无中位数时 = `preview − 5bp`，与当前行为一致。
- [x] 手填下限照旧覆盖默认值。确认后写入 deal 的下限，就是页面上显示的那个值。
- [x] preview 响应带上中位数（或"无中位数"）和覆盖状态。
- [x] 页面颜色符合规则，相等算绿色。回退时显示灰色"无中位数"。
- [x] boros-strategy 两腿入口的默认下限不变（有回归测试）。
- [x] 中位数查询失败时按"无中位数"回退，不阻断 preview。
- [x] 测试覆盖三种情况：preview 高于中位数、低于中位数、无中位数，分别检查下限和颜色。

## Answer

- 数据流：preview 收集证据时读取 maker 和 hedge 两家交易所的一周样本（按币对和分钟缓存，同一分钟内重复 preview 或 accept 不再读库）。随后 `contentOf` 按取整后的数量算中位数，默认下限 = `max(preview, 中位数) − 5bp`。
- preview 内容新增 `entryMedian` 字段：有中位数时返回 `known`（中位数加覆盖率），否则返回 `none`，原因是 `short-history`、`low-coverage` 或 `unavailable`（2026-11-14 起改为：`known` 带有效分钟数 `minutes`，`none` 的原因为 `few-samples`（不足 1440 分钟）或 `unavailable`）（没有样本库、读取失败，或数量算不出价差）。它和 `entrySpreadBp` 一样是行情估计值，不算订单条款，所以 accept 时中位数变了也不会拒绝；下限在 preview 时已写进请求。测试覆盖了 preview 和 accept 跨过整分钟的情况。
- 性能：一周约 2 万行在交易循环所在的线程上计算。纯精确运算要约 100 ms，现在先用浮点数排序，只对中间的 1～2 分钟按 preview 自己的 `walk` 和 `entrySpreadBp` 精确重算，结果仍是精确价差，耗时 3～5 ms。读库约 50 ms，同一币对同一分钟只读一次。
- 页面：显示 7 日中位数，或灰色"无中位数"。入场价差 ≥ 中位数显示绿色（`text-positive`），否则红色（`text-negative`），没有中位数时灰色。资金费下单表单的下限提示改为新的文案键；boros 入口仍用原来的提示和 `preview − 5`，由现有的 PairTicket 回归测试保护。
- `yarn verify` 通过：后端 4288 个测试，前端 2731 个测试；`yarn --cwd web build` 通过。

## Comments

- 2026-11-14：Answer 里写的 `text-positive` / `text-negative` 在 `web/tailwind.config.cjs` 里从来没有定义过（配色只有 `grass`/`guava`/`gold`/`info` 等），Tailwind 会静默丢掉未知工具类，所以"价差绿/红"实际一直没渲染出来，页面上是继承的普通颜色。同时用户要求（b9bad7c）把着色规则从"与中位数比较"改为按价差正负：正值（有利）绿、负值（不利）红、0 普通色，中位数只显示不参与着色。现在用 `text-grass` / `text-guava`，规则见 `../spec.md` 的"展示"一节。`web/src/panels/RiskPanel.tsx:11` 仍用着这两个不存在的类，属同一类遗留问题，未在本次处理。
