Type: task
Status: claimed

# 06：deal 弹窗——入场价差展示与修改下限

**What to build：** 带下限的 deal 在弹窗中显示当前入场价差、下限、暂停原因，以及成交后的实际入场价差；用户可随时修改下限。

**Blocked by：** 03

**Status：** claimed

规格：`../spec.md`（「行为」「入口与展示」两节）。

## 要点

- 修改下限是意图编辑：路由只写 pair 行并 `engine.wake()`，同重新挂价；没有「关闭保护」开关。
- 实际入场价差用两腿平均成交价计算，作为 `report_json` 的纯投影字段，同时在 `GET /api/deals` 中可读。
- 当前入场价差来自引擎最近一次读取（如需要，从 tick 的 idle 原因或观测中透出，不新增写入者）。
- 暂停原因同时显示在 deal 行上。下限为 null 的 deal 不显示这一块。

## 验收标准

- [ ] 弹窗显示当前价差、下限、暂停原因；成交后显示实际入场价差。
- [ ] 修改下限后引擎下一 tick 按新下限判断（服务端测试用 `app.inject()`）。
- [ ] 非法下限被拒。
- [ ] 下限为 null 的 deal 不显示该区块。
- [ ] `yarn verify` 与 `yarn --cwd web build` 通过。

## Comments

- 2026-11-08：06 已认领；采用用户批准的离线引擎、app.inject 与 UI 交互测试边界，根节点执行整合验证。
