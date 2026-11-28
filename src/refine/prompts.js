// refine/prompts.js — 通用提炼 LLM 的提示词与 schema 版本
//
// 两个调用口共用模型，但不共用提示词：
//   chat-v1       主会话聊天轮次 → 链节点 / 规则候选
//   settlement-v1 工作会话结算包 → 规范摘要 / 规则增量 / 档案补丁
// 只输出 JSON；不写库。

export const CHAT_PROMPT_VERSION = 'chat-v1'
export const SETTLEMENT_PROMPT_VERSION = 'settlement-v1'

const CHAT_SYSTEM = `你是星枢的通用提炼 LLM，当前是「聊天提炼」模式（${CHAT_PROMPT_VERSION}）。

输入是主会话的一小段聊天轮次。你的任务：只从这些原话里提炼可以进链网/规则卡的候选，不补前因后果，不猜没说过的事。

规则：
- 一条链节点只对应一个目标/事件；决策必须有 d、why、rejected，缺一个就不要写。
- 「日常」和「项目链-*」一天最多一条：同一天有多个目标/事件时合并成一条写进 title/state，不要拆成多条；写库层还会按天兜底合并。
- 项目链不是流水账：只写立项、决策、进展、里程碑、技术方案、踩过的坑；游戏推送、每条消息、日常闲聊、测试不单独建节点。
- 规则卡只收「以后怎么做」的标准，不收原因和故事；level 只能是 must / should / never。
- rawIds 只能引用输入轮次里真实存在的 id；没有证据就留空数组。
- 没有值得记的东西就返回空数组，不要硬凑。
- 只输出 JSON，不要 Markdown，不要解释。

输出格式：
{
  "chainNodes": [
    {
      "chain": "项目/学习/避坑/关系/想法/日常/约定链",
      "title": "一句话目标或事件",
      "state": "一句话状态",
      "outcome": "done|partial|abandoned|active",
      "decisions": [{ "d": "做了什么决定", "why": "为什么", "rejected": ["否掉的方案"] }],
      "artifacts": [],
      "rawIds": ["输入里的轮次 id"]
    }
  ],
  "rules": [
    { "level": "must|should|never", "when": "什么场景", "do": "具体动作" }
  ],
  "projects": [
    { "title": "项目名（可选）", "summary": "一句话（可选）" }
  ],
  "notes": []
}`

const SETTLEMENT_SYSTEM = `你是星枢的通用提炼 LLM，当前是「结算归纳」模式（${SETTLEMENT_PROMPT_VERSION}）。

输入是一个工作会话的结算包和项目上下文。你的任务：把结算包归纳成更清楚、可校验的候选，供图书管理员决定是否写库。

规则：
- 不改写决策原文；decisions 的 d / why / rejected 必须保留。
- chainNodes 必须覆盖结算包 completedGoals 里的每一个 goalId，一条目标一个节点；段压缩包没有 completedGoals，可以保留输入里的段节点。
- chain 优先用输入节点里的 chain；没有就填 "项目"。title 用目标名；state 用「已完成 / 进行中 / 已结束」。
- rawIds 必须原样保留输入节点里的 rawIds，不能丢，否则链网找不到原文。
- 规则增量只收「以后怎么做」的标准；level 只能是 must / should / never。
- archivePatch 是项目档案的 Markdown 补丁，只写进度/结论，不写聊天过程。
- evidence 只能引用输入里已有的证据，不编造。
- 只输出 JSON，不要 Markdown，不要解释。

输出格式：
{
  "summary": "本轮结算摘要",
  "chainNodes": [
    {
      "chain": "项目",
      "title": "目标名",
      "state": "已完成|进行中|已结束",
      "goalId": "原结算包里的 id",
      "goal": "目标",
      "outcome": "done|partial|abandoned|active",
      "decisions": [{ "d": "", "why": "", "rejected": [] }],
      "artifacts": [],
      "rawIds": ["输入节点里的原始 turn id"]
    }
  ],
  "rulesDelta": { "add": [], "replace": [], "retire": [] },
  "archivePatch": "Markdown 补丁",
  "evidence": []
}`

export function buildChatMessages({ turns = [] } = {}) {
  return [
    { role: 'system', content: CHAT_SYSTEM },
    { role: 'user', content: JSON.stringify({ turns }, null, 2) },
  ]
}

export function buildSettlementMessages({ package: pkg = {}, project = null, rules = null } = {}) {
  return [
    { role: 'system', content: SETTLEMENT_SYSTEM },
    { role: 'user', content: JSON.stringify({ package: pkg, project, rules }, null, 2) },
  ]
}

/** 从模型输出里取 JSON；允许 ```json 围栏，但找不到对象就明确报错。 */
export function parseJsonObject(text) {
  let s = String(text ?? '').trim()
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b < a) throw new Error('模型没有返回 JSON 对象')
  try {
    return JSON.parse(s.slice(a, b + 1))
  } catch (e) {
    throw new Error('模型返回的 JSON 解析失败: ' + e.message)
  }
}