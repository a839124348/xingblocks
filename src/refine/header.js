// refine/header.js — 链头维护的提示词（通用提炼 LLM 的第三个口）
//
// 链头是派生视图，不是新事实：只根据这条链的节点归纳现在是什么状态。
// 召回先给链头，所以节点 ≥5 或链头过期时补一次。
export const HEADER_PROMPT_VERSION = 'header-v1'

export function buildHeaderMessages({ chainName, oldHeader = '', nodes = [] } = {}) {
  const system = `你是星枢的链头维护员（${HEADER_PROMPT_VERSION}）。

输入是一条链的名字、旧链头和最近的节点。你的任务：写一段链头摘要，给检索和模型当“这条链现在是什么”。

规则：
- 只根据输入节点写，不补没出现的经历，不猜时间，不编结果。
- 200 字以内；先写这条链现在的状态/结论，再写最近的关键变化。
- 决策只写结论，不展开 why/rejected（节点里有需要时检索会下钻）。
- 旧链头如果仍然准确，可以保留；过期了就改写。
- 只输出 JSON：{"header":"..."}，不要 Markdown，不要解释。

链名：${String(chainName || '')}`

  const recent = (Array.isArray(nodes) ? nodes : []).slice(-80).map((n) => ({
    t: n.t || '',
    who: n.who || '',
    type: n.type || 'event',
    text: n.text || '',
    superseded: !!n.superseded,
  }))
  return [
    { role: 'system', content: system },
    { role: 'user', content: JSON.stringify({ oldHeader: String(oldHeader || ''), nodes: recent }, null, 2) },
  ]
}