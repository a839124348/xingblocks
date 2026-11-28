# 15 · Agent 运行时（M1 + M2 + M3）

> 2026-11-25。目标：主会话和工作会话共用一套流式工具运行时。
> M1：AgentRunner、工具调度、主会话工具事件、工作会话流式工具循环、完成目标自动结算。
> M2：任务队列、步骤检查点、中断恢复、未完成目标段压缩。
> M3：本地文件/脚本工具、写/执行审批、子代理、工具结果保留策略。

## 1. 代码

```text
src/agent/runner.js        模型 → 工具 → 结果 → 再模型；onStep 检查点；旧工具结果压缩
src/agent/scheduler.js     只读/联网并发，写/执行串行；超时、取消、审批、结果裁剪
src/agent/local-tools.js   manifest tools[] → AgentRunner 工具；只暴露 tool.*
src/agent/approval.js      写/执行审批闸门：allow_once / allow_run / deny
src/agent/subagent.js      隔离子代理：只回结果，不继承父上下文
src/openai.js              chatStreamEvents：文本 delta + tool_calls delta
blocks/llm.router          接入 AgentRunner（联网时）
src/work/service.js        chatStream / resumeStream / compressSegment / 任务 / 工具集
src/work/tasks.js          .session/tasks.json 任务队列
src/work/task-tool.js      work_task 工具：list/add/start/complete/block/next
ui/shared/event-replay.js  共享事件回放弹窗：按时间轴播放文字块/工具/审批/检查点
```

## 2. 事件

```text
text.delta
reasoning.chunk      模型思考片段（reasoning_content / reasoning）；回放里默认折叠
tool.start
tool.progress
tool.preview         写/改文件前的改动预览（不进模型，只给页面看）
tool.result
tool.error
tool.denied          审批拒绝，工具没有执行
approval.required    写/执行前等用户点确认
approval.expired     审批超时/中断
preflight            确定性预检（allow / review / block）
preflight.review     模型二次复核（allow / ask / block）
subagent.start
subagent.progress
subagent.end
checkpoint           每个工具批次落一次检查点
checkpoint.error     检查点写失败，不中断本轮
turn.end
```

- 主会话：`main:event` → `/api/main/chat` NDJSON → 主会话工具卡。
- 工作会话：`/api/work/chat/stream` NDJSON → 工作对话工具卡 + 流式文字。
- 审批：`POST /api/agent/approve { approvalId, decision }`，页面点「允许一次 / 本项目允许 / 拒绝」。
- 工具结果带 `preview`，完整结果回填模型；超过预算截断。

## 3. 工具调度

- `read` / `network` 可并发，默认最多 3 个；
- `write` / `exec` 串行，形成 barrier；
- 每个工具有超时（默认 30s，web 120s）；
- 工具失败变成 `tool.error` 和 `Error:` 结果，不炸整轮；
- 结果按模型调用顺序回填，避免并发乱序。

积木以后可以在 manifest 里声明：

```json
{
  "agent": {
    "risk": "read | write | network | exec",
    "parallelSafe": true,
    "timeoutMs": 30000,
    "resultBudget": 8000
  }
}
```

## 4. 工作会话

- `WorkService.chatStream` 使用固定头 + 规则 + 目标锚点，交给 AgentRunner；
- 工具集：`work_task`、`work_goal`、`work_decision`、`work_rule`、本地 `list_dir/read_file/write_file/run_node`、`subagent`、联网开启时的 `web_search/web_fetch`；
- `work_task`：任务列表、加任务、改标题/下一步/依赖、开始、完成、阻塞、删除；
- `work_goal`：目标/子目标列表、开始/修改/暂停/恢复、加子目标、完成子目标；完成当前目标和结算仍由用户按钮决定；
- `work_decision`：记录当前目标下仍然生效的决策（d / why / rejected）；
- `work_rule`：项目规则卡 list/add/replace/retire；模型新增的规则 source 记为「工作会话模型」；
- 前端工作对话显示流式文字、工具卡和审批卡；
- 完成目标时 `autoSettle:true`：完成即结算压缩、写检查点、更新 workingSummary，再切到检查点页签。

### 4.1 任务队列

- `.session/tasks.json` 存 todo / doing / blocked / done；
- 每条有 goalId、依赖、下一步、阻塞原因、证据；
- 固定头里注入当前任务队列，要求模型开始做时标 doing、完成带 evidence、卡住标 blocked；
- 工作页可直接加任务、开始、完成、标阻塞、删除。

### 4.2 步骤检查点与恢复

- AgentRunner 每完成一批工具调用就回调 `onStep`；
- `WorkService` 把消息、步骤号、目标、用户输入写进 `.session/agent-state.json`；
- 正常运行结束写 `done`；中断/重启遗留的 `running` 在下一次读状态时标成 `interrupted`；
- 工作页出现「继续上次 / 放弃中断」：
  - 继续：从最后一次工具结果检查点继续，不重复追加用户输入；
  - 放弃：保留检查点，标记 discarded。
- 中断后页面会从检查点消息还原「上次运行的工具」轨迹，工具卡不必依赖浏览器内存。
- 运行事件另存 `.session/agent-events.jsonl`：工具、审批、子代理、检查点、运行开始/结束；
- 文字按 160 字一段记成 `text.chunk`；模型返回 `reasoning_content` / `reasoning` 时，思考也按 160 字记成 `reasoning.chunk`；
- 页面可点「事件回放」按时间轴查看文字块、思考块、工具、审批和检查点；思考块默认折叠，点开才看内容；
- 工作页重新打开会加载最近一次运行的事件，折叠显示「上次运行事件」；
- 事件文件到 2MB 自动轮转成 `agent-events.jsonl.1`，只保留一代旧文件；
- 逐字 text.delta 不直接入事件文件，按 160 字聚成 text.chunk；最终回答仍在 transcript。
- 运行中不允许重复继续或放弃，避免两个循环同时写一个项目。

### 4.3 未完成目标段压缩

- 当前目标没完成、但上下文到 85% 时，自动压段；也可以手动点「压段」；
- 段压缩不结束目标，只把这一段收成：
  - `done` 完成项
  - `why` 决策与原因
  - `rejected` 放弃的方案
  - `evidence` 证据
  - `open` 仍开放项
  - `next` 下一步
- 原流水不删除，用 `compactedTurnIds` 墓碑；固定头只通过 workingSummary 带段摘要；
- 段本身也写检查点，`kind=segment`，和完成目标的结算节点区分；
- 目标锚点、规则卡、任务队列继续常驻，不因压段丢失。

### 4.4 本地工具

- 从积木 manifest 的 `tools[]` 自动生成 OpenAI 工具定义；
- 目前只暴露 `tool.*` 积木（`list_dir / read_file / write_file / run_node`），
  `canvas.ops`、`memory.heart` 这类内部工具不自动进工作会话；
- 编码型工作区额外提供：
  - `grep` / `glob`：按内容/文件名找代码；
  - `edit_file`：只替换指定片段，不整篇重写；
  - `move_file` / `delete_file`：移动/删除文件，删除有备份可撤销；
  - `run_command`：跑允许列表里的命令（npm test / git status 等，不经过 shell）；
  - `git_status` / `git_diff`：看改动；
  - `screenshot`：本机无头 Edge/Chrome 打开 localhost 页面截图；
  - `mcp_list` / `mcp_call`：接 `data/mcp.json` 里的 MCP 服务器；
- `run_command` 只允许 npm/npx/node/git/python/cargo/go 等名单，参数里出现绝对路径或 `..` 会被预检拦；
- 工作区根 = 当前项目文件夹，读写都不能越出项目根；
- `write_file`、`edit_file` 和 `run_node`/`run_command` 标成 `write` / `exec`，执行前必须过预检。

### 4.5 审批与安全预检

- 写/执行工具在 `ToolScheduler` 里先停住，发 `approval.required`；
- 页面出现审批卡：允许一次 / 本项目允许 / 拒绝；
- 「本项目允许」写进 `.session/permissions.json`，重启/重开项目仍生效；
- 写/执行工具先过确定性预检 `preflight`：
  - `write_file`：路径是否越界、软链接逃逸、`.session/.git`、项目档案/规则卡；
  - `run_node`：脚本里有没有删除、外部进程、系统命令、项目外绝对路径；
- 普通安全写入直接放行，不弹审批；
- 明显危险的直接 `block`，把原因回填模型，工具不执行；
- 预检判定 `review` 时，再交给复核模型看一遍语义（只给脚本/参数，不给文件内容全文）：
  - 复核 `block` → 直接拦；
  - 复核 `allow` 且静态原因只有“删除” → 自动放行（`run_node` 已有快照可回滚）；
  - 复核 `ask`、复核失败或包含外部进程等风险 → 仍弹审批；
- 审批卡里带预检原因和复核结论；
- 审批卡带 `preview` 改动预览：`delete_file` 显示文件大小/备份提示，`run_command` 显示命令；`write_file` / `edit_file` 因为普通写入直接放行，不弹审批，预览改在工具卡里显示（`tool.preview` 事件）；
- 预览只读项目内文件，最大读 512KB，diff 最多 80 行 / 6000 字，超过截断；
- 用户允许后仍执行，拒绝/超时/页面关闭都按拒绝处理；
- `preflight` 和 `preflight.review` 事件进运行事件文件，能回放。
- 审批超时、页面关闭、项目切换都按拒绝处理，绝不默认放行；
- `work_task` 属于平台状态，标 `approval:false`，不打断任务流。

### 4.6 子代理

- `subagent` 工具开一个独立 AgentRunner，有自己的 messages，不继承父会话；
- 子代理只拿只读本地工具 + 联网工具，不拿写/执行权限，也不能再开子代理；
- 父会话只收到子代理的最终结果、用量和工具步数，不把子代理的思考过程塞回主历史；
- 设置页「子代理」可选一套已保存模型配置，留空跟随主模型；
- 同一批 `tool_calls` 里出现多个 `subagent` 时会并行跑，结果仍按调用顺序回填；
- `subagent_many` 可以一次交最多 4 个独立子任务，并行跑完后合并、去掉重复行，只回一份汇总；
- 汇总会自动提取所有 URL，去重后追加「合并来源」列表。

### 4.7 工具结果保留

- 单个工具结果超过 `resultBudget` 就截断；
- 一轮里较早的工具结果会按语义压缩：
  - 临时类（网络/普通读取）留 600 字；
  - 证据类（write/exec）留 1800 字；
  - 最近两批保持完整；
- `tool_call_id` 结构不动，避免模型协议断裂；需要原文时重新调用工具。

### 4.8 主会话：只读 + 派活

- 设置页可以指定一个已存在文件夹；主会话多出 `list_dir` / `read_file`，只读；
- 主会话还可以用 `subagent` / `subagent_many` 派隔离子代理查资料；
- 要写文件或跑脚本时，主会话用 `work_session` 工具创建/打开工作会话；
- `work_session` 支持 `status / list / open / create`，create 可带工作模板；
- 主会话不提供写/执行工具，避免主次混在一起；
- 主会话工具/子代理/检查点事件写 `data/main/agent-events.jsonl`，重开页面能看到「上次运行事件」；
- `data`、`.git`、`node_modules`、`projects` 默认禁止访问；
- 不填工作区就关闭，主会话仍保持轻量。

### 4.9 写入备份与撤销

- `write_file` / `edit_file` / `move_file` / `delete_file` 执行前先备份到 `.session/backups/<runId>/`；
- 每次改动记一行 `.session/write-journal.jsonl`（runId、路径、是否原本存在、备份位置、操作类型）；
- `writeSummary` 给工作页返回本次运行的文件清单（新增/修改/删除/移动、是否有备份）；工作对话里显示「上次运行改动 · N 个文件」，可展开看路径；
- 工作页「撤销写入」按最近一次运行回滚：原本有的恢复，原本没有的删除，移动会同时恢复源和清掉目标；
- `run_node` / `run_command` 在运行前对项目树做增量快照（跳过 `.session/.git/node_modules`，以及 `dist/build/coverage/.next/.cache/out/target` 这类生成目录）：
  - 只复制相对上次快照变化的文件，未变文件继续引用旧快照；
  - 跑完对比差异：改过的文件记备份，新建文件回滚时删除，删除文件可恢复；
  - 文件数超过 100000 或总大小超过 2GB 时跳过快照，回滚提示里会说明；
- 快照放在 `.session/tree-snapshots/<runId>/`，`manifest.json` 记录文件→备份路径。

### 4.10 MCP 外部工具

`data/mcp.json`：

```json
{
  "servers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:\\项目"]
    }
  }
}
```

- `mcp_list`：启动/读取配置里的服务器，列出工具；
- `mcp_call`：传 `server / tool / arguments`；
- 两个都按 `exec` 处理，要过预检和审批；没有配置时明确返回空，不启动进程；
- 可以从根目录的 `mcp.example.json` 复制成 `data/mcp.json` 再改；
- 目前只支持 stdio MCP，不支持 SSE/HTTP 和 OAuth。

### 4.11 聊天附件

- 工作会话输入框支持直接粘贴图片/文本文件；
- 图片最多 4 张、单张 8MB，转成 `image_url` content part；
- 文本文件内容并进本轮 user 文本，最多 30000 字；
- 图片需要模型支持 vision，否则模型服务会报不支持；
- 其它二进制类型明确拒绝。

### 4.12 工具步骤上限

- 一个「步骤」= 一轮模型思考 + 工具调用 + 工具结果回填；同一轮里并行/串行调用多个工具只算一步。
- 默认每轮对话最多 100 步；达到后不再给工具，模型只做一次总结并结束本轮。
- 目的：防模型在失败命令/读文件之间无限循环，防 token 和上下文失控，保证用户能拿到阶段性结果。
- 上限按用户每条消息重置，不是全局总步数；工作会话和主会话都用这个默认值。
- `XINGBLOCKS_MAX_STEPS` 可在 1–200 之间调整；子代理另有更小的独立上限。
- 联网搜索的 `web.maxRounds` 只管子代理搜索轮数，**不再**被当成工作会话/主会话的工具步数上限。
- 上限不是“任务完成度”判断；到上限时模型应汇报已完成项、未完成项和下一步。

## 5. 还没做

- 截图工具只返回文件路径，还不能直接把图片回填给模型看；
- 超大项目超过 100000 文件 / 2GB 时会跳过快照；
- 事件回放按记录顺序展示文字块和工具事件，不还原真实耗时；文字是 160 字块，不逐字；
- MCP 只支持 stdio，没有 OAuth/HTTP 传输；
- 文件操作目前只移动/删除单个文件，不移动目录。

## 6. 下一步

M4 已完成核心。下一步：截图回填、超大项目流式快照、MCP HTTP 传输。