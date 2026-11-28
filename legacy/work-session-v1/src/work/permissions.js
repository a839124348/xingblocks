// work/permissions.js — 工作会话的权限模式
//
// 参照 ZCode 的分层：模式决定“要不要问”，工具风险决定“问得多严”，
// 预检只负责硬拦截（项目档案/.session/项目外路径/系统级危险命令）。
// 预检拦截不是审批拒绝，两者不能混在一起。
import { PreflightBlockedError } from '../agent/preflight.js'

export const PERMISSION_MODES = [
  { id: 'plan', label: '只读', hint: '只看不改；写入和执行命令会被拒绝' },
  { id: 'build', label: '标准', hint: '读自动；改文件、执行命令前询问' },
  { id: 'edit', label: '自动编辑', hint: '项目内改文件直接做；执行命令前询问' },
  { id: 'yolo', label: '完全访问', hint: '不再询问；硬性安全拦截仍然生效' },
]

const MODE_IDS = new Set(PERMISSION_MODES.map((m) => m.id))
export const DEFAULT_MODE = 'edit'

const READ_TOOLS = new Set([
  'list_dir', 'read_file', 'grep', 'glob', 'git_status', 'git_diff',
  'web_search', 'web_fetch', 'subagent', 'subagent_many',
])
const STATE_TOOLS = new Set(['work_task', 'work_goal', 'work_decision', 'work_rule'])
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'move_file', 'screenshot'])
const DESTRUCTIVE_TOOLS = new Set(['delete_file'])
const EXEC_TOOLS = new Set(['run_command', 'run_node'])
const NETWORK_TOOLS = new Set(['mcp_list', 'mcp_call'])

export class PermissionDeniedError extends Error {
  constructor(reason) {
    super(reason)
    this.name = 'PermissionDeniedError'
    this.code = 'PERMISSION_DENIED'
  }
}

export function normalizeMode(mode) {
  return MODE_IDS.has(String(mode || '')) ? String(mode) : DEFAULT_MODE
}

export function modeInfo(mode) {
  const id = normalizeMode(mode)
  return PERMISSION_MODES.find((m) => m.id === id) || PERMISSION_MODES.find((m) => m.id === DEFAULT_MODE)
}

/** 工具的真实风险类别；工具元数据里的 risk 只在没命中内置表时兜底。 */
export function riskOf(name, metaRisk = '') {
  const n = String(name || '')
  if (READ_TOOLS.has(n)) return 'read'
  if (STATE_TOOLS.has(n)) return 'state'
  if (DESTRUCTIVE_TOOLS.has(n)) return 'destructive'
  if (EXEC_TOOLS.has(n)) return 'exec'
  if (WRITE_TOOLS.has(n)) return 'write'
  if (NETWORK_TOOLS.has(n) || n.startsWith('mcp__')) return 'network'
  const r = String(metaRisk || '')
  if (['read', 'write', 'exec', 'network', 'state', 'destructive'].includes(r)) return r
  return 'write'
}

const RISK_LABEL = {
  read: '只读',
  state: '会话状态',
  write: '写文件',
  destructive: '删除文件',
  exec: '执行命令',
  network: '联网/MCP',
}

function allow(risk) {
  return { decision: 'allow', risk, reason: '' }
}

function ask(risk, reason) {
  return { decision: 'ask', risk, reason }
}

function deny(risk, reason) {
  return { decision: 'deny', risk, reason }
}

/**
 * 判断一个工具在当前模式下是 allow / ask / deny。
 * 预检不在这里做；调用方先过预检的硬拦截，再来问这个函数。
 */
export function decidePermission({ mode, name, allowedTools = null, metaRisk = '' } = {}) {
  const m = normalizeMode(mode)
  const risk = riskOf(name, metaRisk)
  const granted = typeof allowedTools?.has === 'function'
    ? allowedTools.has(String(name))
    : Array.isArray(allowedTools) && allowedTools.includes(String(name))

  // 只读工具在任何模式下都不打扰。
  if (risk === 'read') return allow(risk)
  // 只读模式：除了读，全部拒绝（不是“问一下”）。
  if (m === 'plan') return deny(risk, '只读模式不允许' + RISK_LABEL[risk])
  // 完全访问：交给预检；预检不拦就放行。
  if (m === 'yolo') return allow(risk)
  // 会话状态（目标/任务/决策/规则）只有平台内部工具会改，默认放行。
  if (risk === 'state') return allow(risk)
  // 项目里已经批准过这个工具，就不再重复问。
  if (granted) return allow(risk)
  // 自动编辑：项目内文件写入直接做；删除、执行、联网仍然要问。
  if (m === 'edit' && risk === 'write') return allow(risk)
  const label = modeInfo(m).label
  return ask(risk, label + '模式：' + RISK_LABEL[risk] + '前需要确认')
}

export { PreflightBlockedError }