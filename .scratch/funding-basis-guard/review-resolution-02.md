# 02 审查修复结论

原审查：Standards 0 项；Spec 唯一 P2（较新下限 B 成功后，旧失联 A 被下一阶段恢复）。

已修复：每个新阶段为自动与手填下限生成独立确认键；真正未解决的重挂载继续恢复完整旧键、原下限和原 ID。新确认只取消同一 base intent 旧 floor 的自动恢复资格，保留其精确 ID；成功仅删除该请求记录。旧请求晚到成功不影响较新的 unresolved floor。兼容旧 map 与单槽记录，其他票据保持独立。

TDD 证据：旧 manual floor 回流、旧 auto ID、再次手填旧 raw floor、晚到 A 成功分别先红后绿。渲染回归通过真实 PairTicket/ExecuteControl 确认请求断言新 ID、当前默认下限及 unchanged retry；storage 公共接口验证 legacy、同时间戳与跨票隔离。

验证与证据：

- 聚焦 UI 4 文件 78/78 通过：`/tmp/funding-basis-guard-02-fix-focused.log`。
- Root/web typecheck 均通过：`/tmp/funding-basis-guard-02-fix-{types,web-types}.log`。
- 文件预算 1186 文件通过，`git diff --check` 通过：`/tmp/funding-basis-guard-02-fix-budget.log`。
- 红灯：`/tmp/funding-basis-guard-02-fix-red{,-auto,-manual,-late}.log`。
- 原始标准与规格审查：`/tmp/funding-basis-guard-02-review-{standards,spec}.md`。

双轴窄复核通过，无剩余发现。最终集成 `yarn verify` 退出 0：4146 个后端测试、2703 个前端测试通过；类型与预算检查通过，生产构建通过。详见 [02 最终验收](validation-02.md)。无 live、推送或交易操作。

## 全量门禁后的测试时间预算

集成全量验证 backend 4146 与生产构建通过，web 唯一失败是三次真实确认并重挂载的回归超过默认 5 秒（5049ms）；其余 2702 测试通过。三个确认各需真实 800ms 长按，另有 400ms 预览 debounce 与重挂载，外层预算没有充分覆盖默认并发调度。仅将三类三确认场景的单测试预算设为 10 秒，保留各次 waitFor 界限、全部断言、真实长按与默认套件并发；无产品改动或全局 timeout 调整。复验：`/tmp/funding-basis-guard-02-fix-timeout-focused.log`；原始失败：`/tmp/funding-basis-guard-02-verify-final.log`。
