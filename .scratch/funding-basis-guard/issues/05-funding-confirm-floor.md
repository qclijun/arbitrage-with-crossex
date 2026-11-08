Type: task
Status: resolved

# 05：资金费确认页与建单——入场价差与下限

**What to build：** 资金费确认页显示预览当刻的入场价差，提供「入场价差下限 (bp)」输入（默认为预览价差 − 10 bp），确认后新建的两腿 deal 带上这个下限。

**Blocked by：** 03

**Status：** resolved

规格：`../spec.md`（「入口与展示」一节）。

## 要点

- 预览价差按规格计算：maker 价格对 B 侧吃单深度加权均价（预览数量）。B 侧盘口可复用预览已有的盘口证据（`src/core/funding/scenario.ts`）。
- 下限随请求提交（`src/server/funding/request.ts`），写入预览内容并绑定在哈希里（同 `makerPrice`）。经 `accept.ts` 传给 `create.ts`。
- 默认偏移 10 bp 是浏览器与服务端共用的单一常量（参照 maker 超时默认值的共享方式）。
- 接受时价差已低于下限：照常建单，确认页提示「当前价差已低于下限，deal 会暂停挂单直到回到下限以内」。
- 文案使用「入场价差」「入场价差下限」；在 GLOSSARY 中登记该术语。

## 验收标准

- [x] 确认页显示入场价差（bp）与默认下限，下限可修改。
- [x] 修改下限后，预览哈希改变；用旧哈希接受被拒。
- [x] 新建 deal 的 pair 行带有用户确认的下限。
- [x] 价差已低于下限时仍能建单，并有提示。
- [x] 服务端测试覆盖请求校验（非数字、缺省）、哈希绑定、建单写入；`yarn verify` 与 `yarn --cwd web build` 通过。

## Comments

- 2026-11-08：ticket05 claimed；从 integration 0eac666 开始，使用已确认的 API 与表单测试接缝。

## Answer

2026-11-08 resolved。预览从正常开仓情景的全量 B 侧吃单 VWAP 计算入场价差；共用 `entrySpreadBp` 公式与 10 bp 默认偏移。请求支持有符号 decimal 下限，服务端缺省后在 minted request 中固定该值，哈希与 order terms 绑定下限，行情估算不参与 order terms。`accept.ts` 的真实 `PairRow` 建单路径写入已确认下限；低于下限可准入，原有执行及风险阻断保持。表单展示并允许编辑下限，改动撤销旧预览，未手改默认值随新预览更新；中英文暂停提示及 GLOSSARY 已补。

验证：server 五文件 73 测试、web 五文件 33 测试及后续下限文件三测试、根与 web typecheck、生产 web build 通过；证据 `/tmp/05-{red-1,green-1,red-2,green-2,server-focused,web-focused,web-final-floor,typecheck,web-typecheck,web-build}.log`。完整 `yarn verify` 由整合主代理在全部工单合并后运行。未运行 live、未 push。

## Comments — 最终集成验收（2026-11-08）

已在集成分支完成全量验收：`yarn verify` 通过（234 个后端文件、4135 测试通过、8 跳过；143 个前端文件、2679 测试通过），`yarn --cwd web build` 通过。三项 Spec 问题、两项维护建议及两处迁移配套问题均由 `e07f621` 修复并复查通过。最终证据与关闭记录见 `../validation.md`；未执行 live 测试、未推送。
