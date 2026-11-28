# ZCode 标准工作会话

这是重写后的工作会话运行时。旧实现保存在 `legacy/work-session-v1/`，不参与运行。

## 文件

- `prompt.js`：固定头追加的 ZCode 执行协议（计划 → 任务 → 工具 → 验证 → 继续）
- `loop.js`：单 Agent 循环 + 验收闸门
  - 任务队列还有 `todo/doing` → 继续
  - 工具回执失败 → 继续修复
  - 问用户 / 等审批 / 权限拒绝 → 停
  - 最多自动续 3 轮，防止死循环
- `service.js`：`ZWorkService extends WorkService`
  - 复用旧服务的状态、规则卡、任务、检查点、段压缩、结算、归档
  - 只替换运行协议和固定头

## 对接点

- 规则卡：仍由 `buildWorkHead()` 注入，预检/权限在 `_toolset()` 执行前生效
- 工作压缩：`contextInfo()` 和 `autoCompressSegment()` 仍走旧服务的检查点/摘要逻辑
- 任务：`work_task` 工具维护 `todo/doing/done/blocked`；ZCode 循环只读任务状态决定是否继续
- 归档：`settleRun()/finish()/compressSegment()` 不改，继续由 Alignment/Archive 单写入口处理

## 切换

`src/serve.js` 已实例化 `ZWorkService`。旧 `WorkService` 仍保留给测试和对照，不再作为服务入口。