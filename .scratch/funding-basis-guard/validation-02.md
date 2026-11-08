# 02 最终验收：四腿永续入口

集成分支：`integration/funding-basis-guard`。本阶段基线：`23d3907`（已完成 v1）；实现 `3429a82`，重试修复 `ce411bf`，测试局部时间预算 `530ea58`。

- [02](issues/02-four-leg-perp-entry-guard.md) resolved；03–06 保持此前已完成状态。
- 最终 `yarn verify` 退出 0：两侧类型检查通过、1186 个文件预算检查通过；234 个 unit/server 文件、4146 测试通过、8 跳过；145 个前端文件、2703 测试通过。保留默认并发。
- `yarn --cwd web build` 退出 0；生产代码在此后未变化，后续仅增加多阶段测试的局部时间预算及验收说明。
- Standards 初审与复查均无发现；Spec 唯一 P2 已修复，原审查者复查无剩余发现，详见 [02 审查结论](review-resolution-02.md)。
- `git diff --check 23d3907..HEAD` 通过。未实盘、未推送。

## 证据

- `/tmp/funding-basis-guard-02-verify-final-2.log`：最终完整门禁。
- `/tmp/funding-basis-guard-02-build-final.log`：生产构建。
- `/tmp/funding-basis-guard-02-review-{spec,standards}.md`、同前缀 `-recheck.md`：双轴审查与复查。
- `/tmp/funding-basis-guard-02-handoff.md`、`/tmp/funding-basis-guard-02-fix-handoff.md`：实现、红绿测试和修复交接。
- `/tmp/funding-basis-guard-02-verify-final.log`：先前新回归超出默认 5 秒外层预算的证据；三次真实长按及预览等待仍保留，现仅为对应场景设置 10 秒局部预算，断言、单步等待界限、并发及产品代码未改变。

## 完成交接

四腿永续入口已接入同一入场价差保护，依据当前 Boros 归属识别两腿 maker，兼容 best、touch 与固定价格；可靠同数量深度计算默认减十 bp，下限可编辑并经 API 校验写入 pair。未知不伪造默认，用户手填后可安全暂停，现有引擎与弹窗继续负责保护、修改和实际价差报告。新阶段的自动及手填下限都有独立确认身份，真正未决请求跨重挂载保留原下限与 ID；旧请求被替代或晚到完成均不会破坏较新意图。实现与全部修复已合入集成分支，完整门禁、构建和双轴复查通过，无遗留待办。历史 v1 验收保留，当前阶段临时工作树清理范围仅为本次创建的 02 与 02-review-fixes，分支和提交全部保留。
