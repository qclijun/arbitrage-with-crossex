# v1 最终验收（历史记录）

本页保留 v1 关闭时的记录；四腿入口后续验收见 [02 最终验收](validation-02.md)。

集成分支：`integration/funding-basis-guard`。开发基线：`6d5d6db`，功能与修复头：`e07f621`。

- 03–06 全部 resolved；02 明确保留 v2，本次未扩展四腿入口。
- `yarn verify` 退出 0：根目录与前端类型检查通过、1180 个文件预算通过；234 个 unit/server 文件、4135 测试通过、8 跳过；143 个前端文件、2679 测试通过。
- `yarn --cwd web build` 退出 0。
- Standards：初审无硬违规，两项维护建议已处理；Spec：初审三项缺口均已修复，原审查者逐项复查通过，详见 [审查处置](review-resolution.md)。
- `git diff --check 6d5d6db..HEAD` 通过。无实盘测试、无推送。

## 证据

- `/tmp/funding-basis-guard-verify-final.log`
- `/tmp/funding-basis-guard-web-build-final.log`
- `/tmp/funding-basis-guard-review-{spec,standards}.md`
- `/tmp/funding-basis-guard-review-{spec,standards}-recheck.md`
- `/tmp/funding-basis-guard-review-fixes-handoff.md`

## 完成交接

本次实现资金费两腿入场价差保护：OPENING 按剩余数量深度报价保护新意图与在挂单，CONVERTING 按真实 clip 保护 A 腿，对冲始终优先；下限经预览哈希绑定并写入 pair，确认页和弹窗支持显示、修改与实际成交价差。独立工作树按票 TDD，全部实现已汇入单一集成分支。最终修复覆盖旧 maker 漏撤、深度 IO 延迟对冲、小数格式不兼容，以及账本声明和历史迁移测试配套。全量验证、生产构建及双轴复查均通过；无遗留 v1 待办。实现提交与各票历史保留，临时工作树清理后保留分支，02 四腿扩展仍待 v2。
