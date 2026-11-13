Type: task
Status: ready-for-agent

# 04：preview 默认下限改用中位数，并在页面显示

**What to build：** 资金费 preview 的默认入场下限变为 `max(preview, 7 天中位数) − 5bp`。preview 页面显示 preview 价差、中位数和下限：preview ≥ 中位数为绿色，否则红色，没有中位数时灰色"无中位数"。

**Blocked by：** 01

**Status：** ready-for-agent

规格：`../spec.md`。

- [ ] 有中位数时，默认下限 = `max(preview, 中位数) − 5bp`；无中位数时 = `preview − 5bp`，与当前行为一致。
- [ ] 手填下限照旧覆盖默认值。确认后写入 deal 的下限，就是页面上显示的那个值。
- [ ] preview 响应带上中位数（或"无中位数"）和覆盖状态。
- [ ] 页面颜色符合规则，相等算绿色。回退时显示灰色"无中位数"。
- [ ] boros-strategy 两腿入口的默认下限不变（有回归测试）。
- [ ] 中位数查询失败时按"无中位数"回退，不阻断 preview。
- [ ] 测试覆盖三种情况：preview 高于中位数、低于中位数、无中位数，分别检查下限和颜色。
