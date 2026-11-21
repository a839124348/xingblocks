# 星枢（XingBlocks）

> 无核心的积木运行时 + 分区上下文 + 记忆核心。
> 上下文每轮重新拼装，历史只追加永不重写 —— 所以没有"压缩"这个动作，也就没有压缩悬崖。

> **源码公开，但不是 OSI 开源：禁止商用（含一切衍生派生）。** 见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

## 30 秒

```bash
node src/cli.js validate    # 静态校验：manifest + 连线类型闭合 + 无环
node src/cli.js selftest    # 13 块积木的自测试剂
node src/cli.js run         # 终端逐行输入，Ctrl+C 退出
node src/serve.js           # 打开画布：http://127.0.0.1:8770
npm test                    # 43 条断言（含"只追加"不变量）
```

**演示链路不需要 API key**（`llm.echo` 是假模型，不联网）。接真模型要配 key，把「假模型（测试用）」换成「大脑（真模型）」即可。

五块积木拼成一个完整循环：

```
trigger.cli ─text→ context.assemble ─messages→ llm.echo ─stream<chunk>→ ui.console
                          ↑
                   introspector（启动时把说明书送进 system）
```

## 画布（平台的核心，不是附属界面）

```bash
node src/serve.js      # http://127.0.0.1:8770
```

- 左边积木墙：拖到画布上就是一个节点
- 从 out 端口拖到 in 端口：类型不合当场拒绝
- 没连线、也没自带触发源的节点画虚线标「待命」（A/B 模式的可视化）
- **保存即事实源**：`assembly.canvas.json` 是画布导出的装配，运行时读它
- 「运行一轮」直接用当前画布跑，不用重启

位置语义有一处偏离，写在 [docs/03](docs/03-画布与装配.md)：原始设想是"位置即顺序"，现在有显式连线，所以**连线是真实语义，位置只做阅读顺序和平手裁决**。理由是：如果位置能压过连线，就会出现"看起来连着、跑起来不连"的画布，这种错在图上无法自查。

## 五条不变量

1. **槽位按变化频率升序排列**。位置即缓存成本：越靠前的东西越不该变。
2. **历史只追加，永不重写**。一旦改写，从改写点往后全部按未命中重算。
3. **索引全量常驻，不按相关性筛**。索引不全 = 唯一不可恢复的失败。
4. **选材和输入永远在最后**。每轮变化的部分只出现在请求尾部。
5. **注入 1 token 抵得上携带 10 token 历史**（0.1x 缓存价口径）。拼装必须替代，不能叠加。

前四条都有断言盯着（`npm test` 里「只追加」「索引全量常驻」两例）。

## 目录

```
src/assembler.js   六槽位上下文组装器（纯函数）
src/registry.js    积木登记 + 连线校验（类型闭合 / 环检测）
src/bus.js         无状态总线（每条边一个有界队列）
src/runtime.js     装配与驱动（A/B 逐端口降级、多输入聚合、死信）
src/assembly.js    画布文档 ↔ 运行语义（归一化 / 拓扑排序 / 分层排布）
src/serve.js       本地画布服务（只绑 127.0.0.1）
src/memory.js      记忆总览的只读数据口（读开源核星的数据目录）
src/cli.js         run / validate / selftest
ui/canvas.html     拼装画布（SVG，无依赖、无构建）

blocks/trigger.cli         打字输入    起点  你敲一句话，流程从这里开始
blocks/context.assemble    拼装式上下文    处理  这轮想起什么、按什么顺序摆
blocks/llm.echo            假模型（测试用） 处理  不联网，只把你的话复述一遍
blocks/ui.console          屏幕        出口  把回答一个字一个字显示出来
blocks/introspector        说明书      说明  告诉 AI 它由哪些积木拼成

blocks/llm.openai-compat   大脑        处理  真模型（OpenAI 兼容），要配 key
blocks/memory.long         长期记忆    处理  想起来的（recall）和记下来的（handler）
blocks/memory.heart        心路历程    工具  写/回看/搜日记；用户不开，模型写不进去
blocks/agent.tool          会动手的助手 处理  带工具循环；撞墙会停、结束必交账
blocks/tool.list           列目录      工具  给 agent.tool 用
blocks/tool.read           读文件      工具  只能读 root 内
blocks/tool.write          写文件      工具  只能写 root 内
blocks/tool.node           跑脚本      工具  只跑 node，不经过 shell

test/assembler.test.js     9 条：槽位顺序、只追加、索引常驻、预算裁剪、确定性
test/runtime.test.js       7 条：校验、类型拒绝、成环、端到端、前缀、死信
test/assembly.test.js      8 条：画布文档往返、顺序、环、待命
test/memory-view.test.js   6 条：总览、链、检索、日记、开关、原文定位
docs/01-上下文六槽位.md     槽位规范与推导
docs/02-来源与取舍.md       从前作继承什么、明确放弃什么
docs/03-画布与装配.md       画布是事实源：位置语义与三道即时反馈
docs/05-记忆总览.md         记忆页签：数据来源、只读边界、接口
```

## 加一块积木

一个目录，三个文件。写积木 ≈ 写一个函数：

```js
// blocks/my.block/index.js
export async function handler(input, ctx) {
  ctx.emit('result', doSomething(input))
}
```

```json
// blocks/my.block/manifest.json —— 出生证，description 是写给 AI 看的
{
  "id": "my.block", "version": "0.1.0",
  "title": "一句话说清干什么",
  "description": "给 AI 读的人话说明",
  "ports": {
    "in":  [{ "name": "trigger", "type": "text", "required": true }],
    "out": [{ "name": "result",  "type": "json" }],
    "err": [{ "name": "error",   "type": "error" }]
  },
  "capabilities": ["my", "tags"],
  "selftest": "selftest.js",
  "builtin_source": { "type": "none" },
  "deps": { "config": [] }
}
```

再加 `selftest.js`，然后在画布上拖进去、连起来。类型不闭合会在保存/校验时被拒，不会等到运行时才炸。

## 接真模型 / 让它动手

两种接法，换的都是画布上同一格「处理」：

- **只要它说话**：把「假模型（测试用）」换成 `llm.openai-compat`（大脑）
- **要它动手**：换成 `agent.tool`（会动手的助手），并在节点配置里给它工具声明

key 不写进装配文档。两种来源任选：

```bash
set DEEPSEEK_API_KEY=sk-...        # 环境变量
# 或写到 %APPDATA%\xingblocks\key.txt
```

`agent.tool` 的节点配置：

```jsonc
{
  "model": "deepseek-chat",
  "apiKeyEnv": "DEEPSEEK_API_KEY",
  "root": "D:/项目/星枢",
  "maxRounds": 12,
  "stallLimit": 4,
  "tools": [
    { "block": "tool.list",  "name": "list_dir",   "description": "列目录", "parameters": { "type": "object", "properties": { "dir": { "type": "string" } } } },
    { "block": "tool.read",  "name": "read_file",  "description": "读文件", "parameters": { "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] } },
    { "block": "tool.write", "name": "write_file", "description": "写文件", "parameters": { "type": "object", "properties": { "path": { "type": "string" }, "content": { "type": "string" } }, "required": ["path", "content"] } },
    { "block": "tool.node",  "name": "run_node",   "description": "跑 node 脚本", "parameters": { "type": "object", "properties": { "script": { "type": "string" } }, "required": ["script"] } }
  ]
}
```

**安全边界**（不是可选项）：

- 所有文件操作都关在 `root` 里，越界（`../`）直接拒
- 只跑 node 脚本，**不经过 shell**——不能 rm、不能 curl、不能 powershell
- 每次工具结果都会回到模型；撞墙会停下来交账

## 加一个功能

主入口是「＋ 新积木」，然后说人话：

> 把这一轮的关键结论记下来

AI 先判断，再动手：

- **现有积木够用** → 直接告诉你是谁（"用『屏幕』就行，不用新建"）
- **需要新积木** → 先把接口念给你听（收什么、出什么、做什么），你点头它才写

接口念出来这一步不能省。**许愿可以，但许愿必须被翻译成一个确定的接口，并且给用户看一眼。** 否则用户以为加了个功能，实际加了个含糊的空壳。

想自己定接口：弹窗里「接口我自己定 →」，填端口名和类型。

选一块已有积木，右侧还有「让 AI 写这块」——只重写实现，不动接口。

### 它怎么干活

```
读 manifest（接口契约）
  → 写 index.js
  → 写 selftest.js
  → 跑 node blocks/<id>/selftest.js
  → 失败就改
  → 通过才算完
```

进度实时出现在底部输出栏：每次工具调用、每次结果、撞墙原因。

**两道闸门：**

1. `root` 限制读的范围（项目目录）
2. `toolOnly` 限制写的范围——代笔时只允许改 `blocks/<id>/`，写别处会被工具直接拒绝

实测（假模型驱动，不需要 key）：AI 写出 index.js 和 selftest.js，自测跑通；顺手尝试往 `src/` 写文件，被拒，返回「这次只能动 blocks/demo.ai/」。同一套假模型也验了"判断复用"和"新建接口"两条分支。

**这不是"生成一段代码给你粘"** ——它自己跑测试、自己改。

## 看得见它怎么跑

发送一句话之后：

- **节点逐个亮起**：正在处理的描黄边，处理完变绿，出错变红
- **点任意节点**，右侧出现「这一步（上一轮）」：它收到什么、产出什么、花了多久
- **点「拼装式上下文」**，能看到这一轮真正发给模型的东西：

```
1. system：你是星枢拼出来的 AI。先给结论，再给理由。
2. system：以下是你的运行环境说明书（你由这些积木拼装而成）……
3. user：你好，轨迹
```

这就是教学板最想打开的那个黑箱：**模型到底看到了什么**。用户以为自己说了什么模型就看到什么，其实中间还夹着人格、说明书、索引、历史、素材。

轨迹走 NDJSON 流回浏览器；完整内容存在宿主内存里，通过 `GET /api/trace` 取。

## 和画布说话

底部面板有两个模式：

- **对话**：和组装好的 AI 说话
- **改画布**：让 AI 改这张画布本身

改画布模式下，AI 手上有一组画布工具：看画布、加节点、删节点、连线、断线、改配置、整份校验。

**每次改动都整份重新校验，不通过就回滚**——不会留下"改了一半"的画布。改之前自动备份到 `assembly.canvas.json.bak`，不满意点「撤回 AI 改动」。

实测（假模型驱动）：

```
[result] canvas_add_node ✓ {"ok":true,"message":"已加节点 n1 = llm.echo","alias":"n1"}
[result] canvas_connect ✗ {"ok":false,"error":"n1.input 不是 llm.echo 的输出端口"}
[result] canvas_connect ✓ {"ok":true,"message":"已连 n1.answer → c.manual"}
[result] canvas_check   ✓ {"ok":true,"message":"校验通过"}
[done]   返回 6 节点 / 5 连线；撤回后恢复 5 节点
```

连线写成 `别名.端口名`。端口必须存在、类型必须相同，否则工具直接拒——**AI 也绕不过类型系统**。

## 记忆：主线闭合

```
打字输入 ──本轮──→ 拼装式上下文 ──→ 模型 ──→ 屏幕
                      ↑                    │
                 长期记忆 ····取用····        │
                      ↑                    │
                      └─── 回答（跨轮虚线）──┘
```

**输入直接指向拼装，记忆不挡在主路上，也不是拼装的输入源。** 拼装在组装时主动向记忆要资料。

三种线，三种关系：

| 线 | 含义 |
|---|---|
| 实线 | 同一轮的数据流 |
| 虚线 | 跨轮回边（回答写回记忆），同一轮不再触发 |
| 点线 | **取用**：拼装主动去取，不是数据推送 |

机制上：

- 记忆块导出 `recall(query, cfg, ctx)`，没有"资料"端口 —— 它是被调用的能力，不是流水线的一站
- 拼装读连线表里那条 `pull` 关系，直接调 `recall()`
- 回答到了，记忆才把这一轮写回库
- "这一轮问的是什么"由 `recall` 顺手记进共享状态，写入时配对——所以输入不必再连一条线给记忆

存储是最简版：`memory/mem.jsonl`，一行一条，只追加。接口留在 `src/memstore.js`。

## 记忆：接开源核星

星枢的记忆默认接**开源核星**（`AI-SF-14-开源记忆系统-MVP` 的 core），不是私有引擎。

- **形态**：纯 JS 模块，直接 require 进星枢进程——不需要第二个服务、不需要端口、不需要口令
- **数据**：`data/hexing/raw/YYYY-MM-DD.jsonl` + 索引，**空库起步**
- **检索**：有向量服务就走向量；没有就降级关键词（核星自带的关键词是整句匹配，中文太弱，星枢再补了一层二元组兜底）

配置就一行：

```json
{ "backend": "hexing", "sessionId": "xingshu", "topK": 3 }
```

核星核心的路径默认取同级目录 `../AI-SF-14-开源记忆系统-MVP/src`，用 `HEXING_CORE` 可以指到别处；数据目录用 `hexingData` 改。

### 三种记忆后端

| backend | 是什么 | 依赖 |
|---|---|---|
| `local` | `memory/mem.jsonl`，最简版 | 无 |
| `hexing` | **开源核星 core**（同进程） | 一份开源核星的核心目录 |
| `core` | 私有星核引擎（HTTP，`/recall` + `/remember`） | 一个在跑的引擎 + 口令 |

实测两轮（开源核星，空库起步）：

```
第1轮  我叫小明，记住这个名字
        → 无资料；写进 data/hexing/raw/2026-11-20.jsonl

第2轮  我叫什么名字
        → 拼装里带上：
          - 2026-11-20 22:15｜我：我叫小明，记住这个名字
```

## 记忆总览（看它记得什么）

画布回答"模型看到了什么"，记忆总览回答"它记得什么"。顶部「记忆总览」不是新窗口，
是同一个本地服务上的一层只读页面，数据直接读开源核星的数据目录，不另存一份。

三个页签：

- **链网**：一行一条链，按最近更新排。徽章直接取核星的规则——有头 / 待写头（≥5 节且没头）/
  待刷新（有头但新增 ≥5 节）。点开看链头和节点；点「原文」按同分钟 + 文本重合回 raw 找证据，
  结果带 `[raw:<id>]`。
- **检索**：向量优先；没有向量服务就显式降级成关键词 + 二元组。链节点也参与打分，
  否则只扫原文会漏掉链上的结论。
- **心路**：按有内容的日期列出日记，点开看当天。右上角是唯一一个写操作——打开/关掉日记；
  关着时模型写不进去。条目由 `memory.heart` 工具写（≤150 字），当天的心路会跟着资料进拼装，
  不是常驻位。

`HEXING_DATA` 换数据目录，`HEXING_CORE` 换内核路径。写回仍然只有 `memory.long` 的 handler，
这个页面不写问答。细节和接口在 [docs/05](docs/05-记忆总览.md)。

## 缓存与遗忘

三件事，缺一件就谈不上"高命中"：

**1. 历史整段结算（不是每轮滑一格）**

`src/history-policy.mjs`：存 60 条，超了一次裁到 30。

```
每轮滑一格  → 每轮断一次缓存
每 30 轮裁一次 → 30 轮里只有 1 轮断
```

环境变量可调：`XINGSHU_HISTORY_LIMIT` / `XINGSHU_HIST_KEEP`。

**2. 索引槽位接开源核星的链索引**

拼装向记忆取资料时，顺带取一次索引（`memory.long` 的 `index()`）。一行一条链，只放状态：

```
星枢平台｜2 节 · 2026-11-20
```

索引放在历史之前（稳定前缀），只在链更新时才变。实测一轮：

```
人格 20 · 说明书 848 · 索引 49 · 历史 0 · 资料 87 · 输入 11 = 1030 tok
资料第一条：链·星枢平台：决定：拼装式上下文按变化频率排槽位…
```

**3. 缓存记账**

`src/openai.js` 现在解析 `usage`（流式带 `stream_options.include_usage`），每轮记：

```
缓存命中: 12,340/13,100（94%）
```

`GET /api/last-usage` 取最近一轮；「看这轮发了什么」面板底部会显示。
假模型不返回 usage，那里会写"—"——这是诚实的，不是坏了。

## 状态

**M10（2026-11-21）**：记忆闭环 + 记忆总览 + 心路。主线七站接通：输入 → 记忆 → 拼装 → 模型 → 输出 → 显示 → 存档。14 块积木、43 条断言、14 条自测全过。

- `llm.openai-compat`：OpenAI 兼容协议，流式，key 走环境变量或 key 文件
- `agent.tool`：工具循环，带**停滞检测**（连续拿到一样的结果就停）和**强制交账**（任何非正常结束都多跑一次收尾，绝不返回占位符）
- 四件工具：列目录 / 读文件 / 写文件 / 跑 node 脚本

**AI 代笔的验证边界**：整条链路是用本地假模型验的（模拟"要工具 → 执行 → 拿结果 → 回答"），没有对真模型跑过——这台机器上没有 key。

**还没做的**（v0 有、v1 没有的）：断点续跑、结果去重、已执行清单、三层预算（轮次/token/墙钟）、缓存命中计量、出站机密闸、链网冷热。

## License

**源码公开，但不是 OSI 开源。** 采用 [PolyForm Noncommercial 1.0.0](LICENSE)，禁止任何商业使用，包括一切衍生、派生作品。

> Required Notice: Copyright 2026 夜屿声

### 可以做的

- 个人使用、学习、研究、试验、业余项目、私有娱乐
- 非商业组织使用（慈善、教育、公立研究、公共安全/卫生、环保、政府机构）
- **非商业**地修改、二次开发、分发（含衍生作品）
- 分发时必须附带本协议或协议链接，以及上面的 Required Notice

### 不可以做的

- **任何商业用途**——包括公司内部使用、对外提供服务、集成进商业产品
- **衍生/派生作品的商业用途**——改了代码、换了皮、包一层，同样受此限制
- 把本项目或其衍生品用于收费的 SaaS、课程、咨询、外包交付
- 去掉或替换版权与许可声明

商用需要单独授权，联系项目维护者。

### 一点必要的提醒

- 仓库里**没有**内置核星的核心代码——`src/hexing.js` 只是按路径去加载你本机的一份核星。核星有自己的协议，商用限制以它为准。
- 这不是法律意见。真要商用授权或打官司，找律师。

