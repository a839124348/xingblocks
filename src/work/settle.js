// settle.js — 结算器注册表（可替换的压缩/结算策略）
//
// 宿主只提供检查点、原子写、链网写入；怎么归纳由结算器决定。
// 默认结算器是确定性的，不调用 LLM；自定义结算器可以接模型。
import { validateState } from './goals.js'

const registry = new Map()

export function registerSettler(name, fn) {
  const id = String(name || '').trim()
  if (!id) throw new Error('结算器缺 name')
  if (typeof fn !== 'function') throw new Error('结算器必须是函数')
  registry.set(id, fn)
  return id
}

export function listSettlers() {
  return [...registry.keys()]
}

export function getSettler(name) {
  return registry.get(String(name || '')) || null
}

function findGoal(state, id) {
  const inDone = (state.done || []).find((g) => g.id === id)
  if (inDone) return inDone
  const sub = (state.current?.subGoals || []).find((g) => g.id === id)
  if (sub) return sub
  return null
}

/** 默认结算器：一目标一链节点，写链时按天合并，确定性，不调 LLM。 */
export function defaultSettler({ state, completedGoals = [], checkpointId = '' } = {}) {
  const nodes = []
  for (const id of completedGoals) {
    const g = findGoal(state, id)
    if (!g) continue
    // 未完成目标的段压缩会把决策移进 segments；完结时并回来，链节点不能丢因。
    const fromSegments = (state.segments || [])
      .filter((s) => s.goalId === g.id)
    const fromActive = (state.activeDecisions || [])
      .filter((d) => !d.goalId || d.goalId === g.id)
    const seen = new Set()
    const decisions = [...fromSegments.flatMap((s) => s.decisions || []), ...fromActive]
      .map((d) => ({ d: String(d.d || ''), why: String(d.why || ''), rejected: Array.isArray(d.rejected) ? d.rejected.map(String) : [] }))
      .filter((d) => {
        if (!d.d) return false
        const key = d.d + '\u0000' + d.why
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .filter((d) => d.why)
    const rawIds = [...new Set(fromSegments.flatMap((s) => Array.isArray(s.rawIds) ? s.rawIds.map(String) : []))]
    nodes.push({
      goalId: g.id,
      goal: g.title,
      outcome: g.outcome || g.status || 'done',
      decisions,
      artifacts: [],
      rawIds,
      status: 'active',
    })
  }
  const summaryParts = nodes.map((n) => {
    const ds = n.decisions.length
      ? '；决策：' + n.decisions.map((d) => d.d + (d.why ? '（原因：' + d.why + '）' : '')).join('；')
      : ''
    return '完成：' + n.goal + ds
  })
  return {
    checkpointId,
    completedGoals: nodes.map((n) => n.goalId),
    chainNodes: nodes,
    rulesDelta: { add: [], replace: [], retire: [] },
    archivePatch: nodes.length ? '### 进度更新\n' + nodes.map((n) => '- 完成：' + n.goal).join('\n') : '',
    summary: summaryParts.length ? summaryParts.join(' / ') : '没有完成的目标',
    evidence: [],
  }
}

registerSettler('default', defaultSettler)

export function validateSettlement(pkg) {
  const errors = []
  if (!pkg || typeof pkg !== 'object') return { ok: false, errors: ['结算包不是对象'] }
  if (!String(pkg.checkpointId || '').trim()) errors.push('缺 checkpointId')
  if (!Array.isArray(pkg.completedGoals)) errors.push('completedGoals 不是数组')
  if (!Array.isArray(pkg.chainNodes)) errors.push('chainNodes 不是数组')
  if (!pkg.rulesDelta || typeof pkg.rulesDelta !== 'object') errors.push('缺 rulesDelta')
  else for (const k of ['add', 'replace', 'retire']) {
    if (!Array.isArray(pkg.rulesDelta[k])) errors.push('rulesDelta.' + k + ' 不是数组')
  }
  if (typeof pkg.archivePatch !== 'string') errors.push('archivePatch 不是字符串')
  if (typeof pkg.summary !== 'string') errors.push('summary 不是字符串')
  if (!Array.isArray(pkg.evidence)) errors.push('evidence 不是数组')

  for (let i = 0; i < (pkg.chainNodes || []).length; i++) {
    const n = pkg.chainNodes[i]
    const at = 'chainNodes[' + i + ']'
    if (!n || typeof n !== 'object') { errors.push(at + ' 不是对象'); continue }
    if (!String(n.goalId || '').trim()) errors.push(at + ' 缺 goalId')
    if (!String(n.goal || '').trim()) errors.push(at + ' 缺 goal')
    if (!['done', 'partial', 'abandoned', 'active'].includes(n.outcome)) errors.push(at + ' outcome 不合法')
    if (!Array.isArray(n.decisions)) errors.push(at + ' decisions 不是数组')
    for (const d of n.decisions || []) {
      if (!String(d?.d || '').trim()) errors.push(at + ' 有决策缺 d')
      if (!String(d?.why || '').trim()) errors.push(at + ' 有决策缺 why')
      if (!Array.isArray(d?.rejected)) errors.push(at + ' 有决策缺 rejected 数组')
    }
    if (!Array.isArray(n.artifacts)) errors.push(at + ' artifacts 不是数组')
    if (!Array.isArray(n.rawIds)) errors.push(at + ' rawIds 不是数组')
  }

  const covered = new Set((pkg.chainNodes || []).map((n) => n.goalId))
  for (const id of pkg.completedGoals || []) {
    if (!covered.has(id)) errors.push('完成目标没有链节点：' + id)
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 跑一次结算。
 * @param {object} input { state, completedGoals, checkpointId, context }
 * @param {object} opts  { settler: 'default' | 自定义名 }
 */
export function settle(input = {}, { settler = 'default' } = {}) {
  const v = validateState(input.state)
  if (!v.ok) throw new Error('目标状态不合法：' + v.errors.join('；'))
  const fn = getSettler(settler)
  if (!fn) throw new Error('没有这个结算器：' + settler + '（可用：' + listSettlers().join(', ') + '）')

  const pkg = fn({
    ...input,
    completedGoals: Array.isArray(input.completedGoals) ? input.completedGoals : [],
  })
  const sv = validateSettlement(pkg)
  if (!sv.ok) throw new Error('结算包不合法：' + sv.errors.join('；'))
  return pkg
}