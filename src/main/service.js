// main/service.js — 轴程框架 · 核心模块
//
// 主会话的领域逻辑：状态、聊天、清空、运行时生命周期。
// 不碰 HTTP，不碰画布 UI；HTTP 适配器在 ./http.js，流式事件走 EventBus。
import { EventBus } from '../shared/event-bus.js'
import { ApprovalBroker } from '../agent/approval.js'
import { MainEvents } from './events.js'
import { normalizeAttachments, attachmentSummary } from '../attachments.js'
import { formatRawRef, normalizeRawRefs } from '../work/raw-ref.js'

export class MainService {
  constructor({ store, createRuntime, runTurn, getDocRev, bus, onUsage, log = () => {} } = {}) {
    if (!store) throw new Error('MainService 需要 store')
    if (typeof createRuntime !== 'function') throw new Error('MainService 需要 createRuntime')
    if (typeof runTurn !== 'function') throw new Error('MainService 需要 runTurn')
    this.__meta = {
      name: 'main-session',
      layer: '核心模块',
      depends: [],
      version: '1.0.0',
    }
    this.store = store
    this.createRuntime = createRuntime
    this.runTurn = runTurn
    this.getDocRev = typeof getDocRev === 'function' ? getDocRev : () => 0
    this.bus = bus instanceof EventBus ? bus : new EventBus()
    this.onUsage = typeof onUsage === 'function' ? onUsage : null
    this.log = log
    this.approvals = new ApprovalBroker()
    this._allowedTools = new Set()
    this.approvalGate = { ask: (req) => this._askToolApproval(req) }
    this.events = new MainEvents({ dir: store.dir })
    this.running = false
    this._busy = false
    this._rt = null
    this._rev = -1
  }

  init() {
    // 这里只做纯内存准备；不启动定时器、不建运行时、不读网络。
    this.log('[main] init')
  }

  start() {
    this.running = true
    this.bus.emit('main:started', {})
    this.log('[main] start')
  }

  async stop() {
    this.running = false
    this.approvals.cancelAll('main-stop')
    await this.stopRuntime()
    this.bus.emit('main:stopped', {})
    this.log('[main] stop')
  }

  async destroy() {
    this.running = false
    this.approvals.cancelAll('main-destroy')
    await this.stopRuntime()
    this.bus.emit('main:destroyed', {})
    this.log('[main] destroy')
  }

  get busy() { return this._busy }

  approve(approvalId, decision) {
    const meta = this.approvals.get(approvalId)
    const ok = this.approvals.resolve(approvalId, decision)
    if (ok && meta) {
      this.events.append({
        type: 'approval.resolved',
        approvalId: meta.approvalId,
        runId: meta.runId,
        name: meta.name,
        decision,
      })
    }
    return ok
  }

  async _askToolApproval(req) {
    if (this._allowedTools.has(req.name)) return 'allow'
    const decision = await this.approvals.ask(req)
    if (decision === 'allow_run') this._allowedTools.add(req.name)
    return decision
  }

  async stopRuntime() {
    const r = this._rt
    this._rt = null
    this._rev = -1
    if (r) {
      try { await r.stop() } catch (e) { this.log('[main] runtime stop 失败: ' + e.message) }
    }
    this.bus.emit('main:runtime-stopped', {})
  }

  async ensureRuntime() {
    const rev = this.getDocRev()
    if (this._rt && this._rev === rev) return this._rt
    if (this._rt) await this.stopRuntime()
    const r = await this.createRuntime()
    // 重启后把模型真正看过的 messages 原样喂回，拼装前缀不变，缓存才有机会命中。
    const hist = this.store.history()
    if (hist.length) r.state.shared.set('history', hist)
    this._rt = r
    this._rev = rev
    this.bus.emit('main:runtime-ready', { revision: rev, history: hist.length })
    return r
  }

  lastAssembly() {
    return this._rt?.state?.shared?.get('last.assembly') ?? null
  }

  lastUsage() {
    return this._rt?.state?.shared?.get('last.usage') ?? null
  }

  async state() {
    const hist = this.store.history()
    const last = this._rt?.state?.shared?.get('last.assembly') ?? null
    const usage = this._rt?.state?.shared?.get('last.usage') ?? null
    return {
      ok: true,
      title: '主会话',
      busy: this._busy,
      running: this.running,
      historyCount: hist.length,
      transcript: this.store.transcript(120),
      events: this.events.read({ tail: 200 }),
      last: last ? {
        at: last.at,
        tokens: last.tokens ?? null,
        history: Array.isArray(last.history) ? last.history.length : 0,
        messages: Array.isArray(last.messages) ? last.messages.length : 0,
        input: String(last.input ?? ''),
      } : null,
      usage,
    }
  }

  /** 按主会话 RawRef 精确回原文；只读 transcript，不碰模型历史。 */
  rawByRefs(refs = []) {
    const input = Array.isArray(refs) ? refs : String(refs || '').split(',')
    const list = normalizeRawRefs(input)
    const mainRefs = list.filter((r) => r.source === 'main')
    const rows = this.store.byIds(mainRefs.map((r) => r.id))
    const byId = new Map(rows.map((r) => [String(r.id), r]))
    const turns = mainRefs
      .map((ref) => {
        const row = byId.get(ref.id)
        if (!row) return null
        return {
          id: row.id,
          at: row.at,
          role: row.role,
          content: String(row.text || ''),
          ref,
        }
      })
      .filter(Boolean)
    const missing = list
      .filter((ref) => ref.source !== 'main' || !byId.has(ref.id))
      .map((ref) => formatRawRef(ref))
    return { ok: true, refs: list, turns, missing }
  }

  async chat(input, { signal, attachments = [] } = {}) {
    const text = String(input ?? '').trim()
    const atts = normalizeAttachments(attachments)
    if (!text && !atts.length) throw new Error('主会话输入为空')
    if (!this.running) throw new Error('主会话模块未启动')
    if (this._busy) {
      const e = new Error('主会话正在回复，等这一轮结束')
      e.code = 'MAIN_BUSY'
      throw e
    }

    this._busy = true
    this.bus.emit('main:turn-start', { input: text })
    const runId = 'run-' + Date.now().toString(36)
    this.events.append({ type: 'run.start', runId, text })
    let textBuf = ''
    let reasonBuf = ''
    const flushText = () => {
      if (!textBuf) return
      this.events.append({ type: 'text.chunk', runId, delta: textBuf })
      textBuf = ''
    }
    const flushReason = () => {
      if (!reasonBuf) return
      this.events.append({ type: 'reasoning.chunk', runId, delta: reasonBuf })
      reasonBuf = ''
    }
    try {
      const result = await this.runTurn(text, (e) => {
        if (e && e.t === 'chunk') {
          flushReason()
          textBuf += String(e.delta ?? '')
          if (textBuf.length >= 160) flushText()
          this.bus.emit('main:chunk', { delta: String(e.delta ?? '') })
        } else if (e && e.t === 'reasoning.chunk') {
          flushText()
          reasonBuf += String(e.delta ?? '')
          if (reasonBuf.length >= 160) flushReason()
        } else if (e && e.t) {
          flushText()
          flushReason()
          this.events.append({ ...e, runId })
          this.bus.emit('main:event', e)
        }
      }, { runtime: () => this.ensureRuntime(), stream: true, signal, attachments: atts, approvals: this.approvalGate })
      flushText()
      flushReason()

      const answer = String(result.text ?? '').trim()
      // 历史存模型真正看过的 messages；流水存给人看的原话和回答。
      this.store.saveHistory(result.history)
      const shownText = text + (atts.length ? ' ' + attachmentSummary(atts) : '')
      const rows = this.store.append([
        { role: 'user', text: shownText },
        { role: 'assistant', text: answer, usage: result.usage },
      ])
      const turnIds = Array.isArray(rows) ? rows.map((r) => r.id).filter(Boolean) : []

      const done = {
        text: answer,
        input: text,
        turnIds,
        dead: result.dead ?? [],
        historyCount: Array.isArray(result.history) ? result.history.length : 0,
        usage: result.usage ?? null,
      }
      if (this.onUsage && done.usage) {
        try { this.onUsage('chat', done.usage) } catch (e) { this.log('[main] 记账失败: ' + e.message) }
      }
      this.bus.emit('main:turn-end', done)
      this.events.append({ type: 'run.done', runId, answer, usage: done.usage })
      return done
    } catch (e) {
      flushText()
      flushReason()
      this.events.append({ type: 'run.error', runId, error: e.message })
      this.bus.emit('main:turn-error', { error: e.message })
      throw e
    } finally {
      this._busy = false
    }
  }

  /**
 * 主动唤醒：模型主动说一句。
 * 模型历史里保留一条 [WAKE] 输入 + 回复，下一轮真人说话时它还知道自己说过什么；
 * 给人看的流水只追加 assistant（origin=wake），不伪造一条用户消息。
 */
async wake(prompt) {
    const text = String(prompt ?? '').trim()
    if (!text) throw new Error('唤醒内容为空')
    if (!this.running) throw new Error('主会话模块未启动')
    if (this._busy) return { ok: false, skipped: true, reason: 'busy' }

    this._busy = true
    this.bus.emit('main:wake-start', {})
    try {
      const result = await this.runTurn(text, () => {}, {
        runtime: () => this.ensureRuntime(),
        stream: false,
      })
      const answer = String(result.text ?? '').trim()
      if (!answer) throw new Error('唤醒没有产出')
      // 假模型会原样复述 [WAKE] 提示，写进流水既难看也没意义。
      if (answer.startsWith('[echo]') || answer.includes('[WAKE] 你主动醒了')) {
        throw new Error('唤醒返回了假模型复述；先在设置里配好真模型')
      }
      this.store.saveHistory(result.history)
      const rows = this.store.append([
        { role: 'assistant', text: answer, origin: 'wake', usage: result.usage },
      ])
      if (this.onUsage && result.usage) {
        try { this.onUsage('chat', result.usage) } catch (e) { this.log('[main] 记账失败: ' + e.message) }
      }
      const done = {
        ok: true,
        origin: 'wake',
        text: answer,
        turnIds: Array.isArray(rows) ? rows.map((r) => r.id).filter(Boolean) : [],
        usage: result.usage ?? null,
      }
      this.bus.emit('main:wake-end', done)
      return done
    } catch (e) {
      this.bus.emit('main:wake-error', { error: e.message })
      // 唤醒失败时丢掉本轮临时 history，下一次真人说话再从存档回灌。
      try { await this.stopRuntime() } catch { /* ignore */ }
      throw e
    } finally {
      this._busy = false
    }
  }

  async clear() {
    if (this._busy) {
      const e = new Error('主会话正在回复，等这一轮结束')
      e.code = 'MAIN_BUSY'
      throw e
    }
    this.store.clear()
    this.events.clear()
    this._allowedTools.clear()
    this.approvals.cancelAll('main-clear')
    await this.stopRuntime()
    this.bus.emit('main:cleared', {})
    return { ok: true }
  }
}