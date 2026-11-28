// ui/modules/main-session.js — 轴程框架 · 独立模块
//
// 主会话的界面：聊天气泡、流式输出、统计卡、清空。
// 只通过 ctx 注入的 $ / api / memCard 和 EventBus 工作；不直接碰别的模块状态。
(function (global) {
  'use strict'

  const QUICK_PROMPTS = [
    ['理一下最近', '帮我理一下最近记住的事，挑重要的说。'],
    ['继续昨天', '我们继续昨天没说完的那件事。'],
    ['随便聊聊', '今天想随便聊聊，你先起个头。'],
  ]

  function timeLabel(at) {
    if (!at) return ''
    const d = new Date(at)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }

  function timeTitle(at) {
    if (!at) return ''
    const d = new Date(at)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleString('zh-CN', { hour12: false })
  }

  function eventLine(e) {
    const name = e.name || '工具'
    switch (e.type) {
      case 'run.start': return '运行开始'
      case 'run.done': return '运行完成'
      case 'run.error': return '运行失败：' + String(e.error || '').slice(0, 160)
      case 'tool.start': return '调用 ' + name
      case 'tool.result': return name + ' 完成：' + String(e.preview || '').slice(0, 140)
      case 'tool.error': return name + ' 失败：' + String(e.error || '').slice(0, 140)
      case 'tool.denied': return name + ' 被拒绝'
      case 'approval.required': return '等待审批：' + name
      case 'approval.resolved': return '审批：' + name + ' → ' + (e.decision || '')
      case 'approval.expired': return '审批过期：' + name
      case 'preflight': return '预检：' + name + ' → ' + (e.verdict || '')
      case 'preflight.review': return '复核：' + name + ' → ' + (e.verdict || '')
      case 'subagent.start': return '子代理开始：' + String(e.task || '').slice(0, 100)
      case 'subagent.end': return '子代理结束' + (e.ok === false ? '（失败）' : '')
      case 'subagent.progress': return '子代理：' + String(e.stage || '') + (e.name ? ' ' + e.name : '')
      case 'checkpoint': return '检查点 · 第 ' + (e.step || '?') + ' 步'
      default: return String(e.type || '')
    }
  }

  const MainModule = {
    __meta: {
      name: 'main-session',
      layer: '独立模块',
      depends: [],
      version: '1.0.0',
    },

    configure(ctx) {
      this.ctx = ctx
      this.state = { data: null, busy: false, attachments: [] }
      this.bus = global.EventBus || new global.EventBusClass()
      this._abort = null
      this._bound = false
      this._stick = true
      this._clock = null
      this._toolCards = new Map()
      this._approvals = new Map()
    },

    init() {
      if (!this.ctx) throw new Error('主会话模块未 configure（缺 $ / api / memCard）')
      this.bind()
      this.bus.emit('main:init', {})
    },

    start() {
      this.bus.emit('main:started', {})
      this.load()
      this.startClock()
    },

    stop() {
      this.stopClock()
      this.state.busy = false
      if (this._abort) { try { this._abort.abort() } catch { /* ignore */ } }
      this._abort = null
      const btn = this.ctx?.$('main-send')
      if (btn) btn.disabled = false
      const stopBtn = this.ctx?.$('main-stop')
      if (stopBtn) stopBtn.classList.add('hidden')
      this.bus.emit('main:stopped', {})
    },

    destroy() {
      this.stop()
      this.ctx = null
      this.bus.emit('main:destroyed', {})
    },

    show() {
      const $ = this.ctx.$
      $('mainview').classList.remove('hidden')
      this.bus.emit('main:opened', {})
      this.load()
      this.startClock()
      setTimeout(() => { try { $('main-input').focus() } catch { /* ignore */ } }, 60)
    },

    hide() {
      const $ = this.ctx.$
      this.stopClock()
      $('mainview').classList.add('hidden')
      this.bus.emit('main:closed', {})
    },

    bind() {
      if (this._bound) return
      this._bound = true
      const $ = this.ctx.$
      $('main-trace').onclick = () => { if (typeof global.openTrace === 'function') global.openTrace() }
      $('main-clear').onclick = () => this.clear()
      $('main-send').onclick = () => this.send()
      $('main-stop').onclick = () => this.stopStream()
      $('main-scroll').onclick = () => this.scrollToBottom(true)
      $('main-input').addEventListener('input', () => {
        this.autoGrow()
        this.updateSend()
      })
      $('main-input').addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); this.send() }
      })
      $('main-input').addEventListener('paste', async (ev) => {
        try {
          if (typeof global.attachmentsFromPaste !== 'function') return
          const list = await global.attachmentsFromPaste(ev)
          if (!list.length) return
          ev.preventDefault()
          this.state.attachments.push(...list)
          if (this.state.attachments.length > 4) this.state.attachments = this.state.attachments.slice(-4)
          this.renderAttachments()
          this.updateSend()
        } catch (e) {
          $('main-hint').textContent = e.message
        }
      })
      $('main-log').addEventListener('scroll', () => {
        this._stick = this.nearBottom()
        this.updateScrollButton()
      })
      this.autoGrow()
      this.updateSend()
    },

    nearBottom() {
      const log = this.ctx.$('main-log')
      return log.scrollHeight - log.scrollTop - log.clientHeight < 90
    },

    updateScrollButton() {
      const btn = this.ctx.$('main-scroll')
      if (!btn) return
      btn.classList.toggle('hidden', this.nearBottom())
    },

    scrollToBottom(smooth = false) {
      const log = this.ctx.$('main-log')
      this._stick = true
      if (smooth && typeof log.scrollTo === 'function') log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' })
      else log.scrollTop = log.scrollHeight
      this.updateScrollButton()
    },

    scroll() {
      if (this._stick) this.scrollToBottom(false)
    },

    autoGrow() {
      const input = this.ctx.$('main-input')
      if (!input) return
      input.style.height = 'auto'
      input.style.height = Math.min(150, Math.max(48, input.scrollHeight)) + 'px'
    },

    updateSend() {
      const $ = this.ctx.$
      const text = $('main-input')?.value.trim() || ''
      $('main-send').disabled = this.state.busy || (!text && !this.state.attachments.length)
    },

    renderAttachments() {
      const global = window
      if (typeof global.renderAttachBar === 'function') {
        global.renderAttachBar(this.ctx.$('main-attachments'), this.state.attachments, (i) => {
          this.state.attachments.splice(i, 1)
          this.renderAttachments()
          this.updateSend()
        })
      }
    },

    onToolEvent(e) {
      const $ = this.ctx.$
      const id = String(e.callId || e.id || e.name || 'tool')
      let card = this._toolCards.get(id)
      if (e.t === 'tool.start' || !card) {
        const el = document.createElement('div')
        el.className = 'main-tool'
        const head = document.createElement('div')
        head.className = 'main-tool-head'
        head.textContent = '工具 · ' + (e.name || 'unknown')
        const state = document.createElement('span')
        state.className = 'main-tool-state'
        state.textContent = '调用中'
        head.append(state)
        const body = document.createElement('div')
        body.className = 'main-tool-body'
        try { body.textContent = JSON.stringify(e.args || {}).slice(0, 240) } catch { body.textContent = '' }
        el.append(head, body)
        $('main-log').append(el)
        card = { el, state, body }
        this._toolCards.set(id, card)
        this.scroll()
      }
      if (e.t === 'tool.progress') {
        card.state.textContent = '进行中'
        if (e.message) card.body.textContent = String(e.message).slice(0, 240)
      } else if (e.t === 'tool.result') {
        card.el.classList.add('ok')
        card.state.textContent = '完成'
        card.body.textContent = String(e.preview || '').slice(0, 300)
      } else if (e.t === 'tool.error') {
        card.el.classList.add('bad')
        card.state.textContent = '失败'
        card.body.textContent = String(e.error || '').slice(0, 300)
      } else if (e.t === 'tool.denied') {
        card.el.classList.add('bad')
        card.state.textContent = '已拒绝'
        card.body.textContent = '审批未通过，工具没有执行'
      }
      this.scroll()
    },

    onApprovalEvent(e) {
      const $ = this.ctx.$
      const id = String(e.approvalId || '')
      if (!id) return
      if (e.t === 'approval.expired') {
        const hit = this._approvals.get(id)
        if (hit) {
          hit.el.classList.add('bad')
          hit.state.textContent = '已过期'
          hit.actions.textContent = ''
        }
        return
      }
      if (e.t !== 'approval.required' || this._approvals.has(id)) return

      const el = document.createElement('div')
      el.className = 'main-tool approval'
      const head = document.createElement('div')
      head.className = 'main-tool-head'
      head.textContent = '需要审批 · ' + (e.name || '工具')
      const state = document.createElement('span')
      state.className = 'main-tool-state'
      state.textContent = e.risk || 'write'
      head.append(state)
      const body = document.createElement('div')
      body.className = 'main-tool-body'
      try { body.textContent = JSON.stringify(e.args || {}).slice(0, 500) } catch { body.textContent = '' }
      const actions = document.createElement('div')
      actions.className = 'main-approval-actions'
      const mk = (label, decision, cls = '') => {
        const b = document.createElement('button')
        b.type = 'button'
        b.textContent = label
        if (cls) b.className = cls
        b.onclick = () => this.resolveApproval(id, decision)
        return b
      }
      actions.append(mk('允许一次', 'allow_once', 'primary'), mk('本会话允许', 'allow_run'), mk('拒绝', 'deny', 'danger'))
      el.append(head, body, actions)
      $('main-log').append(el)
      this._approvals.set(id, { el, state, actions })
      this.scroll()
    },

    async resolveApproval(approvalId, decision) {
      const hit = this._approvals.get(approvalId)
      try {
        await this.ctx.api('/api/agent/approve', { approvalId, decision })
        if (hit) {
          hit.el.classList.toggle('bad', decision === 'deny')
          hit.state.textContent = decision === 'deny' ? '已拒绝' : (decision === 'allow_run' ? '本会话允许' : '已允许')
          hit.actions.textContent = ''
        }
        this.ctx.$('main-hint').textContent = decision === 'deny' ? '已拒绝，工具不会执行' : '已允许，继续执行'
      } catch (e) {
        this.ctx.$('main-hint').textContent = '审批失败：' + e.message
      }
    },

    async copyText(text) {
      try {
        await navigator.clipboard.writeText(String(text || ''))
        this.ctx.$('main-hint').textContent = '已复制'
      } catch {
        this.ctx.$('main-hint').textContent = '复制失败，手动选中吧'
      }
    },

    append(role, text, at = '') {
      const $ = this.ctx.$
      const el = document.createElement('div')
      el.className = 'main-msg ' + (role === 'wake' ? 'assistant wake' : role)
      const head = document.createElement('div')
      head.className = 'msg-head'
      const who = document.createElement('div')
      who.className = 'who'
      who.textContent = role === 'user' ? '你' : (role === 'wake' ? '星枢 · 主动' : '星枢')
      const time = document.createElement('span')
      time.className = 'msg-time'
      time.textContent = timeLabel(at)
      time.title = timeTitle(at)
      const copy = document.createElement('button')
      copy.type = 'button'
      copy.className = 'msg-copy'
      copy.textContent = '复制'
      copy.onclick = () => this.copyText(text)
      head.append(who, time, copy)
      const body = document.createElement('div')
      if ((role === 'assistant' || role === 'wake') && typeof window.mdLite === 'function') {
        body.innerHTML = window.mdLite(text || '')
      } else {
        body.textContent = text || ''
      }
      el.append(head, body)
      $('main-log').append(el)
      this.scroll()
      return { el, body, time }
    },

    renderEventReplay(events) {
      const $ = this.ctx.$
      const rows = Array.isArray(events) ? events : []
      if (!rows.length) return
      const lastRun = [...rows].reverse().find((e) => e.runId)?.runId || ''
      const list = lastRun ? rows.filter((e) => e.runId === lastRun) : rows.slice(-30)
      if (!list.length) return
      const shown = list.filter((e) => e.type !== 'text.chunk' && e.type !== 'reasoning.chunk')
      const el = document.createElement('details')
      el.className = 'main-tool main-replay'
      const head = document.createElement('summary')
      head.className = 'main-tool-head'
      head.textContent = '上次运行事件 · ' + shown.length + ' 条'
      el.append(head)
      const row = document.createElement('div')
      row.className = 'main-approval-actions'
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = '事件回放'
      btn.onclick = () => {
        if (!window.EventReplay) return
        window.EventReplay.open(list, {
          title: '主会话运行回放',
          runId: lastRun,
          onEmpty: () => { this.ctx.$('main-hint').textContent = '这次运行没有可回放的事件' },
        })
      }
      row.append(btn)
      el.append(row)
      for (const e of shown) {
        const line = document.createElement('div')
        line.className = 'main-tool-body'
        line.textContent = String(e.at || '').slice(11, 19) + ' · ' + eventLine(e)
        el.append(line)
      }
      $('main-log').append(el)
    },

    renderLog(rows) {
      const $ = this.ctx.$
      const log = $('main-log')
      this._toolCards.clear()
      log.innerHTML = ''
      if (!rows || !rows.length) {
        const empty = document.createElement('div')
        empty.className = 'main-empty'
        empty.innerHTML = '<div class="empty-kicker">XINGBLOCKS · READY</div>'
          + '<div class="empty-title">说一句开始</div>'
          + '<div class="empty-sub">主会话是聊天的地方，不绑定项目。<br>它用当前画布拼装上下文：人格、常识层、索引、历史、本轮资料和输入。</div>'
          + '<div class="main-quick">' + QUICK_PROMPTS.map(([label, text]) =>
            `<button type="button" data-quick="${text.replace(/"/g, '&quot;')}">${label}</button>`).join('') + '</div>'
        log.append(empty)
        for (const b of empty.querySelectorAll('[data-quick]')) {
          b.onclick = () => {
            const input = $('main-input')
            input.value = b.dataset.quick
            this.autoGrow()
            this.updateSend()
            input.focus()
          }
        }
        this._stick = true
        this.updateScrollButton()
        return
      }
      for (const r of rows) {
        const text = (r.origin === 'wake' && String(r.text || '').includes('[WAKE] 你主动醒了'))
          ? '（这次唤醒发生在配好真模型之前，假模型把提示词复述了；内容已省略。）'
          : r.text
        this.append(r.role === 'user' ? 'user' : (r.origin === 'wake' ? 'wake' : 'assistant'), text, r.at)
      }
      this._stick = true
      this.scrollToBottom(false)
    },

    startClock() {
      this.stopClock()
      this._clock = setInterval(() => this.updateClock(), 1000)
      this.updateClock()
    },

    stopClock() {
      if (this._clock) clearInterval(this._clock)
      this._clock = null
    },

    updateClock() {
      const el = this.ctx?.$('main-clock')
      if (!el) return
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      el.innerHTML = '现在 <b>' + time + '</b>'
    },

    renderStats() {
      const $ = this.ctx.$
      const d = this.state.data || {}
      const usage = d.usage || {}
      const n = (x) => Number(x || 0).toLocaleString('zh-CN')
      const hit = usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens ?? 0
      const miss = usage.prompt_cache_miss_tokens ?? usage.cache_creation_input_tokens
        ?? Math.max(0, (usage.prompt_tokens ?? 0) - hit)
      const den = hit + miss
      const hitPct = den ? Math.round(hit / den * 100) + '%' : '—'
      const totalTokens = d.last?.tokens?.total
      const rows = [
        `历史 <b>${n(d.historyCount)}</b> 条`,
        `上下文 <b>${totalTokens != null ? n(totalTokens) + ' tok' : '—'}</b>`,
        `缓存 <b>${hitPct}</b>`,
        `上轮拼入 <b>${d.last ? n(d.last.history) + ' 条' : '—'}</b>`,
        '<span id="main-clock"></span>',
      ].filter(Boolean)
      $('main-stats').innerHTML = rows.join('<i>·</i>')
      this.updateClock()
    },

    async load(opts) {
      const keepLog = opts && opts.keepLog === true
      const $ = this.ctx.$
      $('main-hint').textContent = '读取中…'
      try {
        const d = await this.ctx.api('/api/main/state')
        this.state.data = d
        this.state.busy = !!d.busy
        this.renderStats()
        if (!keepLog) {
          this.renderLog(d.transcript || [])
          this.renderEventReplay(d.events || [])
        }
        this.renderAttachments()
        $('main-hint').textContent = d.busy ? '正在回复…' : ''
        this.updateSend()
        $('main-stop').classList.add('hidden')
      } catch (e) {
        $('main-hint').textContent = '读不到主会话：' + e.message
      }
    },

    async send() {
      const $ = this.ctx.$
      const input = $('main-input')
      const text = input.value.trim()
      const atts = this.state.attachments.slice()
      if ((!text && !atts.length) || this.state.busy) return
      if (document.querySelector('#main-log .main-empty')) $('main-log').innerHTML = ''
      input.value = ''
      this.state.attachments = []
      this.renderAttachments()
      this.autoGrow()
      this.state.busy = true
      this._stick = true
      this.updateSend()
      $('main-stop').classList.remove('hidden')
      $('main-hint').textContent = '思考中…'
      const shown = text + (atts.length ? ' ' + atts.map((a) => '[' + (a.kind === 'image' ? '图片' : '文件') + '：' + a.name + ']').join(' ') : '')
      this.append('user', shown, new Date().toISOString())
      let ai = null
      const ensureAi = () => {
        if (!ai) ai = this.append('assistant', '…', new Date().toISOString())
        return ai
      }
      this.bus.emit('main:send', { text, attachments: atts })

      const ac = new AbortController()
      this._abort = ac
      let streamed = ''
      try {
        const res = await fetch('/api/main/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: text, attachments: atts }),
          signal: ac.signal,
        })
        if (!res.ok) {
          let msg = 'HTTP ' + res.status
          try { const j = await res.json(); if (j.error) msg = j.error } catch { /* 非 JSON */ }
          throw new Error(msg)
        }
        const reader = res.body.getReader()
        const dec = new TextDecoder()
        let buf = ''
        let finalText = ''
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let i
          while ((i = buf.indexOf('\n')) >= 0) {
            const raw = buf.slice(0, i).trim()
            buf = buf.slice(i + 1)
            if (!raw) continue
            let e
            try { e = JSON.parse(raw) } catch { continue }
            if (e.t === 'chunk') {
              streamed += String(e.delta ?? '')
              ensureAi().body.textContent = streamed
              this.scroll()
              this.bus.emit('main:chunk', { delta: e.delta })
            } else if (e.t && e.t.startsWith('tool.')) {
              this.onToolEvent(e)
            } else if (e.t && e.t.startsWith('approval.')) {
              this.onApprovalEvent(e)
            } else if (e.t === 'done') {
              finalText = String(e.text ?? '')
            } else if (e.t === 'error') {
              throw new Error(e.error || '这一轮失败')
            }
          }
        }
        const box = ensureAi()
        const answerText = finalText || streamed.trim() || '（没有输出）'
        if (typeof window.mdLite === 'function') box.body.innerHTML = window.mdLite(answerText)
        else box.body.textContent = answerText
        if (box.time) {
          const at = new Date().toISOString()
          box.time.textContent = timeLabel(at)
          box.time.title = timeTitle(at)
        }
        this.bus.emit('main:done', { text: box.body.textContent })
        await this.load({ keepLog: true })
      } catch (e) {
        if (atts.length) {
          this.state.attachments = atts.concat(this.state.attachments).slice(0, 4)
          this.renderAttachments()
          this.updateSend()
        }
        const box = ensureAi()
        if (e.name === 'AbortError') {
          box.body.textContent = '（已停止）'
          $('main-hint').textContent = '已停止'
        } else {
          box.el.classList.add('err')
          box.body.textContent = '✗ ' + e.message
          this.bus.emit('main:error', { error: e.message })
        }
      } finally {
        this._abort = null
        this.state.busy = false
        $('main-stop').classList.add('hidden')
        this.updateSend()
        if ($('main-hint').textContent === '思考中…') $('main-hint').textContent = ''
      }
    },

    stopStream() {
      if (this._abort) this._abort.abort()
    },

    async clear() {
      const $ = this.ctx.$
      if (this.state.busy) return
      if (!confirm('清空主会话？只清本地的聊天记录和模型历史，不删核星记忆。')) return
      try {
        await this.ctx.api('/api/main/clear', {})
        this.state.data = null
        this.state.attachments = []
        this.renderAttachments()
        $('main-input').value = ''
        this.autoGrow()
        this.renderLog([])
        this.renderStats()
        this.updateSend()
        $('main-hint').textContent = '已清空'
        this.bus.emit('main:cleared', {})
      } catch (e) {
        $('main-hint').textContent = '清空失败：' + e.message
      }
    },
  }

  global.MainModule = MainModule
})(typeof window !== 'undefined' ? window : globalThis)