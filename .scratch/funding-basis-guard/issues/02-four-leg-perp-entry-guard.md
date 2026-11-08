Type: task
Status: resolved

# 02：四腿永续对冲 deal 的入场价差保护（v2）

**What to build：** 把 01 的入场价差保护扩展到四腿流程里的永续对冲 deal（`pricePolicy: 'best'` 的 maker+对冲 deal），使它在入场价差低于下限时同样暂停挂单。

**Blocked by：** 03, 04, 05, 06

**Status：** ready-for-agent

## 背景

- 01 的 v1 只覆盖资金费机会页新建的两腿 deal（grilling Q7 定案）。引擎判断逻辑是共用的，v2 主要补四腿流程的入口：下限的默认值、确认与修改方式。
- 四腿/Boros 归属由 deal 的 `purpose` 和切片判断，不看报价方式（见 `docs/agents/architecture.md`）。

## 验收标准

- [x] 已按定稿的 v1 规格补充以下实施范围与验收标准。

## 2026-11-08 实施补充（沿用 v1）

用户授权继续实现 02；03–06 已 resolved。保护仅新增到 `purpose: boros-strategy` 的两腿 maker 永续开仓入口，包含四腿预填后手动固定 maker 价格的形态；归属不能只靠 best 报价方式判断。普通交易票据、纯 taker、单腿与平仓不扩展。已有 deal 保持原下限值。

沿用 v1 稳定币平价约定，USD/USDT/USDC 之间不因 quote 不同判 UNKNOWN；非稳定币计价或价格单位未证实可比才 UNKNOWN。

### 入口与确认

- 沿用 v1 公式、默认减 10 bp 的共享常量与有符号小数解析器。maker 用确认的意图价格；对冲用同一预览数量的完整深度加权吃单价。
- 显示「入场价差」「入场价差下限 (bp)」，允许编辑；未知、参考价回退或深度外推不能伪装成有效入场价差或默认下限。未知时显示 UNKNOWN，默认保持缺失；用户明确提供有效下限后可建单并由引擎 fail closed。
- 下限必须随确认请求写入 pair；确认控制绑定该下限，编辑后不能沿用旧确认。默认值属于本次意图；自动报价刷新不能改写已经确认/待重试的下限或幂等 ID。真实用户编辑或新一阶段可重新取默认。
- 普通 deals API 没有资金费预览哈希，沿用现有 finalized preview + intentKey/幂等 ID 协议绑定下限，不另造资金费 admission 流程。服务端对适用的 Boros 两腿 maker 新建请求校验下限必填且有效，缺失/null/非法在任何 venue mutation 前拒绝；重放已有 ID 仍保持既有幂等行为。
- 下限已低于当前价差时正常建单；当前价差低于下限或盘口未知时也允许明确确认有效下限的请求建单，提示暂停起步。复用既有引擎与 deal 弹窗，不新增状态或写入者。

### 补充验收标准

- [x] 四腿 maker 默认价差与减 10 bp 下限正确，支持 BUY/SELL maker 与固定价格，用户可编辑且 0/负数有效。
- [x] 浅盘口外推/参考价/缺失报价显示 UNKNOWN，不生成虚假默认；有效手填下限可确认并安全暂停。
- [x] 下限透传到真实 deal pair；适用 API 请求缺失/null/非法下限被拒，合法规范化；幂等重放维持原 deal。
- [x] 自动报价刷新与丢响应重试保持已确认的下限和 ID；手改下限使旧确认失效。
- [x] 只覆盖声明为 Boros 策略的两腿 maker，普通 maker、纯 taker、单腿、平仓不受影响。
- [x] 复用引擎 OPENING/CONVERTING、对冲优先与 deal 弹窗展示/修改，并有离线端到端证据。
- [x] 离线 unit/server/web 测试、`yarn verify` 和 `yarn --cwd web build` 通过；完成双轴审查。

## Comments

- 2026-11-08：ticket_02 在 `ticket/funding-basis-guard-02`（基线 `283f89f`）认领实现，覆盖 UI、请求映射、API 兜底与离线验证。

## Answer

- 已实现 Boros 两腿 maker 的可靠同数量 VWAP 入场价差与共享减 10 bp 默认下限。按 best/touch/fixed 意图取价；AssetCard 带 Boros 但无四腿标记的 touch 入口也保留原报价政策。USD/USDT/USDC 沿用平价；合约乘数仅规范化数量，不乱缩放价格。
- 下限与用户意图、长按确认及 pending ID 绑定；自动刷新、丢响应和重挂载保留已确认下限/ID，真实编辑取消旧长按。服务端在 venue mutation 前验证并规范化必填下限，先保持已有 ID 的重放行为。
- focused server/engine 109 tests、UI 相关套件与 root/web typecheck、文件预算检查通过。UI 15 个新增用例包含 BUY/SELL、固定价、UNKNOWN、0/负数、稳定币、重试/编辑与 AssetCard touch 形态；复用 API + fake engine 证明未知盘口建单暂停、CONVERTING 暂停、修改下限后完成并报告实际价差。
- 未修改引擎保护与重挂节流；迁移受保护 maker fixtures 时明确验证撤旧单后等待 60 秒，并保留普通 manual 未保护 re-peg 的立即重挂回归。全量 verify、web build 和双轴审查由集成分支最后完成。证据日志 `/tmp/ticket02-*.log`；交接 `/tmp/funding-basis-guard-02-handoff.md`。

- 2026-11-08：`ticket/funding-basis-guard-02-review-fixes` 认领唯一 P2 审查修复，处理较新下限成功后旧 uncertain intent 被下一阶段恢复的问题；TDD 验证阶段切换、重挂载与旧记录兼容。

- 审查修复结论：唯一 P2 已由阶段确认键与同票 superseded recovery 规则关闭；未解决重试保留 ID/下限，跨票隔离及旧记录兼容通过。详细证据见 [02 审查修复结论](../review-resolution-02.md)。


## Comments — 最终集成验收（2026-11-08）

02 全部验收完成。实现 `3429a82`、重试生命周期修复 `ce411bf`、多确认测试局部预算 `530ea58` 均已合入 `integration/funding-basis-guard`。最终 `yarn verify` 退出 0：234 个后端文件、4146 测试通过、8 跳过；145 个前端文件、2703 测试通过；类型与文件预算通过。生产构建通过。Standards 无发现；Spec 唯一 P2 及阶段身份、旧响应乱序边界均已修复并复查通过。详见 [02 最终验收](../validation-02.md)。未实盘、未推送。
