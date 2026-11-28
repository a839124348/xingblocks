// refine/auto.js — 通用提炼的自动触发器（平台级核心模块）
//
// 保守策略：
//   - 主会话：turn-end 只入队，累计 batch 轮才批量跑聊天提炼；
//   - 工作会话：settleRun 产出结算包后自动跑一次结算归纳；
//   - 产出仍进 pending 收件箱，不自动接受、不自动写库；
//   - 有每日调用上限、失败重试/退避，不阻塞会话。
export class AutoRefine {
  constructor({
    queue,
    refiner,
    loadTurns,
    bus,
    batch = Number(process.env.XINGBLOCKS_REFINE_BATCH) || 20,
    dailyCap = Number(process.env.XINGBLOCKS_REFINE_DAILY) || 30,
    log = () => {},
    retryMs = 60_000,
  } = {}) {
    if (!queue) throw new Error('AutoRefine 需要 queue')
    if (!refiner) throw new Error('AutoRefine 需要 refiner')
    this.__meta = {
      name: 'auto-refine',
      layer: '核心模块',
      depends: ['refiner'],
      version: '1.0.0',
    }
    this.queue = queue
    this.refiner = refiner
    this.loadTurns = typeof loadTurns === 'function' ? loadTurns : () => []
    this.bus = bus
    this.batch = Math.max(1, Number(batch) || 20)
    this.dailyCap = Math.max(1, Number(dailyCap) || 30)
    this.retryMs = Math.max(1000, Number(retryMs) || 60_000)
    this.log = log
    this.running = false
    this.busy = false
    this._timer = null
    this._retryAt = 0
    this._lastRunAt = 0
    this._lastError = ''
    this._offs = []
  }

  init() { this.log('[auto-refine] init') }

  start() {
    this.running = true
    if (this.bus && typeof this.bus.on === 'function') {
      this._offs.push(this.bus.on('main:turn-end', (d) => this.onMainTurn(d)))
      this._offs.push(this.bus.on('work:settled', (d) => this.onWorkSettled(d)))
    }
    this.bus?.emit?.('auto-refine:started', {})
    this.log('[auto-refine] start')
  }

  stop() {
    this.running = false
    for (const off of this._offs.splice(0)) { try { off() } catch { /* ignore */ } }
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    this.bus?.emit?.('auto-refine:stopped', {})
    this.log('[auto-refine] stop')
  }

  destroy() {
    this.stop()
    this.bus?.emit?.('auto-refine:destroyed', {})
    this.log('[auto-refine] destroy')
  }

  onMainTurn(d = {}) {
    if (!this.running) return 0
    const ids = Array.isArray(d.turnIds) ? d.turnIds : []
    if (!ids.length) return 0
    const added = this.queue.enqueueTurns(ids, d.at || new Date().toISOString())
    if (added) this.bus?.emit?.('auto-refine:queued', { kind: 'turns', added, pending: this.queue.counts().turns })
    if (this.queue.counts().turns >= this.batch * 2) this.schedule(300)
    return added
  }

  onWorkSettled(d = {}) {
    if (!this.running) return null
    if (!d.package) return null
    const item = this.queue.enqueueSettlement({
      package: d.package,
      projectDir: d.projectDir || '',
      checkpointId: d.checkpointId || d.package.checkpointId || '',
    })
    this.bus?.emit?.('auto-refine:queued', { kind: 'settlement', id: item.id })
    this.schedule(300)
    return item
  }

  /** 段压缩只写检查点，不进入提炼/链网；这里不再处理 work:segment。 */

  schedule(ms = 500) {
    if (!this.running || this.busy || this._timer) return
    const wait = Math.max(0, Number(ms) || 0)
    this._timer = setTimeout(() => {
      this._timer = null
      this.runNow().catch((e) => this.log('[auto-refine] 自动提炼失败: ' + e.message))
    }, wait)
    this._timer.unref?.()
  }

  async runNow({ force = false } = {}) {
    if (!this.running || this.busy) return { ok: false, skipped: true }
    if (!force && Date.now() < this._retryAt) return { ok: false, skipped: true, retryAt: this._retryAt }
    this.busy = true
    const done = []
    let thrown = null
    try {
      // 1) 结算包优先：结算后立即归纳，但不阻塞会话。
      // 单个包失败只记 attempts，并跳过它继续处理后面的包，避免队头堵死队尾。
      const skippedSettlements = new Set()
      while (this.queue.canCall(this.dailyCap)) {
        const item = this.queue.peekSettlements(Infinity).find((x) => !skippedSettlements.has(x.id))
        if (!item) break
        try {
          const r = await this.refiner.settlement({ package: item.package, projectDir: item.projectDir || '' })
          this.queue.removeSettlement(item.id)
          this.queue.bumpCall()
          done.push({ kind: 'settlement', id: item.id, inboxId: r.item?.id })
          this.bus?.emit?.('auto-refine:settlement-done', { id: item.id, inboxId: r.item?.id })
        } catch (e) {
          const attempts = this.queue.bumpSettlementAttempt(item.id)
          if (attempts >= 3) this.queue.removeSettlement(item.id)
          else skippedSettlements.add(item.id)
          thrown = e
          this.bus?.emit?.('auto-refine:error', { kind: 'settlement', id: item.id, error: e.message, attempts })
        }
      }

      // 2) 主会话：够 batch 才跑；只取队列里的 id，再从 MainStore 取正文。
      while (!thrown && this.queue.peekTurns(this.batch * 2).length >= this.batch * 2 && this.queue.canCall(this.dailyCap)) {
        const items = this.queue.peekTurns(this.batch * 2)
        const ids = items.map((x) => x.id)
        const rows = await this.loadTurns(ids)
        if (!Array.isArray(rows) || !rows.length) {
          this.queue.removeTurns(ids)
          this.bus?.emit?.('auto-refine:error', { kind: 'turns', error: '队列里的轮次已不在主会话存档' })
          continue
        }
        try {
          const r = await this.refiner.chat({ turns: rows, source: 'main' })
          this.queue.removeTurns(ids)
          this.queue.bumpCall()
          done.push({ kind: 'chat', turns: ids.length, inboxId: r.item?.id })
          this.bus?.emit?.('auto-refine:chat-done', { turns: ids.length, inboxId: r.item?.id })
        } catch (e) {
          const attempts = this.queue.bumpTurnAttempts(ids)
          if (attempts >= 3) this.queue.removeTurns(ids)
          thrown = e
          this.bus?.emit?.('auto-refine:error', { kind: 'turns', error: e.message, attempts })
          break
        }
      }
      if (done.length) this._lastRunAt = Date.now()
      return { ok: true, done, queue: this.queue.counts() }
    } catch (e) {
      thrown = e
      throw e
    } finally {
      this.busy = false
      if (thrown) {
        this._lastError = thrown.message || String(thrown)
        this._retryAt = Date.now() + this.retryMs
        this.schedule(this.retryMs)
      } else if (done.length) {
        this._lastError = ''
      }
    }
  }

  state() {
    return {
      running: this.running,
      busy: this.busy,
      batch: this.batch,
      batchMessages: this.batch * 2,
      dailyCap: this.dailyCap,
      queue: this.queue.counts(),
      retryAt: this._retryAt || null,
      lastRunAt: this._lastRunAt ? new Date(this._lastRunAt).toISOString() : null,
      lastError: this._lastError || '',
    }
  }

  /** 手动提炼已经处理过的轮次，从自动队列里撤掉，避免重复。 */
  clearQueuedTurns(ids) {
    if (Array.isArray(ids) && ids.length) this.queue.removeTurns(ids)
  }

  /** 手动结算提炼已经处理过的检查点，从自动队列里撤掉。 */
  clearQueuedSettlement(checkpointId) {
    this.queue.removeSettlementsByCheckpoint(checkpointId)
  }
}