Type: task
Status: resolved

# 06：deal 弹窗——入场价差展示与修改下限

**What to build：** 带下限的 deal 在弹窗中显示当前入场价差、下限、暂停原因，以及成交后的实际入场价差；用户可随时修改下限。

**Blocked by：** 03

**Status：** resolved

规格：`../spec.md`（「行为」「入口与展示」两节）。

## 要点

- 修改下限是意图编辑：路由只写 pair 行并 `engine.wake()`，同重新挂价；没有「关闭保护」开关。
- 实际入场价差用两腿平均成交价计算，作为 `report_json` 的纯投影字段，同时在 `GET /api/deals` 中可读。
- 当前入场价差来自引擎最近一次读取（如需要，从 tick 的 idle 原因或观测中透出，不新增写入者）。
- 暂停原因同时显示在 deal 行上。下限为 null 的 deal 不显示这一块。

## 验收标准

- [x] 弹窗显示当前价差、下限、暂停原因；成交后显示实际入场价差。
- [x] 修改下限后引擎下一 tick 按新下限判断（服务端测试用 `app.inject()`）。
- [x] 非法下限被拒。
- [x] 下限为 null 的 deal 不显示该区块。
- [x] `yarn verify` 与 `yarn --cwd web build` 通过。

## Comments

- 2026-11-08：06 已认领；采用用户批准的离线引擎、app.inject 与 UI 交互测试边界，根节点执行整合验证。

## Answer

引擎在读完本 tick 所需精确数量报价后记录只读内存快照，API 不追加 venue 读取；重启、缺失报价和换阶段保持 UNKNOWN 或清除旧暂停。CONVERTING 直接使用 04 的最终 clip。暂停取实际 guard 决策，已有成交优先对冲时不误报价差暂停。完成报告从两腿数量加权平均成交价、以 B 对冲价作分母纯投影 actualEntrySpreadBp。

新增 signed decimal floor 意图编辑路由，0 有效，null/非法值拒绝，任意阶段可编辑并 wake。弹窗显示当前/下限/暂停/实际价差；null 下限隐藏整块；receipt deal 行与摘要同步显示 maker/taker 暂停。

验证：整合 04/05 后七文件 180 离线引擎/服务端测试通过；UI 聚焦交互覆盖 null/0/UNKNOWN/actual/编辑/两阶段暂停；根与 web 类型检查、文件预算和生产 UI build 通过。完整 yarn verify 留主整合执行后勾选最后验收项。证据 /tmp/06-focused-merged.log、/tmp/06-green-7.log、/tmp/06-typecheck-merged.log、/tmp/06-web-typecheck-final.log、/tmp/06-web-build.log、/tmp/06-size-merged.log。

## Comments — 最终集成验收（2026-11-08）

已在集成分支完成全量验收：`yarn verify` 通过（234 个后端文件、4135 测试通过、8 跳过；143 个前端文件、2679 测试通过），`yarn --cwd web build` 通过。三项 Spec 问题、两项维护建议及两处迁移配套问题均由 `e07f621` 修复并复查通过。最终证据与关闭记录见 `../validation.md`；未执行 live 测试、未推送。
