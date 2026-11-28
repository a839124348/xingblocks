// refine/service.js — 通用提炼 LLM（全局平台级核心模块）
//
// 同一套模型配置，两个调用口：
//   chat        主会话聊天轮次 → 链节点 / 规则候选
//   settlement  工作会话结算包 → 规范摘要 / 规则增量 / 档案补丁
//
// 不写链网/规则卡/档案；只把候选放进收件箱，等图书管理员/人处理。
import { chat as defaultChat, effectiveConfig } from '../openai.js'
import { EventBus } from '../shared/event-bus.js'
import { validateSettlement } from '../work/settle.js'
import {
  CHAT_PROMPT_VERSION,
  SETTLEMENT_PROMPT_VERSION,
  buildChatMessages,
  buildSettlementMessages,
  parseJsonObject,
} from './prompts.js'
import { validateChatCandidates, validateSettlementCandidates } from './librarian.js'
import { applyCandidate, createChainStore } from './library.js'
import { makeRawRef } from '../work/raw-ref.js'
import { writeChainHeader } from '../work/memory-port.js'
import { HEADER_PROMPT_VERSION, buildHeaderMessages } from './header.js'

export const REFINE_MODEL = {
  // 留空就让「设置」里的模型地址/模型名生效；环境变量仍然优先。
  baseURL: process.env.XINGBLOCKS_BASE_URL || '',
  model: process.env.XINGBLOCKS_REFINE_MODEL || process.env.XINGBLOCKS_MODEL || '',
  apiKeyEnv: process.env.XINGBLOCKS_KEY_ENV || 'DEEPSEEK_API_KEY',
  temperature: 0.2,
  maxTokens: 2400,
}

function normalizeTurns(turns) {
  if (!Array.isArray(turns)) throw new Error('turns 必须是数组')
  return turns.map((t, i) => ({
    id: String(t?.id || 't-' + (i + 1)),
    role: t?.role === 'assistant' ? 'assistant' : 'user',
    text: String(t?.text ?? t?.content ?? '').trim(),
    at: String(t?.at || ''),
  })).filter((t) => t.text)
}

function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export class RefineService {
  constructor({
    store, chatFn = defaultChat, bus, model = REFINE_MODEL, chainStoreFactory = createChainStore,
    onUsage, log = () => {}, stub = false, headerAuto = true, headerDailyCap = 0,
  } = {}) {
    if (!store) throw new Error('RefineService 需要 store')
    if (typeof chatFn !== 'function') throw new Error('RefineService 需要 chatFn')
    this.__meta = {
      name: 'refiner',
      layer: '核心模块',
      depends: [],
      version: '1.0.0',
    }
    this.store = store
    this.chatFn = chatFn
    this.bus = bus instanceof EventBus ? bus : new EventBus()
    this.model = effectiveConfig(model)
    this.log = log
    this.stub = stub === true
    this.chainStoreFactory = typeof chainStoreFactory === 'function'
      ? chainStoreFactory
      : createChainStore
    this.onUsage = typeof onUsage === 'function' ? onUsage : null
    this.running = false
    this._active = 0
    // 链头后台刷新：写库只入队，不阻塞、不在 apply 里同步调模型。
    this.headerAuto = headerAuto !== false && process.env.XINGBLOCKS_HEADER_AUTO !== '0'
    this.headerDailyCap = Math.max(1, Number(headerDailyCap || process.env.XINGBLOCKS_HEADER_DAILY || 10) || 10)
    this._headerQueue = []
    this._headerQueued = new Set()
    this._headerDrainPromise = null
    this._headerDay = localDay()
    this._headerCalls = 0
  }

  init() { this.log('[refine] init') }

  start() {
    this.running = true
    this.bus.emit('refine:started', {})
    this.log('[refine] start')
  }

  stop() {
    this.running = false
    this._headerQueue = []
    this._headerQueued.clear()
    this.bus.emit('refine:stopped', {})
    this.log('[refine] stop')
  }

  destroy() {
    this.running = false
    this.bus.emit('refine:destroyed', {})
    this.log('[refine] destroy')
  }

  get busy() { return this._active > 0 }

  state() {
    return {
      ok: true,
      running: this.running,
      busy: this.busy,
      model: { model: this.model.model, baseURL: this.model.baseURL },
      stub: this.stub,
      prompts: {
        chat: CHAT_PROMPT_VERSION,
        settlement: SETTLEMENT_PROMPT_VERSION,
        header: HEADER_PROMPT_VERSION,
      },
      inbox: this.store.counts(),
      header: {
        auto: this.headerAuto,
        queued: this._headerQueue.length,
        running: !!this._headerDrainPromise,
        callsToday: this._headerCalls,
        cap: this.headerDailyCap,
        day: this._headerDay,
      },
    }
  }

  async _call(messages, stubPayload) {
    if (this.stub) return { text: JSON.stringify(stubPayload), usage: null }
    const { message, usage } = await this.chatFn(this.model, { messages })
    return { text: String(message?.content ?? ''), usage: usage || null }
  }

  _recordUsage(usage) {
    if (!this.onUsage || !usage) return
    try { this.onUsage('refine', usage) } catch (e) { this.log('[refine] 记账失败: ' + e.message) }
  }

  async chat({ turns = [], source = 'main' } = {}) {
    if (!this.running) throw new Error('通用提炼模块未启动')
    const list = normalizeTurns(turns)
    if (!list.length) throw new Error('没有可提炼的轮次')
    this._active += 1
    const at = new Date().toISOString()
    this.bus.emit('refine:chat-start', { at, turns: list.length, source })
    try {
      const r = await this._call(buildChatMessages({ turns: list }), {
        chainNodes: [],
        rules: [],
        projects: [],
        notes: ['stub'],
      })
      this._recordUsage(r.usage)
      const parsed = parseJsonObject(r.text)
      const v = validateChatCandidates(parsed)
      if (!v.ok) throw new Error('聊天提炼结果不合法：' + v.errors.join('；'))
      const refSource = source === 'main' ? 'main' : 'work'
      const atById = new Map(list.map((t) => [String(t.id), String(t.at || '')]))
      for (const n of v.value.chainNodes) {
        if (Array.isArray(n.rawRefs) && n.rawRefs.length) continue
        n.rawRefs = (n.rawIds || []).map((id) => makeRawRef({
          source: refSource,
          id,
          at: atById.get(String(id)) || '',
        }))
      }
      const item = this.store.append({
        mode: 'chat',
        source,
        payload: v.value,
        meta: {
          promptVersion: CHAT_PROMPT_VERSION,
          model: this.model.model,
          turns: list.length,
          usage: r.usage,
        },
      })
      this.bus.emit('refine:chat-ready', {
        id: item.id,
        chainNodes: v.value.chainNodes.length,
        rules: v.value.rules.length,
      })
      return { ok: true, item, candidates: v.value, usage: r.usage, promptVersion: CHAT_PROMPT_VERSION }
    } catch (e) {
      this.bus.emit('refine:error', { mode: 'chat', error: e.message })
      throw e
    } finally {
      this._active -= 1
    }
  }

  async settlement({ package: pkg, project = null, rules = null, projectDir = '' } = {}) {
    if (!this.running) throw new Error('通用提炼模块未启动')
    const sv = validateSettlement(pkg)
    if (!sv.ok) throw new Error('结算包不合法：' + sv.errors.join('；'))
    this._active += 1
    const at = new Date().toISOString()
    this.bus.emit('refine:settlement-start', { at, checkpointId: pkg.checkpointId })
    try {
      const stubPayload = {
        summary: pkg.summary || '',
        chainNodes: pkg.chainNodes || [],
        rulesDelta: pkg.rulesDelta || { add: [], replace: [], retire: [] },
        archivePatch: pkg.archivePatch || '',
        evidence: pkg.evidence || [],
      }
      const r = await this._call(buildSettlementMessages({ package: pkg, project, rules }), stubPayload)
      this._recordUsage(r.usage)
      let parsed
      let fallback = false
      try {
        parsed = parseJsonObject(r.text)
      } catch (e) {
        // 模型 JSON 坏了时，不能把链节点和 rawIds 一起丢掉；退回结算包原文，至少保住链接。
        parsed = stubPayload
        fallback = true
        this.log('[refine] 结算归纳 JSON 解析失败，使用结算包兜底: ' + e.message)
      }
      const v = validateSettlementCandidates(parsed, { package: pkg })
      if (!v.ok) throw new Error('结算归纳结果不合法：' + v.errors.join('；'))
      // 模型可以改摘要，但不能把链节点的链名和 rawIds 弄丢；缺的从输入结算包补回。
      const srcNodes = Array.isArray(pkg.chainNodes) ? pkg.chainNodes : []
      const srcByGoal = new Map(srcNodes.map((n) => [String(n.goalId || ''), n]))
      for (const n of v.value.chainNodes) {
        const src = srcByGoal.get(String(n.goalId || ''))
        if (!src) continue
        if (!Array.isArray(n.rawIds) || !n.rawIds.length) {
          n.rawIds = Array.isArray(src.rawIds) ? src.rawIds.map(String) : []
        }
        if (!Array.isArray(n.rawRefs) || !n.rawRefs.length) {
          n.rawRefs = Array.isArray(src.rawRefs) ? src.rawRefs.map((r) => ({ ...r })) : []
        }
        n.chain = String(src.chain || n.chain || '项目')
        n.title = n.title || String(src.title || src.goal || n.goal || '')
        n.state = n.state || String(src.state || '')
      }
      for (const src of srcNodes) {
        if (v.value.chainNodes.some((n) => String(n.goalId || '') === String(src.goalId || ''))) continue
        v.value.chainNodes.push({
          ...src,
          chain: src.chain || '项目',
          title: src.title || src.goal || '',
          state: src.state || (src.outcome === 'done' ? '已完成' : src.outcome === 'active' ? '进行中' : '已结束'),
          rawIds: Array.isArray(src.rawIds) ? src.rawIds.map(String) : [],
        })
      }
      const item = this.store.append({
        mode: 'settlement',
        source: 'work',
        payload: v.value,
        meta: {
          promptVersion: SETTLEMENT_PROMPT_VERSION,
          model: this.model.model,
          checkpointId: pkg.checkpointId,
          projectDir: String(projectDir || ''),
          fallback,
          usage: r.usage,
        },
      })
      this.bus.emit('refine:settlement-ready', {
        id: item.id,
        checkpointId: pkg.checkpointId,
        chainNodes: v.value.chainNodes.length,
        fallback,
      })
      return { ok: true, item, candidates: v.value, usage: r.usage, promptVersion: SETTLEMENT_PROMPT_VERSION, fallback }
    } catch (e) {
      this.bus.emit('refine:error', { mode: 'settlement', error: e.message })
      throw e
    } finally {
      this._active -= 1
    }
  }

  _rollHeaderDay() {
    const day = localDay()
    if (day !== this._headerDay) {
      this._headerDay = day
      this._headerCalls = 0
    }
  }

  /** 把链名放进后台刷新队列；返回是否入队。重复链名不会重复排。 */
  queueHeader(name) {
    if (!this.headerAuto) return false
    const chainName = String(name || '').trim()
    if (!chainName) return false
    this._rollHeaderDay()
    if (this._headerQueued.has(chainName)) return false
    if (this._headerCalls >= this.headerDailyCap) {
      this.bus.emit('refine:header-skip', { name: chainName, reason: 'daily-cap', cap: this.headerDailyCap })
      return false
    }
    this._headerQueued.add(chainName)
    this._headerQueue.push(chainName)
    setTimeout(() => { this._drainHeaders().catch(() => {}) }, 0).unref?.()
    return true
  }

  _drainHeaders() {
    if (this._headerDrainPromise) return this._headerDrainPromise
    const run = (async () => {
      while (this._headerQueue.length) {
        this._rollHeaderDay()
        if (this._headerCalls >= this.headerDailyCap) {
          const left = this._headerQueue.splice(0)
          for (const n of left) this._headerQueued.delete(n)
          this.bus.emit('refine:header-skip', { names: left, reason: 'daily-cap', cap: this.headerDailyCap })
          break
        }
        const name = this._headerQueue.shift()
        this._headerQueued.delete(name)
        this._headerCalls += 1
        try {
          await this.chainHeader(name)
        } catch (e) {
          this.log('[refine] 链头后台刷新失败 ' + name + '：' + (e.message || e))
          this.bus.emit('refine:error', { mode: 'header', name, error: e.message || String(e) })
        }
      }
    })()
    this._headerDrainPromise = run.finally(() => {
      this._headerDrainPromise = null
      if (this._headerQueue.length) this._drainHeaders().catch(() => {})
    })
    return this._headerDrainPromise
  }

  /** 测试/显式收尾：等当前队列跑完。 */
  async flushHeaders() {
    while (this._headerQueue.length || this._headerDrainPromise) {
      await this._drainHeaders()
      await new Promise((r) => setImmediate(r))
    }
  }

  async apply(id, { projectDir = '' } = {}) {
    if (!this.running) throw new Error('通用提炼模块未启动')
    const item = this.store.get(id)
    if (!item) throw new Error('没有这个候选：' + id)
    if (item.status !== 'accepted') throw new Error('只有 accepted 候选能写库，当前：' + item.status)
    const dir = String(projectDir || item.meta?.projectDir || '')
    let chainStore = null
    try { chainStore = this.chainStoreFactory() } catch { /* 核星不可用时由 applyCandidate 报错 */ }
    const result = applyCandidate(item, { projectDir: dir, chainStore })
    if (Array.isArray(result.headerChains) && result.headerChains.length) {
      result.headersQueued = result.headerChains.filter((name) => this.queueHeader(name))
    }
    if (result.applied > 0) {
      this.store.markApplied(id, result)
      this.bus.emit('refine:applied', { id, applied: result.applied, warnings: result.warnings })
      return { ok: result.ok, item: this.store.get(id), result }
    }
    return {
      ok: false,
      item,
      result,
      error: result.errors[0] || result.warnings[0] || '没有可写入的内容',
    }
  }

  async chainHeader(name) {
    if (!this.running) throw new Error('通用提炼模块未启动')
    const chainName = String(name || '').trim()
    if (!chainName) throw new Error('缺链名')
    const store = this.chainStoreFactory()
    const chain = store.get(chainName)
    if (!chain) throw new Error('没有这条链：' + chainName)
    const nodes = Array.isArray(chain.nodes) ? chain.nodes : []
    if (!nodes.length) throw new Error('这条链还是空的，不用写链头')
    this._active += 1
    this.bus.emit('refine:header-start', { name: chainName, nodes: nodes.length })
    try {
      const r = await this._call(
        buildHeaderMessages({ chainName, oldHeader: chain.header || '', nodes }),
        { header: `[stub] ${chainName} 共 ${nodes.length} 节` },
      )
      this._recordUsage(r.usage)
      const parsed = parseJsonObject(r.text)
      const header = String(parsed.header || '').trim()
      if (!header) throw new Error('链头为空')
      if (header.length > 500) throw new Error('链头超过 500 字')
      const wr = writeChainHeader(store, chainName, header, { by: 'llm', nodeCount: nodes.length })
      if (!wr?.ok) throw new Error('写链头失败：' + (wr?.error || ''))
      this.bus.emit('refine:header-updated', { name: chainName, nodes: nodes.length })
      return {
        ok: true,
        name: chainName,
        header,
        nodeCount: nodes.length,
        usage: r.usage ?? null,
        promptVersion: HEADER_PROMPT_VERSION,
      }
    } catch (e) {
      this.bus.emit('refine:error', { mode: 'header', error: e.message })
      throw e
    } finally {
      this._active -= 1
    }
  }

  inbox(opts = {}) {
    return { ok: true, items: this.store.list(opts), counts: this.store.counts() }
  }

  setStatus(id, status) {
    const item = this.store.updateStatus(id, status)
    this.bus.emit('refine:inbox-status', { id, status: item.status })
    return { ok: true, item }
  }
}