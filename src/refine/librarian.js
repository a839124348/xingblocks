// refine/librarian.js — 确定性校验层（不调用模型）
//
// LLM 只产出候选；这里只做 schema、必填项、决策 why/rejected、目标覆盖、去重。
// 这里不写链网/规则卡/档案；写入是图书管理员的下一步。

import { normalizeRawRefs } from '../work/raw-ref.js'

const LEVELS = new Set(['must', 'should', 'never'])
const OUTCOMES = new Set(['done', 'partial', 'abandoned', 'active'])
const PLACEHOLDER_WHY = /^(未说明|未提及|没有说明|不详|未知|无|n\/a|na)$/i

function str(v) { return String(v ?? '').trim() }

function checkDecisions(decisions, at, errors) {
  if (!Array.isArray(decisions)) { errors.push(at + ' decisions 不是数组'); return [] }
  const out = []
  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i] || {}
    const item = {
      d: str(d.d),
      why: str(d.why),
      rejected: Array.isArray(d.rejected) ? d.rejected.map(str).filter(Boolean) : [],
    }
    if (!item.d) errors.push(at + ' 有决策缺 d')
    if (!item.why || PLACEHOLDER_WHY.test(item.why)) errors.push(at + ' 有决策缺 why')
    if (!Array.isArray(d.rejected)) errors.push(at + ' 有决策缺 rejected 数组')
    out.push(item)
  }
  return out
}

export function validateChatCandidates(input) {
  const errors = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['提炼结果不是对象'], value: null }
  }
  const value = {
    chainNodes: [],
    rules: [],
    projects: [],
    notes: [],
  }

  if (input.chainNodes != null && !Array.isArray(input.chainNodes)) errors.push('chainNodes 不是数组')
  const seen = new Set()
  for (let i = 0; i < (Array.isArray(input.chainNodes) ? input.chainNodes.length : 0); i++) {
    const n = input.chainNodes[i] || {}
    const at = 'chainNodes[' + i + ']'
    const chain = str(n.chain) || '未分类'
    const title = str(n.title)
    if (!title) { errors.push(at + ' 缺 title'); continue }
    const key = chain + '|' + title
    if (seen.has(key)) continue
    seen.add(key)
    const outcome = OUTCOMES.has(n.outcome) ? n.outcome : 'active'
    if (n.outcome != null && !OUTCOMES.has(n.outcome)) errors.push(at + ' outcome 不合法')
    value.chainNodes.push({
      chain,
      title,
      state: str(n.state),
      outcome,
      decisions: checkDecisions(n.decisions ?? [], at, errors),
      artifacts: Array.isArray(n.artifacts) ? n.artifacts : [],
      rawIds: Array.isArray(n.rawIds) ? n.rawIds.map(str).filter(Boolean) : [],
      rawRefs: normalizeRawRefs(n.rawRefs),
    })
  }

  if (input.rules != null && !Array.isArray(input.rules)) errors.push('rules 不是数组')
  const ruleSeen = new Set()
  for (let i = 0; i < (Array.isArray(input.rules) ? input.rules.length : 0); i++) {
    const r = input.rules[i] || {}
    const at = 'rules[' + i + ']'
    const level = str(r.level)
    const when = str(r.when)
    const doText = str(r.do)
    if (!LEVELS.has(level)) { errors.push(at + ' level 只能是 must / should / never'); continue }
    if (!when) errors.push(at + ' 缺 when')
    if (!doText) errors.push(at + ' 缺 do')
    const key = level + '|' + when + '|' + doText
    if (ruleSeen.has(key)) continue
    ruleSeen.add(key)
    value.rules.push({ level, when, do: doText })
  }

  if (input.projects != null && !Array.isArray(input.projects)) errors.push('projects 不是数组')
  for (const p of Array.isArray(input.projects) ? input.projects : []) {
    const title = str(p?.title)
    if (!title) { errors.push('projects 里有条目缺 title'); continue }
    value.projects.push({ title, summary: str(p?.summary) })
  }

  value.notes = Array.isArray(input.notes) ? input.notes.map(str).filter(Boolean) : []
  return { ok: errors.length === 0, errors, value }
}

export function validateSettlementCandidates(input, { package: pkg = {} } = {}) {
  const errors = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['提炼结果不是对象'], value: null }
  }
  const value = {
    summary: typeof input.summary === 'string' ? input.summary : '',
    chainNodes: [],
    rulesDelta: { add: [], replace: [], retire: [] },
    archivePatch: typeof input.archivePatch === 'string' ? input.archivePatch : '',
    evidence: Array.isArray(input.evidence) ? input.evidence : [],
  }
  if (typeof input.summary !== 'string') errors.push('summary 不是字符串')
  if (typeof input.archivePatch !== 'string') errors.push('archivePatch 不是字符串')
  if (!Array.isArray(input.evidence)) errors.push('evidence 不是数组')

  if (!Array.isArray(input.chainNodes)) errors.push('chainNodes 不是数组')
  const seenGoals = new Set()
  for (let i = 0; i < (Array.isArray(input.chainNodes) ? input.chainNodes.length : 0); i++) {
    const n = input.chainNodes[i] || {}
    const at = 'chainNodes[' + i + ']'
    const goalId = str(n.goalId)
    const goal = str(n.goal)
    if (!goalId) errors.push(at + ' 缺 goalId')
    if (!goal) errors.push(at + ' 缺 goal')
    const outcome = str(n.outcome)
    if (!OUTCOMES.has(outcome)) errors.push(at + ' outcome 不合法')
    if (goalId) {
      if (seenGoals.has(goalId)) errors.push(at + ' goalId 重复：' + goalId)
      seenGoals.add(goalId)
    }
    value.chainNodes.push({
      chain: str(n.chain) || '项目',
      title: str(n.title) || goal,
      state: str(n.state) || (outcome === 'done' ? '已完成' : outcome === 'active' ? '进行中' : '已结束'),
      goalId,
      goal,
      outcome,
      decisions: checkDecisions(n.decisions ?? [], at, errors),
      artifacts: Array.isArray(n.artifacts) ? n.artifacts : [],
      rawIds: Array.isArray(n.rawIds) ? n.rawIds.map(str).filter(Boolean) : [],
      rawRefs: normalizeRawRefs(n.rawRefs),
    })
  }

  const need = Array.isArray(pkg.completedGoals) ? pkg.completedGoals.map(str).filter(Boolean) : []
  for (const id of need) {
    if (!seenGoals.has(id)) errors.push('完成目标没有链节点：' + id)
  }

  const rd = input.rulesDelta
  if (!rd || typeof rd !== 'object') errors.push('缺 rulesDelta')
  else {
    for (const k of ['add', 'replace', 'retire']) {
      if (!Array.isArray(rd[k])) errors.push('rulesDelta.' + k + ' 不是数组')
      else value.rulesDelta[k] = rd[k]
    }
    for (const r of Array.isArray(rd.add) ? rd.add : []) {
      if (!LEVELS.has(str(r?.level))) errors.push('rulesDelta.add 有非法 level')
      if (!str(r?.when)) errors.push('rulesDelta.add 有缺 when')
      if (!str(r?.do)) errors.push('rulesDelta.add 有缺 do')
    }
  }

  return { ok: errors.length === 0, errors, value }
}