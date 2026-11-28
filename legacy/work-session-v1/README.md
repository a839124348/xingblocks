# 工作会话 v1 快照（2026-11-27）

这是重写前的旧工作会话模块，只做备份，不参与当前运行。

包含：

- `src/work/`：WorkService、目标/任务/规则/决策、检查点、结算、压缩、alignment、raw-ref 等
- `src/agent/`：AgentRunner、ToolScheduler、权限/预检、子代理、memory-tools
- `docs/16-工作会话模块契约.md`：当时的模块契约

注意：

- 这是快照，不是可直接运行的包。里面的相对 import 仍按原来的 `src/work` / `src/agent` 层级写。
- 要恢复或对照时，按文件路径复制回 `src/` 对应位置，或在新代码里 import 这里的具体模块并调整相对路径。
- 新工作会话在 `src/work/zcode/`，不要直接改这份快照；后续要推进旧方案时再从这里取。