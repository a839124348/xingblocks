// work/tasks.js — 工作会话的任务队列
//
// 目标（Goal）是方向；任务（Task）是可执行的一步。
// 存项目 .session/tasks.json，只追加历史不在这里，状态更新覆盖写。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const STATUS = new Set(['todo', 'doing', 'blocked', 'done'])
const UNRESOLVED = /(未解决|无法|不能删除|禁删|被拒|残留|占位|作废|Error:|失败[:：]|exit [1-9])/i

export function hasUnresolvedEvidence(text) {
  return UNRESOLVED.test(String(text || ''))
}

export function tasksFile(dir) {
  return path.join(dir, '.session', 'tasks.json')
}

function nowIso() { return new Date().toISOString() }

function atomicWrite(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

export function loadTasks(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(tasksFile(dir), 'utf8'))
    return Array.isArray(j?.tasks) ? j.tasks : []
  } catch { return [] }
}

export function saveTasks(dir, tasks) {
  const clean = (Array.isArray(tasks) ? tasks : []).map((t) => ({
    id: String(t.id || ''),
    goalId: String(t.goalId || ''),
    title: String(t.title || ''),
    status: STATUS.has(t.status) ? t.status : 'todo',
    dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [],
    evidence: Array.isArray(t.evidence) ? t.evidence.map(String) : [],
    nextAction: String(t.nextAction || ''),
    blockedReason: String(t.blockedReason || ''),
    createdAt: String(t.createdAt || nowIso()),
    updatedAt: String(t.updatedAt || nowIso()),
  })).filter((t) => t.id && t.title)
  atomicWrite(tasksFile(dir), { version: 1, tasks: clean })
  return clean
}

export function listTasks(dir, { goalId = '' } = {}) {
  const all = loadTasks(dir)
  return goalId ? all.filter((t) => !t.goalId || t.goalId === String(goalId)) : all
}

export function addTask(dir, { goalId = '', title = '', dependsOn = [], nextAction = '' } = {}) {
  const text = String(title || '').trim()
  if (!text) throw new Error('任务标题不能为空')
  const all = loadTasks(dir)
  const rec = {
    id: 'T-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
    goalId: String(goalId || ''),
    title: text,
    status: 'todo',
    dependsOn: (Array.isArray(dependsOn) ? dependsOn : []).map(String).filter(Boolean),
    evidence: [],
    nextAction: String(nextAction || ''),
    blockedReason: '',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
  all.push(rec)
  saveTasks(dir, all)
  return rec
}

export function updateTask(dir, id, patch = {}) {
  const key = String(id || '')
  const all = loadTasks(dir)
  const idx = all.findIndex((t) => t.id === key)
  if (idx < 0) throw new Error('没有这个任务：' + key)
  const t = { ...all[idx] }
  if (patch.title != null) {
    const title = String(patch.title).trim()
    if (!title) throw new Error('任务标题不能为空')
    t.title = title
  }
  if (patch.status != null) {
    if (!STATUS.has(patch.status)) throw new Error('任务状态只能是 todo / doing / blocked / done')
    t.status = patch.status
  }
  if (patch.dependsOn != null) t.dependsOn = (Array.isArray(patch.dependsOn) ? patch.dependsOn : []).map(String).filter(Boolean)
  if (patch.evidence != null) {
    const add = (Array.isArray(patch.evidence) ? patch.evidence : [patch.evidence]).map(String).filter(Boolean)
    t.evidence = [...new Set([...(t.evidence || []), ...add])]
  }
  if (patch.nextAction != null) t.nextAction = String(patch.nextAction)
  if (patch.blockedReason != null) t.blockedReason = String(patch.blockedReason)
  if (t.status === 'blocked' && !t.blockedReason) t.blockedReason = '未说明'
  t.updatedAt = nowIso()
  all[idx] = t
  saveTasks(dir, all)
  return t
}

export function removeTask(dir, id) {
  const all = loadTasks(dir)
  const next = all.filter((t) => t.id !== String(id || ''))
  if (next.length === all.length) throw new Error('没有这个任务')
  saveTasks(dir, next)
  return true
}

/**
 * 审计已完成的假任务：evidence 里自己写着未解决/禁删/残留/占位/作废/失败的，
 * 说明并没有真正完成。重新打开为 todo，并把下一步写成可执行动作。
 */
export function auditUnresolvedTasks(dir, { goalId = '' } = {}) {
  const all = loadTasks(dir)
  const reopened = []
  for (const t of all) {
    if (t.status !== 'done') continue
    if (goalId && t.goalId && t.goalId !== String(goalId)) continue
    const bad = (t.evidence || []).filter((e) => hasUnresolvedEvidence(e))
    if (!bad.length) continue
    t.status = 'todo'
    t.nextAction = '重新处理 evidence 里的未解决项；档案重复标题先用 list_sections 看 occurrence，再用 dedupe_sections/delete_section 清理，不要再用占位/作废声明'
    t.updatedAt = nowIso()
    reopened.push(t)
  }
  if (reopened.length) saveTasks(dir, all)
  return reopened
}

export function taskSummary(dir, { goalId = '' } = {}) {
  const list = listTasks(dir, { goalId })
  const counts = { todo: 0, doing: 0, blocked: 0, done: 0, total: list.length }
  for (const t of list) counts[t.status] = (counts[t.status] || 0) + 1
  return { counts, tasks: list }
}