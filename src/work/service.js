// service.js — 工作会话服务
//
// 把 project / goals / rules / session 拼成一个可被 HTTP/UI 调用的面。
// 一次只开一个工作会话；切项目 = 重新 open。
import fs from 'node:fs'
import path from 'node:path'
import { openProject, createProject, saveRules, saveCurrent, scanProjects, findProject } from './project.js'
import {
  newGoal, startGoal, pauseGoal, resumeGoal, completeGoal, changeGoal,
  addSubGoal, completeSubGoal, summary, validateState,
} from './goals.js'
import { addRule, replaceRule, retireRule, renderRules, ruleBudget } from './rules.js'
import { appendTurn, readTurns, readTurnsByIds } from './session.js'
import { settle as runSettle, writeCheckpoint, listCheckpoints, loadCheckpoint } from './archive.js'
import { buildWorkMessages, buildWorkHead, buildWorkAnchor } from './chat.js'
import { normalizeAttachments, attachmentSummary, contentTokens, textWithAttachments } from '../attachments.js'
import { AgentRunner } from '../agent/runner.js'
import { resolveStepLimit } from '../agent/limits.js'
import { ApprovalBroker } from '../agent/approval.js'
import { collectLocalTools, localToolDefs, localToolMeta, runLocalTool } from '../agent/local-tools.js'
import { WORKSPACE_TOOL_DEFS, WORKSPACE_TOOL_META, WORKSPACE_READ_NAMES, runWorkspaceTool } from '../agent/workspace-tools.js'
import { SCREENSHOT_TOOL, SCREENSHOT_META, screenshotPage } from '../agent/browser-tools.js'
import { MCP_LIST_TOOL, MCP_CALL_TOOL, MCP_META, McpManager } from '../agent/mcp.js'
import { SUBAGENT_TOOL, SUBAGENT_MANY_TOOL, runSubagent, runSubagentMany } from '../agent/subagent.js'
import { CHAIN_SEARCH_TOOL, MEMORY_RECALL_TOOL, runChainSearch, runMemoryRecall } from './memory-port.js'
import { Registry } from '../registry.js'
import { WebProviders } from '../web/providers.js'
import { WEB_TOOL_DEFS, runWebTool } from '../web/tools.js'
import { loadSettings, publicWeb } from '../settings.js'
import { listTasks, addTask, updateTask, removeTask, taskSummary, auditUnresolvedTasks } from './tasks.js'
import { WORK_TASK_TOOL, runWorkTaskTool } from './task-tool.js'
import {
  WORK_GOAL_TOOL, WORK_DECISION_TOOL, WORK_RULE_TOOL,
  runWorkGoalTool, runWorkDecisionTool, runWorkRuleTool,
} from './plan-tools.js'
import { backupBeforeWrite, recordWrite, rollbackRun, writeSummary } from './write-journal.js'
import { appendWorkEvent, readWorkEvents } from './events.js'
import { inspectAnswer } from './guard.js'
import { PROJECT_ARCHIVE_TOOL, runProjectArchiveTool } from './archive-tool.js'
import { snapshotTree, diffSnapshot } from './tree-snapshot.js'
import { getTemplate, listTemplates } from './templates.js'
import { assessTool } from '../agent/preflight.js'
import { buildApprovalPreview } from '../agent/preview.js'
import {
  PERMISSION_MODES, DEFAULT_MODE, normalizeMode, modeInfo, decidePermission,
  PermissionDeniedError, PreflightBlockedError,
} from './permissions.js'
import { RunLock } from './run-lock.js'
import { captureProtected, restoreProtected } from './protected-guard.js'
import { appendArchivePatchToDir, setProjectStatusFile } from './alignment.js'
import { makeRawRef, normalizeRawRefs, formatRawRef } from './raw-ref.js'

function titleOf(archive) {
  return (String(archive || '').match(/^#\s+(.+)$/m) || [])[1] || ''
}

function statusOf(archive) {
  return (String(archive || '').match(/状态：([^|\n]+)/) || [])[1]?.trim() || ''
}

function taskStatusText(status) {
  return status === 'done' ? '完成' : status === 'doing' ? '进行中' : status === 'blocked' ? '阻塞' : '待办'
}

function projectIdOf(archive) {
  return (String(archive || '').match(/项目编号：([^\s|]+)/) || [])[1] || ''
}

function visibleTurns(a) {
  const compacted = new Set(a.current?.compactedGoals || [])
  const compactedTurns = new Set(a.current?.compactedTurnIds || [])
  return readTurns(a.paths.transcript).turns.filter((t) =>
    !(t.goalId && compacted.has(t.goalId)) && !compactedTurns.has(t.id))
}

function uncompactedTurns(a, goalId = '') {
  const compacted = new Set(a.current?.compactedTurnIds || [])
  return readTurns(a.paths.transcript).turns.filter((t) =>
    !compacted.has(t.id) && (!goalId || t.goalId === goalId))
}

function uniqStrings(list, max = 20) {
  const out = []
  const seen = new Set()
  for (const x of list || []) {
    const s = String(x || '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= max) break
  }
  return out
}

/** 从检查点消息里还原最近一次运行的工具轨迹，给中断后的页面看。 */
function toolTrailFromMessages(messages = []) {
  const calls = new Map()
  const out = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) {
        const id = String(c.id || '')
        if (!id) continue
        let args = {}
        try { args = JSON.parse(c.function?.arguments || '{}') } catch { args = {} }
        calls.set(id, { callId: id, name: c.function?.name || '' })
        calls.get(id).args = args
      }
    } else if (m?.role === 'tool') {
      const hit = calls.get(String(m.tool_call_id || ''))
      if (!hit) continue
      const text = String(m.content || '')
      out.push({
        callId: hit.callId,
        name: hit.name,
        args: hit.args || {},
        preview: text.slice(0, 500),
        denied: text.startsWith('[审批拒绝]'),
      })
    }
  }
  return out.slice(-20)
}

function buildSegmentText(cur, { done, why, rejected, open, next, rounds }) {
  const parts = []
  parts.push(`「${cur.title}」本段推进 ${rounds} 轮`)
  if (done.length) parts.push('完成：' + done.join('；'))
  if (why.length) parts.push('决策与原因：' + why.join('；'))
  if (rejected.length) parts.push('已放弃：' + rejected.join('；'))
  if (open.length) parts.push('仍开放：' + open.join('；'))
  if (next.length) parts.push('下一步：' + next.join('；'))
  return parts.join('。').slice(0, 2400)
}

function addWorkingSummary(old, text) {
  const line = String(text || '').trim()
  if (!line) return String(old || '')
  const lines = String(old || '').split('\n').filter(Boolean)
  lines.push('- ' + line)
  while (lines.length > 20) lines.shift()
  let s = lines.join('\n')
  if (s.length > 4000) s = s.slice(-4000)
  return s
}

/** 兼容旧调用：真正落盘在 alignment.js。 */
export function applyArchivePatch(file, patch) {
  const body = String(patch || '').trim()
  if (!body) return false
  return appendArchivePatchToDir(path.dirname(file), body).changed
}

function setProjectStatus(file, status) {
  return setProjectStatusFile(path.dirname(file), status).changed
}

export class WorkService {
  constructor({ root = '', window = 0, bus = null, blocksDir = '', mcpConfig = '', archiveWriter = appendArchivePatchToDir } = {}) {
    this.root = root
    this.window = Number(window) || Number(process.env.XINGBLOCKS_WORK_WINDOW) || 1_000_000
    this.active = null
    this.bus = bus
    this.mcp = new McpManager({ configFile: mcpConfig })
    this.runs = new RunLock()
    this._runAbort = null
    this.archiveWriter = typeof archiveWriter === 'function' ? archiveWriter : appendArchivePatchToDir
    this._allowedTools = new Set()
    this._permissionMode = DEFAULT_MODE
    this._staleApprovals = []
    this.approvals = new ApprovalBroker({ onChange: () => this._persistApprovals() })
    this.registry = null
    this.localTools = []
    this.localToolError = ''
    if (blocksDir) {
      try {
        this.registry = new Registry()
        const sc = this.registry.scan(blocksDir)
        if (!sc.ok) this.localToolError = (sc.errors || []).join('；')
        this.localTools = collectLocalTools(this.registry)
      } catch (e) {
        this.localToolError = e.message || String(e)
      }
    }
  }

  // 兼容旧测试/旧调用：外部仍可读写 _runActive，但底层统一走 RunLock。
  get _runActive() {
    return this.runs.active
  }

  set _runActive(value) {
    if (value) {
      if (!this.runs.active) this.runs.begin({ runId: 'legacy-' + Date.now().toString(36), kind: 'legacy' })
    } else {
      this.runs.end()
    }
  }

  _assertIdle(action = '操作') {
    this.runs.assertIdle(action)
  }

  _beginRun({ runId, kind = 'chat', goalId = '' } = {}) {
    return this.runs.begin({ runId, kind, goalId })
  }

  _endRun(runId = '') {
    return this.runs.end(runId)
  }

  /** 用户点“停止”：中断当前工作会话，保留 agent-state，之后可续跑或放弃。 */
  abortRun(reason = '用户停止') {
    const ctrl = this._runAbort
    if (!ctrl || ctrl.signal.aborted) return { ok: false, error: '没有正在运行的工作会话' }
    try { ctrl.abort(new Error(reason)) } catch { /* 已中断 */ }
    return { ok: true, stopping: true }
  }

  _readText(file) {
    try { return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null } catch { return null }
  }

  _restoreText(file, text) {
    if (text == null) {
      try { fs.rmSync(file, { force: true }) } catch { /* ignore */ }
      return
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.' + process.pid + '.rollback.tmp'
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  }

  _agentFile(a) {
    return path.join(a.dir, '.session', 'agent-state.json')
  }

  _readAgentState(a) {
    try { return JSON.parse(fs.readFileSync(this._agentFile(a), 'utf8')) } catch { return null }
  }

  _writeAgentState(a, patch = {}) {
    try {
      const file = this._agentFile(a)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.' + process.pid + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        ...patch,
      }, null, 1) + '\n', 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      this.bus?.emit?.('work:agent-state-error', { error: e.message })
    }
  }

  /**
   * 压缩、结算、换目标后，旧的 agent-state 已经和固定头对不上。
   * 不假装还能续跑：标成 discarded 并清空 messages，用户重新发一句即可。
   */
  _invalidateRunState(a, reason = '') {
    const st = this._readAgentState(a)
    const status = String(st?.status || '')
    if (!st || !['running', 'interrupted'].includes(status)) return false
    this._writeAgentState(a, {
      ...st,
      status: 'discarded',
      messages: [],
      invalidReason: String(reason || '上下文已变化，旧运行不能继续'),
      discardedAt: new Date().toISOString(),
    })
    this._logWorkEvent(a, {
      type: 'run.invalidated',
      runId: String(st.runId || ''),
      reason: String(reason || '上下文已变化，旧运行不能继续'),
    })
    return true
  }

  /** 续跑前重建固定头：用当前规则/任务/决策/目标替换旧 system，不沿用旧头。 */
  _resumeMessages(a, st) {
    const messages = Array.isArray(st?.messages) ? st.messages : []
    if (!messages.length) return []
    let checkpoint = null
    try {
      if (a.current.lastCheckpoint) checkpoint = loadCheckpoint(a.paths.checkpoints, a.current.lastCheckpoint)
    } catch { /* 检查点坏了不影响续跑 */ }
    const head = buildWorkHead({
      project: { id: projectIdOf(a.archive), title: titleOf(a.archive) },
      current: a.current,
      rules: a.rules,
      checkpoint,
      workingSummary: this._summaryForCurrent(a),
      activeDecisions: a.current.activeDecisions || [],
      tasks: listTasks(a.dir, { goalId: a.current.current?.id || '' }),
      workspace: this.localTools.length ? a.dir : '',
      systemAppend: this._systemAppend(),
    })
    const rest = (messages[0]?.role === 'system' ? messages.slice(1) : messages)
      .map((m) => ({ ...m }))
    const anchor = buildWorkAnchor(a.current, new Date())
    let target = -1
    for (let i = rest.length - 1; i >= 0; i -= 1) {
      if (rest[i]?.role === 'user' && typeof rest[i].content === 'string' && rest[i].content.includes('【当前锚点】')) {
        target = i
        break
      }
    }
    if (target < 0) {
      for (let i = rest.length - 1; i >= 0; i -= 1) {
        if (rest[i]?.role === 'user' && typeof rest[i].content === 'string') {
          target = i
          break
        }
      }
    }
    if (target >= 0) {
      const old = String(rest[target].content)
      const base = String(st.text || old).replace(/\n\n【当前锚点】[\s\S]*$/, '')
      rest[target].content = base + (anchor ? '\n\n' + anchor : '')
    }
    return [{ role: 'system', content: head }, ...rest]
  }

  /** 摘要按目标隔离；旧数据只有 workingSummary 时继续兼容。 */
  _summaryForCurrent(a) {
    const gid = a?.current?.current?.id || ''
    if (!gid) return String(a?.current?.workingSummary || '')
    const map = a?.current?.goalSummaries
    if (map && Object.prototype.hasOwnProperty.call(map, gid)) return String(map[gid] || '')
    return String(a?.current?.workingSummary || '')
  }

  _mergeUsage(total, next) {
    if (!next || typeof next !== 'object') return total
    for (const k of [
      'prompt_tokens', 'completion_tokens', 'total_tokens',
      'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
      'cache_read_input_tokens', 'cache_creation_input_tokens',
    ]) {
      if (next[k] != null) total[k] = (Number(total[k]) || 0) + Number(next[k])
    }
    return total
  }

  /** 模型做完一小步就收尾时，只要任务队列还有活，就再推它一轮。 */
  _shouldContinue(result, a, goalId) {
    if (!result || result.stopReason !== 'end') return false
    const text = String(result.text || '').trim()
    if (!text) return false
    if (/[？?]\s*$/.test(text)) return false
    if (/(需要你|请你|请确认|要不要|等你|由你决定|先告诉我|你希望)/.test(text)) return false
    if ((result.toolResults || []).some((r) => !r.ok && /审批|权限|预检|拒绝|安全拦截/.test(String(r.text || '')))) return false
    const tasks = listTasks(a.dir, { goalId }).filter((t) => ['todo', 'doing'].includes(String(t.status)))
    if (tasks.length) return true
    return /(下一步|接下来|尚未完成|还没做|未完成|待办)/.test(text)
  }

  _continueMessage(a, goalId) {
    const tasks = listTasks(a.dir, { goalId }).filter((t) => ['todo', 'doing'].includes(String(t.status)))
    if (!tasks.length) {
      return '【继续】你刚才说的下一步还没有执行。不要汇报、不要总结，直接调用工具继续做；做完给证据和结果。'
    }
    const list = tasks.slice(0, 8).map((t) => {
      const next = t.nextAction ? '（下一步：' + t.nextAction + '）' : ''
      return `- [${t.status}] ${t.title}${next}`
    }).join('\n')
    return [
      '【继续】任务队列还有未完成项：',
      list,
      '不要汇报、不要总结；直接调用工具继续做。完成一个先更新任务状态，再接着做下一个；只有全部完成或遇到必须用户决定的阻塞才结束。',
    ].join('\n')
  }

  async _runWithContinuation({ runner, runArgs, a, goalId, onStep, maxContinuations = 2 }) {
    let result = await runner.run({ ...runArgs, onStep })
    const usage = this._mergeUsage({}, result.usage)
    const toolResults = [...(result.toolResults || [])]
    const toolNames = new Set(result.toolNames || [])
    let toolCalls = Number(result.toolCalls) || 0
    let rounds = 0
    while (rounds < maxContinuations && this._shouldContinue(result, a, goalId)) {
      const next = await runner.run({
        ...runArgs,
        messages: [...result.history, { role: 'user', content: this._continueMessage(a, goalId) }],
        onStep,
      })
      this._mergeUsage(usage, next.usage)
      toolResults.push(...(next.toolResults || []))
      for (const n of next.toolNames || []) toolNames.add(n)
      toolCalls += Number(next.toolCalls) || 0
      result = next
      rounds += 1
      this._logWorkEvent(a, { type: 'run.continue', round: rounds }, runArgs.runId || '')
    }
    return {
      ...result,
      usage: Object.keys(usage).length ? usage : null,
      toolResults,
      toolNames: [...toolNames],
      toolCalls,
      continuations: rounds,
    }
  }

  /** 子类可覆盖：固定头追加协议。 */
  _systemAppend() {
    return ''
  }

  /** 子类可覆盖：运行循环。默认是旧版“任务队列未清空就再推一轮”。 */
  _runAgentLoop(args) {
    return this._runWithContinuation(args)
  }

  /** 子类可覆盖：一轮结束后是否立刻压段。默认保持旧行为。 */
  _autoCompressAfterRun() {
    this.autoCompressSegment()
  }

  agentInfo(a) {
    const st = this._readAgentState(a)
    if (!st) return { status: 'idle', updatedAt: null, step: 0, goalId: '', text: '', error: '', tools: [], hasMessages: false, usage: null }
    let status = String(st.status || 'idle')
    let updatedAt = st.updatedAt || null
    if (status === 'running' && !this._runActive) {
      status = 'interrupted'
      updatedAt = new Date().toISOString()
      this._writeAgentState(a, { ...st, status, updatedAt, interruptedAt: updatedAt })
    }
    return {
      status,
      updatedAt,
      step: Number(st.step) || 0,
      goalId: String(st.goalId || ''),
      text: String(st.text || ''),
      answer: String(st.answer || ''),
      error: String(st.error || ''),
      tools: toolTrailFromMessages(st.messages || []),
      hasMessages: Array.isArray(st.messages) && st.messages.length > 0,
      usage: st.usage && typeof st.usage === 'object' ? st.usage : null,
    }
  }

  _require() {
    if (!this.active) throw new Error('还没有打开工作会话')
    return this.active
  }

  _permissionsFile(a) {
    return path.join(a.dir, '.session', 'permissions.json')
  }

  _loadPermissions(a) {
    try {
      const j = JSON.parse(fs.readFileSync(this._permissionsFile(a), 'utf8'))
      const list = Array.isArray(j?.allowedTools) ? j.allowedTools.map(String) : []
      this._allowedTools = new Set(list)
      this._permissionMode = normalizeMode(j?.mode)
    } catch {
      this._allowedTools = new Set()
      this._permissionMode = DEFAULT_MODE
    }
  }

  _savePermissions(a) {
    try {
      const file = this._permissionsFile(a)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.' + process.pid + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({
        version: 2,
        updatedAt: new Date().toISOString(),
        mode: this._permissionMode,
        allowedTools: [...this._allowedTools],
      }, null, 1) + '\n', 'utf8')
      fs.renameSync(tmp, file)
    } catch { /* 权限保存失败不影响当前运行 */ }
  }

  _approvalsFile(a) {
    return path.join(a.dir, '.session', 'pending-approvals.json')
  }

  /** 审批单只落元数据，不落 Promise；页面刷新后由 state 恢复显示。 */
  _persistApprovals() {
    const a = this.active
    if (!a) return
    const file = this._approvalsFile(a)
    try {
      const list = this.approvals.list()
      if (!list.length) {
        try { fs.rmSync(file, { force: true }) } catch { /* ignore */ }
        return
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.' + process.pid + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        approvals: list,
      }, null, 1) + '\n', 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      this.bus?.emit?.('work:approval-persist-error', { error: e.message })
    }
  }

  /**
   * 进程重启后 Promise 已经不存在，旧审批单不能假装还能点。
   * 把它们标成 stale 交给 UI 提示，然后删掉文件，避免下一次又被当成待审批。
   */
  _recoverApprovals(a) {
    this._staleApprovals = []
    const file = this._approvalsFile(a)
    if (!fs.existsSync(file)) return
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'))
      const list = Array.isArray(j?.approvals) ? j.approvals : []
      if (list.length) {
        this._staleApprovals = list.map((x) => ({
          approvalId: String(x.approvalId || ''),
          name: String(x.name || ''),
          risk: String(x.risk || ''),
          callId: String(x.callId || ''),
          runId: String(x.runId || ''),
          reason: String(x.reason || ''),
        }))
        this._logWorkEvent(a, {
          type: 'approval.stale',
          count: this._staleApprovals.length,
          approvals: this._staleApprovals,
        })
      }
    } catch { /* 坏文件直接清 */ }
    try { fs.rmSync(file, { force: true }) } catch { /* ignore */ }
  }

  setPermissionMode(mode) {
    const a = this._require()
    this._assertIdle('切换权限模式')
    if (this.approvals.size) throw new Error('还有待审批的工具，先处理完再切权限模式')
    const next = normalizeMode(mode)
    this._permissionMode = next
    this._savePermissions(a)
    this._logWorkEvent(a, { type: 'permission.mode', mode: next })
    return this.state()
  }

  _guardSwitch(dir) {
    if (!this.active) return
    if (path.resolve(this.active.dir) === path.resolve(dir)) return
    // 目标可以留在项目里；只有“正在跑”或“正等人批”时不让切，避免把运行打断在中间。
    if (this._runActive || this.approvals.size) {
      throw new Error('当前项目正在运行或等待审批：先等它结束，再切项目')
    }
  }

  open(dir, { forceSwitch = false } = {}) {
    this._assertIdle('切换项目')
    if (!forceSwitch) this._guardSwitch(dir)
    this.approvals.cancelAll('project-switch')
    this.active = openProject(dir)
    this._loadPermissions(this.active)
    this._recoverApprovals(this.active)
    return this.state()
  }

  create(dir, opts = {}) {
    this._assertIdle('新建项目')
    if (!opts.forceSwitch) this._guardSwitch(dir)
    this.approvals.cancelAll('project-switch')
    this.active = createProject(dir, opts)
    this._loadPermissions(this.active)
    this._recoverApprovals(this.active)
    const tpl = getTemplate(opts.templateId)
    if (tpl) this._applyTemplate(this.active, tpl)
    return this.state()
  }

  /** 只预填规则、初始目标和任务队列；不写对话。 */
  _applyTemplate(a, tpl) {
    let rules = a.rules
    for (const r of tpl.rules || []) {
      rules = addRule(rules, {
        level: r.level,
        when: r.when,
        do: r.do,
        status: 'active',
        source: '模板：' + tpl.name,
      })
    }
    a.rules = saveRules(a.dir, rules)
    const goal = newGoal({
      title: tpl.goal.title,
      scope: 'project',
      doneWhen: tpl.goal.doneWhen || [],
      nonGoals: tpl.goal.nonGoals || [],
    })
    a.current = saveCurrent(a.dir, startGoal(a.current, goal, { reason: '模板：' + tpl.name }))
    for (const t of tpl.tasks || []) {
      addTask(a.dir, {
        title: t.title,
        nextAction: t.nextAction || '',
        goalId: a.current.current?.id || '',
      })
    }
  }

  templates() {
    return { ok: true, templates: listTemplates() }
  }

  close() {
    this._assertIdle('关闭工作会话')
    this.approvals.cancelAll('project-close')
    this._allowedTools.clear()
    this._permissionMode = DEFAULT_MODE
    this._staleApprovals = []
    this.active = null
    return { ok: true, closed: true }
  }

  state() {
    if (!this.active) return { ok: true, active: false, projectsRoot: this.root, context: { tokens: 0, window: this.window, ratio: 0, percent: 0, level: 'ok' } }
    const a = this.active
    const budget = ruleBudget(a.rules)
    const goalId = a.current.current?.id || ''
    const ts = taskSummary(a.dir, { goalId })
    const agent = this.agentInfo(a)
    const turns = readTurns(a.paths.transcript).turns
    const userTurns = turns.filter((t) => t.role === 'user')
    const compactedGoals = new Set(a.current.compactedGoals || [])
    const compactedTurns = new Set(a.current.compactedTurnIds || [])
    const visibleUserTurns = userTurns.filter((t) =>
      !(t.goalId && compactedGoals.has(t.goalId)) && !compactedTurns.has(t.id))
    const currentGoalTurns = goalId ? userTurns.filter((t) => t.goalId === goalId) : []
    const visibleCurrentGoalTurns = goalId ? visibleUserTurns.filter((t) => t.goalId === goalId) : []
    const rounds = {
      total: userTurns.length,
      currentGoal: currentGoalTurns.length,
      assistantTotal: turns.filter((t) => t.role === 'assistant').length,
      visibleTotal: visibleUserTurns.length,
      visibleCurrentGoal: visibleCurrentGoalTurns.length,
      compactedTotal: userTurns.length - visibleUserTurns.length,
      compactedCurrentGoal: currentGoalTurns.length - visibleCurrentGoalTurns.length,
    }
    const u = agent.usage
      || [...readWorkEvents(a.dir, { tail: 200 })].reverse().find((e) => e.type === 'run.done' && e.usage)?.usage
      || {}
    const hit = Number(u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens ?? 0) || 0
    const miss = Number(u.prompt_cache_miss_tokens ?? u.cache_creation_input_tokens ?? 0) || 0
    const den = hit + miss
    const cache = { hit, miss, percent: den ? Math.round(hit / den * 100) : null }
    return {
      ok: true,
      active: true,
      dir: a.dir,
      project: {
        id: projectIdOf(a.archive),
        title: titleOf(a.archive),
        status: statusOf(a.archive),
      },
      goals: { ...summary(a.current), compacted: a.current.compactedGoals || [] },
      decisions: (a.current.activeDecisions || []).map((d) => ({ ...d })),
      rules: {
        version: a.rules.version,
        count: budget.count,
        tokens: budget.tokens,
        warning: budget.warning,
        rendered: renderRules(a.rules),
        list: (a.rules.rules || []).map((r) => ({ ...r })),
      },
      checkpoints: listCheckpoints(a.paths.checkpoints),
      tasks: ts.tasks,
      taskCounts: ts.counts,
      writes: writeSummary(a.dir),
      permissions: {
        mode: this._permissionMode,
        modeLabel: modeInfo(this._permissionMode).label,
        modes: PERMISSION_MODES,
        allowedTools: [...this._allowedTools],
      },
      approvals: this.approvals.list(),
      approvalsStale: this._staleApprovals,
      segments: (a.current.segments || []).map((s) => ({ ...s })),
      segmentCount: (a.current.segments || []).length,
      lastSegment: (a.current.segments || []).at(-1) || null,
      compactedTurnIds: [...(a.current.compactedTurnIds || [])],
      compactedTurnCount: (a.current.compactedTurnIds || []).length,
      tools: {
        local: this.localTools.map((t) => ({ name: t.name, risk: t.risk, label: t.label })),
        workspace: WORKSPACE_TOOL_DEFS.map((d) => ({ name: d.function.name, label: d.function.name })),
        extra: ['screenshot', 'mcp_list', 'mcp_call'].map((name) => ({ name, label: name })),
        pendingApprovals: this.approvals.size,
      },
      agent,
      run: this.runs.snapshot(),
      stoppable: !!this._runAbort && !this._runAbort.signal.aborted,
      rounds,
      cache,
      workingSummary: this._summaryForCurrent(a),
      context: this.contextInfo(),
      warnings: a.warnings || [],
    }
  }

  /** UI 的唯一读模型：业务状态 + 可见流水 + 运行事件，一次取齐。 */
  snapshot({ turns = 60, events = 400 } = {}) {
    const s = this.state()
    if (!this.active) return { ...s, turns: [], events: [] }
    const a = this.active
    return {
      ...s,
      turns: visibleTurns(a).slice(-Math.max(1, Number(turns) || 60)),
      events: readWorkEvents(a.dir, { tail: Math.max(1, Number(events) || 400) }),
    }
  }

  /** 按链节点的 RawRef 精确读回项目原文；只允许已登记项目，防止任意路径。 */
  rawByRefs(projectDir, refs = []) {
    const list = (Array.isArray(refs) ? refs : String(refs || '').split(','))
      .map((x) => String(x || '').trim()).filter(Boolean).slice(0, 500)
    let dir = path.resolve(String(projectDir || ''))
    if (!projectDir) {
      // 没给目录时，只有所有 work 引用指向同一个项目才能反查。
      const probe = normalizeRawRefs(list)
      const pids = [...new Set(probe.filter((r) => r.source === 'work' && r.projectId).map((r) => r.projectId))]
      if (pids.length !== 1) throw new Error('按 refs 读取需要项目目录，或 refs 必须指向同一个项目')
      const hit = (this.scan() || []).find((p) => String(p.id) === pids[0])
      if (!hit) throw new Error('找不到引用对应的已登记项目：' + pids[0])
      dir = path.resolve(hit.dir)
    }
    const known = [this.active?.dir, ...(this.scan() || []).map((p) => p.dir)]
      .filter(Boolean)
      .some((d) => path.resolve(d) === dir)
    if (!known) throw new Error('只能读已登记项目的原文：' + dir)

    let projectId = ''
    try { projectId = projectIdOf(fs.readFileSync(path.join(dir, 'project.md'), 'utf8')) } catch { /* 允许空 */ }
    const wanted = normalizeRawRefs(list, { source: 'work', projectId })
    const workRefs = wanted.filter((r) => r.source === 'work')
    const pids = [...new Set(workRefs.map((r) => r.projectId).filter(Boolean))]
    if (pids.length > 1) throw new Error('refs 来自多个项目，不能一次读取：' + pids.join('、'))
    const ids = workRefs.map((r) => r.id)
    const r = readTurnsByIds(path.join(dir, '.session', 'transcript.jsonl'), ids)
    const byId = new Map(r.turns.map((t) => [String(t.id), t]))
    const turns = workRefs
      .map((ref) => {
        const t = byId.get(ref.id)
        return t ? { ...t, ref } : null
      })
      .filter(Boolean)
    const missing = wanted
      .filter((ref) => ref.source !== 'work' || !byId.has(ref.id))
      .map((ref) => formatRawRef(ref))
    return { ok: true, dir, refs: wanted, turns, missing }
  }

  /** 给主会话/状态工具用的工作会话摘要：项目、目标、最后回复时间、最近压缩。 */
  digest({ summaryChars = 500 } = {}) {
    const a = this.active
    if (!a) return { active: false, text: '当前没有打开工作会话。' }
    const cur = a.current.current
    const tasks = listTasks(a.dir, { goalId: cur?.id || '' })
    const openTasks = tasks.filter((t) => t.status !== 'done')
    const turns = readTurns(a.paths.transcript).turns
    const lastUser = [...turns].reverse().find((t) => t.role === 'user') || null
    const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant') || null
    const seg = (a.current.segments || []).at(-1) || null
    const lastActivityAt = [lastAssistant?.at, lastUser?.at, seg?.at].filter(Boolean).sort().at(-1) || ''
    const fmt = (iso) => {
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso || '')
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }
    const currentSummary = this._summaryForCurrent(a)
    const text = [
      '【工作会话现状】',
      '项目：' + titleOf(a.archive) + '（' + statusOf(a.archive) + '）',
      '目录：' + a.dir,
      cur ? '当前目标：' + cur.title : '当前目标：无',
      cur?.doneWhen?.length ? '完成标准：' + cur.doneWhen.join('；') : '',
      lastAssistant ? '最后一次回复：' + fmt(lastAssistant.at) : '',
      seg ? '最近压缩：' + fmt(seg.at) + ' · ' + (seg.rounds || 0) + ' 轮' : '',
      openTasks.length
        ? '未完成：' + openTasks.slice(0, 8).map((t) => t.title + '（' + taskStatusText(t.status) + '）').join('；')
        : '未完成：无',
      seg?.summary ? '最近摘要：' + String(seg.summary).slice(0, summaryChars) : (currentSummary ? '已压缩摘要：' + String(currentSummary).slice(0, summaryChars) : ''),
    ].filter(Boolean).join('\n')
    return {
      active: true,
      project: { id: projectIdOf(a.archive), title: titleOf(a.archive), status: statusOf(a.archive) },
      dir: a.dir,
      goal: cur ? { id: cur.id, title: cur.title, doneWhen: cur.doneWhen || [] } : null,
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, nextAction: t.nextAction || '', blockedReason: t.blockedReason || '' })),
      openTasks: openTasks.map((t) => ({ id: t.id, title: t.title, status: t.status, nextAction: t.nextAction || '' })),
      lastUserAt: lastUser?.at || '',
      lastAssistantAt: lastAssistant?.at || '',
      lastSegmentAt: seg?.at || '',
      lastActivityAt,
      lastSegmentSummary: seg?.summary ? String(seg.summary).slice(0, summaryChars) : '',
      lastAssistantText: lastAssistant ? String(lastAssistant.content || '').slice(0, 300) : '',
      text,
    }
  }

  /** 当前工作集的 token 估算与预警（70/85/95）。 */
  contextInfo(extraText = '') {
    if (!this.active) return { tokens: 0, window: this.window, ratio: 0, percent: 0, level: 'ok' }
    const a = this.active
    const messages = buildWorkMessages({
      project: { id: projectIdOf(a.archive), title: titleOf(a.archive) },
      current: a.current,
      rules: a.rules,
      transcript: visibleTurns(a),
      text: extraText,
      workingSummary: this._summaryForCurrent(a),
      activeDecisions: a.current.activeDecisions || [],
      tasks: listTasks(a.dir, { goalId: a.current.current?.id || '' }),
      systemAppend: this._systemAppend(),
    })
    const tokens = messages.reduce((n, m) => n + contentTokens(m.content), 0)
    const ratio = this.window > 0 ? tokens / this.window : 0
    const level = ratio >= 0.95 ? 'critical' : ratio >= 0.85 ? 'strong' : ratio >= 0.70 ? 'warn' : 'ok'
    return { tokens, window: this.window, ratio: Number(ratio.toFixed(4)), percent: Math.round(ratio * 100), level }
  }

  /** 上下文到 85% 时，自动把当前目标的这一段压成摘要；不结束目标。 */
  autoCompressSegment(extraText = '') {
    if (!this.active?.current?.current) return null
    const info = this.contextInfo(extraText)
    if (!['strong', 'critical'].includes(info.level)) return null
    const cur = this.active.current.current
    if (!uncompactedTurns(this.active, cur.id).length) return null
    try {
      return this.compressSegment({ reason: 'auto' }, { internal: true })
    } catch {
      return null
    }
  }

  goal(action, payload = {}) {
    const a = this._require()
    const act = String(action || '')
    let next = a.current
    switch (act) {
      case 'start':
        next = startGoal(next, newGoal(payload), { reason: payload.reason || '' })
        break
      case 'pause':
        next = pauseGoal(next, payload.reason || '')
        break
      case 'resume':
        next = resumeGoal(next, payload.id, { reason: payload.reason || '' })
        break
      case 'complete':
        next = completeGoal(next, payload.id, payload.outcome || 'done')
        break
      case 'change':
        next = changeGoal(next, newGoal(payload), payload.reason || '')
        break
      case 'subgoal_add':
        next = addSubGoal(next, { title: payload.title, doneWhen: payload.doneWhen })
        break
      case 'subgoal_done':
        next = completeSubGoal(next, payload.id, payload.outcome || 'done')
        break
      default:
        throw new Error('未知目标动作：' + action)
    }
    if (['start', 'change'].includes(act)) next.workingSummary = ''
    if (act === 'resume') {
      const resumedId = next.current?.id || String(payload.id || '')
      next.workingSummary = String((next.goalSummaries || {})[resumedId] || '')
    }
    a.current = saveCurrent(a.dir, next)
    if (!this._runActive && ['start', 'change', 'complete'].includes(act)) {
      this._invalidateRunState(a, '目标已变化，旧运行不能继续')
    }
    if (['start', 'change', 'resume'].includes(act)) setProjectStatus(a.paths.archive, '🟡 进行中')
    if (act === 'complete' && payload?.autoSettle) {
      const doneIds = (a.current.done || [])
        .map((g) => g.id)
        .filter((id) => !(a.current.compactedGoals || []).includes(id))
      if (doneIds.length) {
        try {
          return { ...this.settleRun({ completedGoals: doneIds }), completedGoalId: payload.id || '', settled: true }
        } catch (e) {
          return { ...this.state(), completedGoalId: payload.id || '', settled: false, settleError: e.message }
        }
      }
      return { ...this.state(), completedGoalId: payload.id || '', settled: false, settleNote: '没有可结算的已完成目标' }
    }
    return this.state()
  }

  /** 记一条仍然生效的决策：结算时进链节点和 workingSummary。 */
  decision({ d, why, rejected = [] } = {}) {
    const a = this._require()
    if (!a.current.current) throw new Error('没有当前目标，不能记决策')
    const text = String(d || '').trim()
    const reason = String(why || '').trim()
    if (!text || !reason) throw new Error('决策需要 d（选了什么）和 why（为什么）')
    const rec = {
      id: 'D-' + Date.now().toString(36),
      d: text,
      why: reason,
      rejected: (Array.isArray(rejected) ? rejected : []).map(String).filter(Boolean),
      goalId: a.current.current.id,
      at: new Date().toISOString(),
    }
    a.current.activeDecisions = [...(a.current.activeDecisions || []), rec]
    saveCurrent(a.dir, a.current)
    return this.state()
  }

  rules(action, payload = {}) {
    const a = this._require()
    let next = a.rules
    switch (String(action || '')) {
      case 'add':
        next = addRule(next, payload)
        break
      case 'replace':
        next = replaceRule(next, payload.id, payload)
        break
      case 'retire':
        next = retireRule(next, payload.id, payload.why || '')
        break
      default:
        throw new Error('未知规则动作：' + action)
    }
    a.rules = saveRules(a.dir, next)
    return this.state()
  }

  tasks({ goalId = '' } = {}) {
    const a = this._require()
    const gid = goalId || a.current.current?.id || ''
    return taskSummary(a.dir, { goalId: gid })
  }

  task(action, payload = {}) {
    const a = this._require()
    const goalId = a.current.current?.id || ''
    const act = String(action || '')
    let task = null
    if (act === 'list') return { ok: true, ...taskSummary(a.dir, { goalId }) }
    if (act === 'audit') {
      const reopened = auditUnresolvedTasks(a.dir, { goalId })
      return { ok: true, reopened, ...this.state() }
    }
    if (act === 'add') {
      task = addTask(a.dir, {
        goalId,
        title: payload.title,
        dependsOn: payload.dependsOn,
        nextAction: payload.nextAction,
      })
    } else if (act === 'update') {
      task = updateTask(a.dir, payload.id, payload)
    } else if (act === 'status') {
      task = updateTask(a.dir, payload.id, { status: payload.status, evidence: payload.evidence, blockedReason: payload.blockedReason, nextAction: payload.nextAction })
    } else if (act === 'remove') {
      removeTask(a.dir, payload.id)
    } else {
      throw new Error('未知任务动作：' + action)
    }
    return { ok: true, task, ...this.state() }
  }

  appendTurn(turn = {}) {
    const a = this._require()
    return appendTurn(a.paths.transcript, turn)
  }

  readTurns({ tail = 0 } = {}) {
    const a = this._require()
    return readTurns(a.paths.transcript, { tail })
  }

  /**
   * 命令/脚本执行后检查受保护文件。发现改动就恢复，并回滚本次 run 的普通改动，
   * 让“绕过预检改 project.md/.session”在结果上直接失败。
   */
  _guardProtected(a, runId, snap) {
    const changed = restoreProtected(a.dir, snap)
    if (!changed.length) return []
    if (runId) {
      try { rollbackRun(a.dir, runId) } catch { /* 回滚失败也要继续恢复保护文件 */ }
    }
    this._logWorkEvent(a, { type: 'tool.protected', paths: changed }, runId)
    return changed
  }

  _protectedError(changed) {
    return new Error(
      '执行改动了受保护文件，已撤销：' + changed.join('、') +
      '。项目档案只能用 project_archive 更新，规则只能用 work_rule。',
    )
  }

  /** 工作会话可用的工具：任务、本地文件/脚本、子代理、联网。 */
  _toolset(a, settings, providers, { onEvent = () => {}, signal, model, runId = '' } = {}) {
    const webReady = publicWeb(settings).ready
    const localDefs = localToolDefs(this.localTools)
    const readLocal = this.localTools.filter((t) => t.risk === 'read')
    const readLocalDefs = localToolDefs(readLocal)
    const readWorkspaceDefs = WORKSPACE_TOOL_DEFS.filter((d) => WORKSPACE_READ_NAMES.has(d.function.name))
    const localMeta = { ...localToolMeta(this.localTools), ...WORKSPACE_TOOL_META }
    const readMeta = {
      ...localToolMeta(readLocal),
      ...Object.fromEntries(Object.entries(WORKSPACE_TOOL_META).filter(([k]) => WORKSPACE_READ_NAMES.has(k))),
    }
    const webMeta = {
      web_search: { risk: 'network', parallelSafe: true, timeoutMs: 120000, resultBudget: 20000 },
      web_fetch: { risk: 'network', parallelSafe: true, timeoutMs: 120000, resultBudget: 20000 },
    }
    const webNames = new Set(WEB_TOOL_DEFS.map((d) => d.function.name))
    const tools = [
      WORK_GOAL_TOOL,
      WORK_TASK_TOOL,
      WORK_DECISION_TOOL,
      WORK_RULE_TOOL,
      CHAIN_SEARCH_TOOL,
      MEMORY_RECALL_TOOL,
      PROJECT_ARCHIVE_TOOL,
      ...localDefs,
      ...WORKSPACE_TOOL_DEFS,
      SCREENSHOT_TOOL,
      MCP_LIST_TOOL,
      MCP_CALL_TOOL,
      SUBAGENT_TOOL,
      SUBAGENT_MANY_TOOL,
      ...(webReady ? WEB_TOOL_DEFS : []),
    ]
    const toolMeta = {
      work_task: { risk: 'state', parallelSafe: false, timeoutMs: 10000, resultBudget: 8000 },
      work_goal: { risk: 'state', parallelSafe: false, timeoutMs: 10000, resultBudget: 8000 },
      work_decision: { risk: 'state', parallelSafe: false, timeoutMs: 10000, resultBudget: 8000 },
      work_rule: { risk: 'state', parallelSafe: false, timeoutMs: 10000, resultBudget: 8000 },
      chain_search: { risk: 'read', parallelSafe: true, timeoutMs: 30000, resultBudget: 12000 },
      memory_recall: { risk: 'read', parallelSafe: true, timeoutMs: 30000, resultBudget: 12000 },
      project_archive: { risk: 'write', parallelSafe: false, timeoutMs: 10000, resultBudget: 4000 },
      ...localMeta,
      screenshot: SCREENSHOT_META,
      ...MCP_META,
      subagent: { risk: 'read', parallelSafe: true, timeoutMs: 300000, resultBudget: 24000 },
      subagent_many: { risk: 'read', parallelSafe: true, timeoutMs: 300000, resultBudget: 30000 },
      ...(webReady ? webMeta : {}),
    }

    const runBase = async (name, args, opts = {}) => {
      const allowedNames = new Set(tools.map((t) => t.function?.name).filter(Boolean))
      if (!allowedNames.has(name)) {
        throw new Error('没有这个工具：' + name + '。请从本轮 tools 列表里选；可用：' + [...allowedNames].slice(0, 30).join('、'))
      }
      if (name === 'edit_file' || name === 'write_file') {
        try {
          const preview = buildApprovalPreview(name, args, { root: a.dir })
          if (preview) onEvent({ type: 'tool.preview', callId: opts.callId, name, preview })
        } catch { /* 预览失败不影响执行 */ }
      }
      if (name === 'work_task') return runWorkTaskTool(args, { service: this })
      if (name === 'work_goal') return runWorkGoalTool(args, { service: this })
      if (name === 'work_decision') return runWorkDecisionTool(args, { service: this })
      if (name === 'work_rule') return runWorkRuleTool(args, { service: this })
      if (name === 'chain_search') return runChainSearch(args)
      if (name === 'memory_recall') return runMemoryRecall(args)
      if (name === 'project_archive') {
        const r = runProjectArchiveTool(args, { service: this, runId })
        const st = fs.statSync(a.paths.archive)
        if (!st.size) throw new Error('回读校验失败：项目档案写入后为空')
        if (r.data) { r.data.verified = true; r.data.bytes = st.size }
        return r
      }
      if (name === 'screenshot') return screenshotPage({
        projectDir: a.dir,
        url: args?.url,
        width: args?.width,
        height: args?.height,
        fullPage: args?.fullPage,
      })
      if (name === 'mcp_list') return this.mcp.list(args?.server)
      if (name === 'mcp_call') return this.mcp.call(args)
      if (WORKSPACE_TOOL_META[name]) {
        if (runId && name === 'edit_file') backupBeforeWrite(a.dir, args?.path, runId, { op: 'edit' })
        if (runId && name === 'delete_file') backupBeforeWrite(a.dir, args?.path, runId, { op: 'delete' })
        if (runId && name === 'move_file') backupBeforeWrite(a.dir, args?.from, runId, { op: 'move-out' })
        let snap = ''
        let protectedSnap = null
        if (name === 'run_command') {
          protectedSnap = captureProtected(a.dir)
          if (runId) {
            try { snap = snapshotTree(a.dir, runId) } catch (e) {
              onEvent({ type: 'tool.progress', name, message: '快照失败，本次命令不能自动回滚：' + e.message })
            }
          }
        }
        try {
          const value = await runWorkspaceTool(name, args, { root: a.dir, signal: opts.signal })
          if (protectedSnap) {
            const changed = this._guardProtected(a, runId, protectedSnap)
            if (changed.length) throw this._protectedError(changed)
          }
          if (name === 'edit_file') {
            const abs = path.resolve(a.dir, String(args?.path || ''))
            const text = fs.readFileSync(abs, 'utf8')
            const wanted = String(args?.newText ?? '')
            if (wanted && !text.includes(wanted)) throw new Error('回读校验失败：edit_file 写入后找不到新内容')
            if (!text.trim()) throw new Error('回读校验失败：编辑后文件为空')
            if (value && typeof value === 'object') { value.verified = true; value.bytes = Buffer.byteLength(text, 'utf8') }
          }
          if (name === 'move_file') {
            const to = path.resolve(a.dir, String(args?.to || ''))
            if (!fs.existsSync(to)) throw new Error('回读校验失败：move_file 目标不存在')
          }
          if (runId && name === 'move_file') {
            recordWrite(a.dir, { runId, path: value?.data?.to || args?.to, existed: false, op: 'move-in' })
          }
          if (snap) {
            const changes = diffSnapshot(a.dir, snap, runId)
            if (changes.length) onEvent({ type: 'tool.progress', name, message: '命令改动了 ' + changes.length + ' 个文件，已记入撤销备份' })
          }
          return value
        } catch (e) {
          if (protectedSnap) {
            const changed = this._guardProtected(a, runId, protectedSnap)
            if (changed.length) throw this._protectedError(changed)
          }
          if (snap) {
            try { diffSnapshot(a.dir, snap, runId) } catch { /* 快照对比失败不覆盖原错误 */ }
          }
          throw e
        }
      }
      if (this.localTools.some((t) => t.name === name)) {
        if (name === 'write_file' && runId) backupBeforeWrite(a.dir, args?.path, runId)
        let snap = ''
        let protectedSnap = null
        if (name === 'run_node') {
          protectedSnap = captureProtected(a.dir)
          if (runId) {
            try { snap = snapshotTree(a.dir, runId) } catch (e) {
              onEvent({ type: 'tool.progress', name, message: '快照失败，本次 run_node 不能自动回滚：' + e.message })
            }
          }
        }
        try {
          const value = await runLocalTool(this.localTools, name, args, {
            root: a.dir,
            only: '',
            deny: ['.session'],
            signal: opts.signal,
          })
          if (protectedSnap) {
            const changed = this._guardProtected(a, runId, protectedSnap)
            if (changed.length) throw this._protectedError(changed)
          }
          if (name === 'write_file') {
            const abs = path.resolve(a.dir, String(args?.path || ''))
            const st = fs.statSync(abs)
            if (!st.isFile() || st.size === 0) throw new Error('回读校验失败：write_file 写入后文件为空')
            if (value && typeof value === 'object') { value.verified = true; value.bytes = st.size }
          }
          if (snap) {
            const changes = diffSnapshot(a.dir, snap, runId)
            if (changes.length) onEvent({ type: 'tool.progress', name, message: 'run_node 改动了 ' + changes.length + ' 个文件，已记入撤销备份' })
          }
          return value
        } catch (e) {
          if (protectedSnap) {
            const changed = this._guardProtected(a, runId, protectedSnap)
            if (changed.length) throw this._protectedError(changed)
          }
          if (snap) {
            try { diffSnapshot(a.dir, snap, runId) } catch { /* 快照对比失败不覆盖原错误 */ }
          }
          throw e
        }
      }
      if (!webNames.has(name)) {
        const available = [...new Set(tools.map((t) => t.function?.name).filter(Boolean))]
        throw new Error('没有这个工具：' + name + '。请从本轮 tools 列表里选（任务用 work_task，命令用 run_command）；可用：' + available.slice(0, 30).join('、'))
      }
      return runWebTool(name, args, { settings, signal: opts.signal, providers })
    }

    const subagentTools = [...readLocalDefs, ...readWorkspaceDefs, ...(webReady ? WEB_TOOL_DEFS : [])]
    const subagentNames = new Set(subagentTools.map((t) => t.function?.name).filter(Boolean))
    const subagentRunTool = (name, args, opts = {}) => {
      if (!subagentNames.has(name)) {
        throw new Error('子代理只能使用只读工具：' + name + '；可用：' + [...subagentNames].join('、'))
      }
      return runBase(name, args, opts)
    }

    const runTool = (name, args, opts = {}) => {
      if (name !== 'subagent' && name !== 'subagent_many') return runBase(name, args, opts)
      const shared = {
        settings,
        model,
        tools: subagentTools,
        toolMeta: { ...readMeta, ...(webReady ? webMeta : {}) },
        runTool: subagentRunTool,
        signal: opts.signal,
        onEvent,
      }
      if (name === 'subagent_many') return runSubagentMany(args, { ...shared, maxSteps: 3 })
      return runSubagent(args, { ...shared, maxSteps: 4 })
    }

    const approve = async ({ callId, name, args, risk, meta }) => {
      const perm = decidePermission({
        mode: this._permissionMode,
        name,
        allowedTools: this._allowedTools,
        metaRisk: risk,
      })
      if (perm.decision === 'deny') throw new PermissionDeniedError(perm.reason)

      // 读只会有一次很轻的判断；写/执行/联网才做确定性预检。
      if (perm.risk !== 'read' && perm.risk !== 'state') {
        const preflight = assessTool(name, args, { root: a.dir })
        if (preflight.verdict === 'block') throw new PreflightBlockedError(preflight.reasons)
        if (preflight.verdict === 'review' || preflight.reasons.length) {
          onEvent({ type: 'preflight', name, args, ...preflight })
        }
        if (perm.decision === 'allow') return 'allow'
        const preview = buildApprovalPreview(name, args, { root: a.dir })
        const decision = await this.approvals.ask({
          name,
          args,
          risk: perm.risk,
          reason: perm.reason,
          callId,
          signal,
          onEvent,
          runId,
          preflight,
          preview,
          meta,
        })
        if (decision === 'allow_run') {
          this._allowedTools.add(name)
          this._savePermissions(a)
        }
        return decision
      }
      return 'allow'
    }

    const toolAliases = {
      // 模型偶尔把 work_task 叫成 run_task；参数形状一致，按 work_task 处理并留事件。
      run_task: 'work_task',
    }
    return { tools, toolMeta, toolAliases, runTool, approve, webReady }
  }

  /** 用户对挂起审批的决定；返回 false 表示审批单不存在/已过期。 */
  approve(approvalId, decision) {
    const meta = this.approvals.get(approvalId)
    const ok = this.approvals.resolve(approvalId, decision)
    if (ok && this.active && meta) {
      this._logWorkEvent(this.active, {
        type: 'approval.resolved',
        approvalId: meta.approvalId,
        runId: meta.runId,
        name: meta.name,
        decision,
      })
    }
    return ok
  }

  /** 给页面回放最近一次运行的事件（不含逐字 text.delta）。 */
  events({ tail = 400 } = {}) {
    const a = this._require()
    return { ok: true, events: readWorkEvents(a.dir, { tail }) }
  }

  _logWorkEvent(a, event, runId = '') {
    if (!a || !event) return
    appendWorkEvent(a.dir, { ...event, runId: String(runId || event.runId || '') })
  }

  /** 回滚最近一次 write_file 运行（或指定 runId）造成的文件改动。 */
  rollbackLastRun({ runId = '' } = {}) {
    const a = this._require()
    this._assertIdle('回滚改动')
    const r = rollbackRun(a.dir, runId)
    return { ...this.state(), rollback: r }
  }

  /** 读取项目 .artifacts 里的截图，供页面预览。 */
  artifactPath(rel) {
    const a = this._require()
    const base = path.join(a.dir, '.artifacts')
    const abs = path.resolve(a.dir, String(rel || ''))
    if (!abs.startsWith(base + path.sep)) throw new Error('只能读取 .artifacts 里的文件')
    if (!fs.existsSync(abs)) throw new Error('文件不存在')
    return abs
  }

  /** 非流式口统一走 chatStream：工具、守卫、事件、agent-state 只有一条路径。 */
  async chat(text, { model, attachments = [] } = {}) {
    return this.chatStream(text, { model, attachments, onEvent: () => {} })
  }

  /**
   * 工作会话流式版：同一套固定头/规则/目标锚点，交给 AgentRunner。
   * 事件：text.delta / tool.start / tool.result / tool.error / turn.end。
   */
  async chatStream(text, { signal, onEvent = () => {}, model, maxSteps, attachments = [] } = {}) {
    const a = this._require()
    const t = String(text || '').trim()
    const atts = normalizeAttachments(attachments)
    if (!t && !atts.length) throw new Error('没有输入内容')
    this._assertIdle('开始新的对话')

    const pre = this.contextInfo(t)
    if (pre.level === 'strong' || pre.level === 'critical') this.autoCompressSegment(t)
    const pre2 = this.contextInfo(t)
    if (pre2.level === 'critical') {
      const doneIds = (a.current.done || [])
        .map((g) => g.id)
        .filter((id) => !(a.current.compactedGoals || []).includes(id))
      if (doneIds.length) {
        this.settleRun({ completedGoals: doneIds })
        const after = this.contextInfo(t)
        if (after.level === 'critical') {
          throw new Error('上下文已到 ' + after.percent + '%，自动压段/结算后仍满，请完结当前目标或开新项目')
        }
      } else {
        throw new Error('上下文已到 ' + pre2.percent + '%，没有可结算的已完成目标，请手动压段或完结')
      }
    }

    const settings = loadSettings()
    const web = settings.web || {}
    if (web.enabled === true && !publicWeb(settings).ready) {
      throw new Error('联网搜索已开启，但缺少联网搜索 Key；去「设置 → 联网搜索」补上，或关掉联网')
    }
    const goalId = a.current.current?.id || ''
    const now = new Date()
    const anchor = buildWorkAnchor(a.current, now)
    const userTurn = appendTurn(a.paths.transcript, {
      role: 'user',
      content: t + (atts.length ? ' ' + attachmentSummary(atts) : ''),
      modelContent: textWithAttachments(t, atts) + (anchor ? '\n\n' + anchor : ''),
      scope: 'project',
      goalId,
    })

    let checkpoint = null
    try {
      if (a.current.lastCheckpoint) checkpoint = loadCheckpoint(a.paths.checkpoints, a.current.lastCheckpoint)
    } catch { /* 检查点坏了不影响对话 */ }

    const messages = buildWorkMessages({
      project: { id: projectIdOf(a.archive), title: titleOf(a.archive) },
      current: a.current,
      rules: a.rules,
      transcript: visibleTurns(a).filter((turn) => turn.id !== userTurn.id),
      text: t,
      checkpoint,
      workingSummary: this._summaryForCurrent(a),
      activeDecisions: a.current.activeDecisions || [],
      tasks: listTasks(a.dir, { goalId }),
      workspace: this.localTools.length ? a.dir : '',
      attachments: atts,
      now,
      systemAppend: this._systemAppend(),
    })
    const contextTokens = messages.reduce((n, m) => n + contentTokens(m.content), 0)

    if (process.env.XINGBLOCKS_STUB === '1') {
      const answer = '[stub] 收到：' + t
      onEvent({ type: 'text.delta', delta: answer })
      const answerTurn = appendTurn(a.paths.transcript, { role: 'assistant', content: answer, scope: 'project', goalId })
      onEvent({ type: 'turn.end', text: answer, usage: null })
      return { ...this.state(), answer, usage: null, contextTokens, turns: [userTurn, answerTurn] }
    }

    const webReady = publicWeb(settings).ready
    const providers = webReady ? new WebProviders({ settings, log: () => {} }) : null
    const runId = 'run-' + Date.now().toString(36)
    const runCtrl = new AbortController()
    const forwardAbort = () => {
      if (runCtrl.signal.aborted) return
      try { runCtrl.abort(signal?.reason) } catch { runCtrl.abort() }
    }
    if (signal) {
      if (signal.aborted) forwardAbort()
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    const runSignal = runCtrl.signal
    const rawOnEvent = onEvent
    let textBuf = ''
    let reasonBuf = ''
    const flushText = () => {
      if (!textBuf) return
      this._logWorkEvent(a, { type: 'text.chunk', delta: textBuf }, runId)
      textBuf = ''
    }
    const flushReason = () => {
      if (!reasonBuf) return
      this._logWorkEvent(a, { type: 'reasoning.chunk', delta: reasonBuf }, runId)
      reasonBuf = ''
    }
    const emit = (e) => {
      if (e?.type === 'text.delta') {
        flushReason()
        textBuf += String(e.delta || '')
        if (textBuf.length >= 160) flushText()
      } else if (e?.type === 'reasoning.chunk') {
        flushText()
        reasonBuf += String(e.delta || '')
        if (reasonBuf.length >= 160) flushReason()
      } else {
        flushText()
        flushReason()
        // 预览只给页面看；事件文件里留短版，避免一次写库把日志撑大。
        const logged = e?.type === 'tool.preview'
          ? { ...e, preview: String(e.preview || '').slice(0, 1200) }
          : e
        this._logWorkEvent(a, logged, runId)
      }
      try { rawOnEvent(e) } catch { /* 页面断开不影响运行 */ }
    }
    this._logWorkEvent(a, { type: 'run.start', goalId, text: t }, runId)
    const { tools, toolMeta, toolAliases, runTool, approve } = this._toolset(a, settings, providers, {
      onEvent: emit,
      signal: runSignal,
      model: model || settings.model,
      runId,
    })
    const runner = new AgentRunner({
      maxSteps: resolveStepLimit(maxSteps, process.env.XINGBLOCKS_MAX_STEPS),
    }).withConfig(model || settings.model)
    let lastStep = 0
    let lastMessages = messages
    this._beginRun({ runId, kind: 'chat-stream', goalId })
    this._runAbort = runCtrl
    this._writeAgentState(a, {
      status: 'running',
      runId,
      goalId,
      text: t,
      step: 0,
      messages,
      startedAt: new Date().toISOString(),
    })
    try {
      const onStep = async ({ step, history, usage }) => {
        lastStep = step
        lastMessages = history
        this._writeAgentState(a, {
          status: 'running',
          runId,
          goalId,
          text: t,
          step,
          usage: usage || null,
          messages: history,
          startedAt: new Date().toISOString(),
        })
      }
      const result = await this._runAgentLoop({
        runner,
        runArgs: {
          messages,
          tools,
          toolMeta,
          toolAliases,
          signal: runSignal,
          runTool,
          approve,
          onEvent: emit,
          runId,
        },
        a,
        goalId,
        onStep,
      })

      const guard = inspectAnswer(result.text, result)
      const answer = result.text
      const answerTurn = appendTurn(a.paths.transcript, {
        role: 'assistant',
        content: answer,
        scope: 'project',
        goalId,
        ...(guard.ok ? {} : { meta: { guard } }),
      })
      this._writeAgentState(a, {
        status: 'done',
        runId,
        goalId,
        text: t,
        step: lastStep,
        answer,
        guard: guard.ok ? null : guard,
        usage: result.usage,
        messages: [],
        finishedAt: new Date().toISOString(),
      })
      flushText()
      flushReason()
      this._logWorkEvent(a, { type: 'run.done', answer, guard: guard.ok ? null : guard, usage: result.usage || null }, runId)
      this._autoCompressAfterRun()
      return {
        ...this.state(),
        answer,
        guard: guard.ok ? null : guard,
        usage: result.usage,
        contextTokens,
        turns: [userTurn, answerTurn],
      }
    } catch (e) {
      this._writeAgentState(a, {
        status: 'interrupted',
        runId,
        goalId,
        text: t,
        step: lastStep,
        messages: lastMessages,
        error: e.message || String(e),
        interruptedAt: new Date().toISOString(),
      })
      flushText()
      flushReason()
      this._logWorkEvent(a, { type: 'run.error', error: e.message || String(e) }, runId)
      throw e
    } finally {
      if (signal) {
        try { signal.removeEventListener('abort', forwardAbort) } catch { /* ignore */ }
      }
      if (this._runAbort === runCtrl) this._runAbort = null
      this._endRun(runId)
    }
  }

  /** 继续中断的运行：从最后一次工具结果检查点继续，不再追加用户输入。 */
  async resumeStream({ mode = 'continue', signal, onEvent = () => {}, model, maxSteps } = {}) {
    const a = this._require()
    this._assertIdle('继续运行')
    const info = this.agentInfo(a)
    if (mode === 'discard') {
      this._writeAgentState(a, {
        status: 'discarded',
        discardedAt: new Date().toISOString(),
      })
      return { ...this.state(), discarded: true }
    }
    if (!['interrupted', 'running'].includes(info.status)) {
      throw new Error('没有可继续的运行（当前：' + info.status + '）')
    }
    const st = this._readAgentState(a)
    const rawMessages = Array.isArray(st?.messages) ? st.messages : []
    if (!rawMessages.length) throw new Error('检查点里没有可继续的消息')
    const messages = this._resumeMessages(a, st)

    const settings = loadSettings()
    const web = settings.web || {}
    const webReady = publicWeb(settings).ready
    const providers = webReady ? new WebProviders({ settings, log: () => {} }) : null
    const runId = 'run-' + Date.now().toString(36)
    const runCtrl = new AbortController()
    const forwardAbort = () => {
      if (runCtrl.signal.aborted) return
      try { runCtrl.abort(signal?.reason) } catch { runCtrl.abort() }
    }
    if (signal) {
      if (signal.aborted) forwardAbort()
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    const runSignal = runCtrl.signal
    const rawOnEvent = onEvent
    let textBuf = ''
    let reasonBuf = ''
    const flushText = () => {
      if (!textBuf) return
      this._logWorkEvent(a, { type: 'text.chunk', delta: textBuf }, runId)
      textBuf = ''
    }
    const flushReason = () => {
      if (!reasonBuf) return
      this._logWorkEvent(a, { type: 'reasoning.chunk', delta: reasonBuf }, runId)
      reasonBuf = ''
    }
    const emit = (e) => {
      if (e?.type === 'text.delta') {
        flushReason()
        textBuf += String(e.delta || '')
        if (textBuf.length >= 160) flushText()
      } else if (e?.type === 'reasoning.chunk') {
        flushText()
        reasonBuf += String(e.delta || '')
        if (reasonBuf.length >= 160) flushReason()
      } else {
        flushText()
        flushReason()
        // 预览只给页面看；事件文件里留短版，避免一次写库把日志撑大。
        const logged = e?.type === 'tool.preview'
          ? { ...e, preview: String(e.preview || '').slice(0, 1200) }
          : e
        this._logWorkEvent(a, logged, runId)
      }
      try { rawOnEvent(e) } catch { /* 页面断开不影响运行 */ }
    }
    const { tools, toolMeta, toolAliases, runTool, approve } = this._toolset(a, settings, providers, {
      onEvent: emit,
      signal: runSignal,
      model: model || settings.model,
      runId,
    })
    const goalId = String(st.goalId || a.current.current?.id || '')
    const text = String(st.text || '')
    this._logWorkEvent(a, { type: 'run.start', resumed: true, goalId, text }, runId)
    let lastStep = Number(st.step) || 0
    let lastMessages = messages
    this._beginRun({ runId, kind: 'resume', goalId })
    this._runAbort = runCtrl
    this._writeAgentState(a, {
      ...st,
      status: 'running',
      runId,
      goalId,
      text,
      step: lastStep,
      messages,
      resumedAt: new Date().toISOString(),
    })
    try {
      const runner = new AgentRunner({
        maxSteps: resolveStepLimit(maxSteps, process.env.XINGBLOCKS_MAX_STEPS),
      }).withConfig(model || settings.model)
      const onStep = async ({ step, history, usage }) => {
        lastStep = step
        lastMessages = history
        this._writeAgentState(a, {
          status: 'running',
          runId,
          goalId,
          text,
          step,
          usage: usage || null,
          messages: history,
          resumedAt: st.resumedAt || new Date().toISOString(),
        })
      }
      const result = await this._runAgentLoop({
        runner,
        runArgs: {
          messages,
          tools,
          toolMeta,
          toolAliases,
          signal: runSignal,
          runTool,
          approve,
          onEvent: emit,
          runId,
        },
        a,
        goalId,
        onStep,
      })
      const guard = inspectAnswer(result.text, result)
      const answer = result.text
      const answerTurn = appendTurn(a.paths.transcript, {
        role: 'assistant',
        content: answer,
        scope: 'project',
        goalId,
        ...(guard.ok ? {} : { meta: { guard } }),
      })
      this._writeAgentState(a, {
        status: 'done',
        runId,
        goalId,
        text,
        step: lastStep,
        answer,
        guard: guard.ok ? null : guard,
        usage: result.usage,
        messages: [],
        finishedAt: new Date().toISOString(),
      })
      flushText()
      flushReason()
      this._logWorkEvent(a, { type: 'run.done', answer, guard: guard.ok ? null : guard, usage: result.usage || null }, runId)
      this._autoCompressAfterRun()
      return { ...this.state(), answer, guard: guard.ok ? null : guard, usage: result.usage, turns: [answerTurn], resumed: true }
    } catch (e) {
      this._writeAgentState(a, {
        status: 'interrupted',
        runId,
        goalId,
        text,
        step: lastStep,
        messages: lastMessages,
        error: e.message || String(e),
        interruptedAt: new Date().toISOString(),
      })
      flushText()
      flushReason()
      this._logWorkEvent(a, { type: 'run.error', error: e.message || String(e) }, runId)
      throw e
    } finally {
      if (signal) {
        try { signal.removeEventListener('abort', forwardAbort) } catch { /* ignore */ }
      }
      if (this._runAbort === runCtrl) this._runAbort = null
      this._endRun(runId)
    }
  }

  /**
   * 段压缩：当前目标还没完成，但这一段的上下文已经该收了。
   * 不结束目标，只把已完成/原因/放弃项/证据/开放项/下一动作压成段摘要，
   * 原流水用 turn id 墓碑剪掉，目标锚点和规则卡继续留在固定头。
   */
  compressSegment({
    reason = 'manual',
    summary = '',
    done = [],
    why = [],
    rejected = [],
    evidence = [],
    open = [],
    next = [],
    turnIds = [],
  } = {}, { internal = false } = {}) {
    const a = this._require()
    if (!internal) this._assertIdle('压缩上下文')
    const cur = a.current.current
    if (!cur) throw new Error('没有当前目标，不能压段；已完成目标请用结算')

    const tasks = listTasks(a.dir, { goalId: cur.id })
    const doneTasks = tasks.filter((t) => t.status === 'done')
    const openTasks = tasks.filter((t) => t.status !== 'done')
    const doneSubs = (cur.subGoals || []).filter((g) => g.status === 'done')
    const openSubs = (cur.subGoals || []).filter((g) => g.status !== 'done')
    const decisionsSnapshot = (a.current.activeDecisions || []).map((d) => ({
      d: String(d.d || ''),
      why: String(d.why || ''),
      rejected: Array.isArray(d.rejected) ? d.rejected.map(String) : [],
      ...(d.goalId ? { goalId: String(d.goalId) } : {}),
    })).filter((d) => d.d)

    const all = uncompactedTurns(a, cur.id)
    const wanted = new Set((Array.isArray(turnIds) ? turnIds : []).map(String).filter(Boolean))
    const chosen = wanted.size ? all.filter((t) => wanted.has(t.id)) : all
    if (!chosen.length && !String(summary || '').trim() && !decisionsSnapshot.length && !tasks.length) {
      throw new Error('当前段没有可压缩内容')
    }

    const rounds = chosen.filter((t) => t.role === 'user').length
    const mergedDone = uniqStrings([
      ...done,
      ...doneSubs.map((g) => '子目标完成：' + g.title),
      ...doneTasks.map((t) => '任务完成：' + t.title),
    ])
    const mergedWhy = uniqStrings([
      ...why,
      ...decisionsSnapshot.filter((d) => d.why).map((d) => d.d + '（' + d.why + '）'),
    ], 12)
    const mergedRejected = uniqStrings([
      ...rejected,
      ...decisionsSnapshot.flatMap((d) => d.rejected),
    ], 12)
    const mergedEvidence = uniqStrings([
      ...evidence,
      ...doneTasks.flatMap((t) => t.evidence || []),
    ])
    const mergedOpen = uniqStrings([
      ...open,
      ...openSubs.map((g) => '子目标：' + g.title),
      ...openTasks.map((t) => '任务' + (t.status === 'blocked' ? '受阻' : t.status === 'doing' ? '进行中' : '待办') + '：' + t.title + (t.blockedReason ? '（' + t.blockedReason + '）' : '')),
      ...(cur.doneWhen || []).map((x) => '验收标准：' + x),
    ], 24)
    const mergedNext = uniqStrings([
      ...next,
      ...openTasks.map((t) => t.nextAction).filter(Boolean),
    ], 12)
    const text = String(summary || '').trim() || buildSegmentText(cur, {
      done: mergedDone,
      why: mergedWhy,
      rejected: mergedRejected,
      open: mergedOpen,
      next: mergedNext,
      rounds,
    })

    const at = new Date().toISOString()
    const checkpointId = 'C-SEG-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 6)
    const recent = chosen.filter((t) => t.role === 'assistant')
      .slice(-3)
      .map((t) => String(t.content || '').slice(0, 400))
    const segment = {
      checkpointId,
      goalId: cur.id,
      goal: cur.title,
      at,
      reason: String(reason || 'manual'),
      summary: text,
      done: mergedDone,
      why: mergedWhy,
      rejected: mergedRejected,
      evidence: mergedEvidence,
      open: mergedOpen,
      next: mergedNext,
      decisions: decisionsSnapshot,
      tasks: tasks.map((t) => ({
        id: t.id, title: t.title, status: t.status,
        nextAction: t.nextAction || '', blockedReason: t.blockedReason || '',
        evidence: t.evidence || [],
      })),
      rounds,
      rawIds: chosen.map((t) => t.id),
      recent,
    }

    const currentBefore = structuredClone(a.current)
    const currentFileBefore = this._readText(a.paths.current)
    const r = writeCheckpoint(a.paths.checkpoints, {
      ...segment,
      kind: 'segment',
      outcome: 'active',
      projectId: projectIdOf(a.archive),
      sessionId: a.current.sessionId,
    })

    a.current.lastCheckpoint = checkpointId
    a.current.segments = [...(a.current.segments || []), segment]
    a.current.compactedTurnIds = [...new Set([...(a.current.compactedTurnIds || []), ...segment.rawIds])]
    a.current.activeDecisions = []
    const summaries = { ...(a.current.goalSummaries || {}) }
    const nextSummary = addWorkingSummary(summaries[cur.id] || '', text)
    summaries[cur.id] = nextSummary
    a.current.goalSummaries = summaries
    a.current.workingSummary = nextSummary
    try {
      saveCurrent(a.dir, a.current)
    } catch (e) {
      a.current = structuredClone(currentBefore)
      this._restoreText(a.paths.current, currentFileBefore)
      try { fs.rmSync(r.file, { force: true }) } catch { /* ignore */ }
      throw e
    }
    this._invalidateRunState(a, '上下文已压缩，旧运行不能继续')

    this.bus?.emit('work:segment', {
      projectDir: a.dir,
      checkpointId,
      segment,
      checkpointFile: r.file,
    })
    return {
      ...this.state(),
      segment,
      checkpointFile: r.file,
      compactedTurns: segment.rawIds.length,
    }
  }

  checkpoint(pkg = {}) {
    const a = this._require()
    this._assertIdle('写检查点')
    const currentBefore = structuredClone(a.current)
    const currentFileBefore = this._readText(a.paths.current)
    const r = writeCheckpoint(a.paths.checkpoints, {
      ...pkg,
      projectId: (String(a.archive).match(/项目编号：([^\s|]+)/) || [])[1] || '',
      sessionId: a.current.sessionId,
    })
    a.current.lastCheckpoint = r.checkpoint.checkpointId
    try {
      saveCurrent(a.dir, a.current)
    } catch (e) {
      a.current = structuredClone(currentBefore)
      this._restoreText(a.paths.current, currentFileBefore)
      try { fs.rmSync(r.file, { force: true }) } catch { /* ignore */ }
      throw e
    }
    return { ...this.state(), checkpoint: r.checkpoint }
  }

  /** 跑一次结算：结算器产出结算包 → 写检查点 → 记 lastCheckpoint。 */
  settleRun({ completedGoals = [], checkpointId = '', settler = 'default', context = {}, notify = true } = {}) {
    const a = this._require()
    this._assertIdle('结算')
    const doneIds = new Set((a.current.done || []).map((g) => g.id))
    for (const id of completedGoals) {
      if (doneIds.has(id)) continue
      if (a.current.current?.id === id) throw new Error('当前目标不压，先完成再结算：' + id)
      throw new Error('不是已完成目标，不能结算：' + id)
    }

    const cid = String(checkpointId || 'C-' + Date.now().toString(36))
    const currentBefore = structuredClone(a.current)
    const currentFileBefore = this._readText(a.paths.current)
    const archiveBefore = this._readText(a.paths.archive)
    const checkpointFile = path.join(a.paths.checkpoints, cid + '.json')
    const pkg = runSettle({ state: a.current, completedGoals, checkpointId: cid, context }, { settler })
    // 结算链节点要能指回原文：补上 chain/title/state 和该目标的原始 turn id。
    const allTurns = readTurns(a.paths.transcript).turns
    const projectId = projectIdOf(a.archive)
    const turnAt = new Map(allTurns.map((t) => [String(t.id), String(t.at || '')]))
    for (const n of pkg.chainNodes || []) {
      const goalRaw = allTurns.filter((t) => t.goalId === n.goalId).map((t) => String(t.id))
      n.rawIds = [...new Set([...(Array.isArray(n.rawIds) ? n.rawIds : []), ...goalRaw])]
      n.rawRefs = n.rawIds.map((id) => makeRawRef({
        source: 'work',
        id,
        projectId,
        at: turnAt.get(id) || '',
      }))
      n.chain = n.chain || (projectId ? '项目链-' + projectId : '项目')
      n.title = n.title || n.goal
      n.state = n.state || (n.outcome === 'done' ? '已完成' : n.outcome === 'active' ? '进行中' : n.outcome)
    }
    if (Array.isArray(context?.evidence) && context.evidence.length) {
      pkg.evidence = [...(pkg.evidence || []), ...context.evidence.map(String)]
    }
    const r = writeCheckpoint(a.paths.checkpoints, {
      ...pkg,
      projectId: projectIdOf(a.archive),
      sessionId: a.current.sessionId,
    })

    a.current.lastCheckpoint = cid
    if (completedGoals.length) {
      a.current.compactedGoals = [...new Set([...(a.current.compactedGoals || []), ...completedGoals])]
      const summaries = { ...(a.current.goalSummaries || {}) }
      for (const gid of completedGoals) delete summaries[gid]
      a.current.goalSummaries = summaries
      const currentId = a.current.current?.id || ''
      a.current.workingSummary = currentId ? String(summaries[currentId] || '') : ''
    }
    try {
      saveCurrent(a.dir, a.current)
    } catch (e) {
      a.current = structuredClone(currentBefore)
      this._restoreText(a.paths.current, currentFileBefore)
      try { fs.rmSync(checkpointFile, { force: true }) } catch { /* ignore */ }
      throw e
    }

    let archiveUpdated = false
    if (pkg.archivePatch) {
      try {
        archiveUpdated = this.archiveWriter(a.dir, pkg.archivePatch, { runId: 'settle-' + cid }).changed
        if (!archiveUpdated) throw new Error('项目档案没有写入，结算回滚：' + cid)
      } catch (e) {
        a.current = structuredClone(currentBefore)
        this._restoreText(a.paths.current, currentFileBefore)
        this._restoreText(a.paths.archive, archiveBefore)
        try { fs.rmSync(checkpointFile, { force: true }) } catch { /* ignore */ }
        throw e
      }
    }
    this._invalidateRunState(a, '目标已结算，旧运行不能继续')

    const compactedTurns = readTurns(a.paths.transcript).turns
      .filter((t) => t.goalId && completedGoals.includes(t.goalId)).length
    const result = { ...this.state(), package: pkg, checkpointFile: r.file, compactedTurns, archiveUpdated }
    // 平台级通用提炼的结算口：只发事件，不等它跑完，不阻塞当前会话。
    // finish 会先压住事件，等档案/状态全部提交后再发，避免回滚了还入提炼队列。
    if (notify) this._emitSettled(a, cid, pkg, r.file, archiveUpdated)
    return result
  }

  _emitSettled(a, checkpointId, pkg, checkpointFile, archiveUpdated = false) {
    this.bus?.emit('work:settled', {
      projectDir: a.dir,
      checkpointId,
      package: pkg,
      checkpointFile,
      archiveUpdated,
    })
  }

  /**
   * 完结闸门：
   * 证据 → 完成当前目标 → 结算（链节点 + 检查点）→ 项目档案追加。
   * 四样缺一不算完。
   */
  finish({ evidence = [] } = {}) {
    const a = this._require()
    this._assertIdle('完结目标')
    if (!a.current.current) throw new Error('没有当前目标可完结')
    const ev = (Array.isArray(evidence) ? evidence : []).map((x) => String(x).trim()).filter(Boolean)
    if (!ev.length) throw new Error('完结需要证据：测试结果 / 命令 / 截图')

    const goalId = a.current.current.id
    const checkpointId = 'C-' + Date.now().toString(36)
    const checkpointFile = path.join(a.paths.checkpoints, checkpointId + '.json')
    const beforeCurrent = this._readText(a.paths.current)
    const beforeArchive = this._readText(a.paths.archive)

    let st
    try {
      a.current = saveCurrent(a.dir, completeGoal(a.current, goalId, 'done'))
      st = this.settleRun({ completedGoals: [goalId], checkpointId, context: { evidence: ev }, notify: false })
      if (!st.package.archivePatch) throw new Error('结算包没有档案补丁，完结不算数')
      if (!st.archiveUpdated) throw new Error('项目档案没写进去，完结不算数')
      setProjectStatus(a.paths.archive, '✅ 已完结')
      this._emitSettled(a, checkpointId, st.package, st.checkpointFile, st.archiveUpdated)
    } catch (e) {
      // 完结是一个事务：目标状态、项目档案、检查点任何一步失败都回滚，
      // 不允许出现“目标已完成但没有档案/检查点”的半提交。
      this._restoreText(a.paths.current, beforeCurrent)
      this._restoreText(a.paths.archive, beforeArchive)
      try { fs.rmSync(checkpointFile, { force: true }) } catch { /* ignore */ }
      try { if (beforeCurrent) a.current = JSON.parse(beforeCurrent) } catch { /* ignore */ }
      throw e
    }

    return {
      ...st,
      finish: {
        goalId,
        evidence: ev,
        archiveUpdated: st.archiveUpdated,
        checkpointId: st.package.checkpointId,
      },
    }
  }

  find(query, opts = {}) {
    return findProject(this.root, query, opts)
  }

  scan() {
    return scanProjects(this.root)
  }
}

export function checkWorkState(state) {
  return validateState(state)
}