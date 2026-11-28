// goals.js — 目标栈（current / paused / done）
//
// 规矩：
//   - 同一时间只有一个 current；其余在 paused 或 done
//   - 目标变更必须显式：旧目标写 outcome，再立新目标
//   - 子目标挂在 current.subGoals 下；完成的子目标可以结算，current 不压
//   - ad-hoc 目标 scope='ad-hoc'，产物进杂项链，不写项目链
import crypto from 'node:crypto'

export const SCOPES = ['project', 'ad-hoc']
export const GOAL_STATUS = ['active', 'paused', 'done', 'abandoned']

function nowIso() {
  return new Date().toISOString()
}

function clone(x) {
  return JSON.parse(JSON.stringify(x))
}

function uid(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex')
}

export function newGoal({
  id,
  title,
  scope = 'project',
  doneWhen = [],
  nonGoals = [],
  parent = null,
} = {}) {
  const t = String(title || '').trim()
  if (!t) throw new Error('目标缺 title')
  if (!SCOPES.includes(scope)) throw new Error('scope 只能是 project / ad-hoc')
  return {
    id: id || uid('G'),
    title: t,
    scope,
    status: 'active',
    doneWhen: Array.isArray(doneWhen) ? doneWhen.map(String) : [],
    nonGoals: Array.isArray(nonGoals) ? nonGoals.map(String) : [],
    parent: parent || null,
    subGoals: [],
    startedAt: nowIso(),
  }
}

function allGoals(state) {
  return [
    ...(state.current ? [state.current] : []),
    ...(Array.isArray(state.paused) ? state.paused : []),
    ...(Array.isArray(state.done) ? state.done : []),
    ...(state.current?.subGoals || []),
  ]
}

function assertUnique(state, goal) {
  const hit = allGoals(state).find((g) => g.id === goal.id)
  if (hit) throw new Error('目标 id 重复：' + goal.id)
}

function event(state, type, goal, extra = {}) {
  state.history ??= []
  state.history.push({ at: nowIso(), type, goalId: goal?.id || '', title: goal?.title || '', ...extra })
  if (state.history.length > 500) state.history = state.history.slice(-500)
}

export function startGoal(state, goal, { reason = '' } = {}) {
  const s = clone(state)
  const g = clone(goal)
  assertUnique(s, g)

  if (s.current) {
    const old = s.current
    old.status = 'paused'
    old.pausedAt = nowIso()
    old.pauseReason = reason || '切换到新目标'
    s.paused.push(old)
    event(s, 'paused', old, { reason: old.pauseReason })
    s.current = null
  }

  g.status = 'active'
  g.startedAt = g.startedAt || nowIso()
  s.current = g
  event(s, 'started', g, { reason })
  s.updatedAt = nowIso()
  return s
}

export function pauseGoal(state, reason = '') {
  const s = clone(state)
  if (!s.current) throw new Error('没有 current 目标可暂停')
  const g = s.current
  g.status = 'paused'
  g.pausedAt = nowIso()
  g.pauseReason = String(reason || '手动暂停')
  s.paused.push(g)
  s.current = null
  event(s, 'paused', g, { reason: g.pauseReason })
  s.updatedAt = nowIso()
  return s
}

export function resumeGoal(state, id, { reason = '' } = {}) {
  const s = clone(state)
  const idx = s.paused.findIndex((g) => g.id === id)
  if (idx < 0) throw new Error('paused 里没有这个目标：' + id)

  if (s.current) {
    const cur = s.current
    cur.status = 'paused'
    cur.pausedAt = nowIso()
    cur.pauseReason = '恢复其他目标'
    s.paused.push(cur)
    event(s, 'paused', cur, { reason: cur.pauseReason })
    s.current = null
  }

  const [g] = s.paused.splice(idx, 1)
  g.status = 'active'
  g.resumedAt = nowIso()
  s.current = g
  event(s, 'resumed', g, { reason })
  s.updatedAt = nowIso()
  return s
}

export function completeGoal(state, id, outcome = 'done') {
  const s = clone(state)
  if (!['done', 'abandoned'].includes(outcome)) throw new Error('outcome 只能是 done / abandoned')

  let g = null
  if (s.current && s.current.id === id) {
    g = s.current
    s.current = null
  } else {
    const idx = s.paused.findIndex((x) => x.id === id)
    if (idx >= 0) g = s.paused.splice(idx, 1)[0]
  }
  if (!g) throw new Error('找不到目标：' + id)

  g.status = outcome
  g.outcome = outcome
  g.doneAt = nowIso()
  s.done.push(g)
  event(s, outcome, g)
  s.updatedAt = nowIso()
  return s
}

/** 目标变更：旧目标标 abandoned，再立新目标。 */
export function changeGoal(state, goal, reason = '') {
  let s = clone(state)
  if (s.current) {
    const old = s.current
    old.status = 'abandoned'
    old.outcome = 'abandoned'
    old.doneAt = nowIso()
    old.changeReason = String(reason || '')
    s.done.push(old)
    event(s, 'changed', old, { reason: old.changeReason })
    s.current = null
  }
  s = startGoal(s, goal, { reason: '目标变更：' + (reason || '') })
  return s
}

export function addSubGoal(state, { title, doneWhen = [] } = {}) {
  const s = clone(state)
  if (!s.current) throw new Error('没有 current 目标，不能加子目标')
  const t = String(title || '').trim()
  if (!t) throw new Error('子目标缺 title')
  const g = {
    id: uid('S'),
    title: t,
    status: 'active',
    doneWhen: Array.isArray(doneWhen) ? doneWhen.map(String) : [],
    startedAt: nowIso(),
  }
  s.current.subGoals ??= []
  s.current.subGoals.push(g)
  event(s, 'subgoal_added', s.current, { subGoalId: g.id, subGoalTitle: g.title })
  s.updatedAt = nowIso()
  return s
}

export function completeSubGoal(state, id, outcome = 'done') {
  const s = clone(state)
  if (!s.current) throw new Error('没有 current 目标')
  const g = (s.current.subGoals || []).find((x) => x.id === id)
  if (!g) throw new Error('找不到子目标：' + id)
  g.status = outcome
  g.outcome = outcome
  g.doneAt = nowIso()
  event(s, 'subgoal_' + outcome, s.current, { subGoalId: g.id, subGoalTitle: g.title })
  s.updatedAt = nowIso()
  return s
}

function goalErrors(g, where) {
  const errs = []
  if (!g || typeof g !== 'object') return [where + ' 不是对象']
  if (!String(g.id || '').trim()) errs.push(where + ' 缺 id')
  if (!String(g.title || '').trim()) errs.push(where + ' 缺 title')
  if (!SCOPES.includes(g.scope)) errs.push(where + ' scope 不合法：' + g.scope)
  if (!GOAL_STATUS.includes(g.status)) errs.push(where + ' status 不合法：' + g.status)
  return errs
}

export function validateState(state) {
  const errors = []
  if (!state || typeof state !== 'object') return { ok: false, errors: ['状态不是对象'] }
  if (!String(state.projectId || '').trim()) errors.push('缺 projectId')
  if (!String(state.sessionId || '').trim()) errors.push('缺 sessionId')
  if (state.current !== null && state.current !== undefined) errors.push(...goalErrors(state.current, 'current'))
  if (!Array.isArray(state.paused)) errors.push('paused 不是数组')
  if (!Array.isArray(state.done)) errors.push('done 不是数组')

  const ids = new Set()
  for (const g of allGoals(state)) {
    if (!g || !g.id) continue
    if (ids.has(g.id)) errors.push('目标 id 重复：' + g.id)
    ids.add(g.id)
  }
  for (const g of state.paused || []) {
    if (g.status !== 'paused') errors.push('paused 里的目标状态不是 paused：' + g.id)
  }
  for (const g of state.done || []) {
    if (!['done', 'abandoned'].includes(g.status)) errors.push('done 里的目标状态不对：' + g.id)
  }
  if (state.current && state.current.status !== 'active') errors.push('current 目标状态不是 active')
  return { ok: errors.length === 0, errors }
}

export function summary(state) {
  const cur = state.current
  const subs = cur?.subGoals || []
  return {
    current: cur ? { id: cur.id, title: cur.title, scope: cur.scope, doneWhen: cur.doneWhen || [] } : null,
    subGoals: subs.map((g) => ({ id: g.id, title: g.title, status: g.status })),
    paused: (state.paused || []).map((g) => ({ id: g.id, title: g.title })),
    done: (state.done || []).map((g) => ({ id: g.id, title: g.title, outcome: g.outcome || g.status, doneAt: g.doneAt })),
  }
}