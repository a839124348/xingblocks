// onebot.js — OneBot 11 正向 WebSocket 客户端
//
// 只做三件事：连、收事件、发消息。
// 断线自动重连；token 走 URL 的 access_token，避免自定义 header 的兼容问题。
// 消息文本里的 [face:14] 会转成 OneBot 的 face 段。
import { toSegments } from './faces.js'

let seq = 0

export class OneBot {
  constructor({
    url = 'ws://127.0.0.1:3001',
    token = '',
    WebSocketImpl = globalThis.WebSocket,
    onEvent = () => {},
    onStatus = () => {},
    log = () => {},
    reconnect = true,
    actionTimeoutMs = 10000,
  } = {}) {
    this.url = String(url || '')
    this.token = String(token || '')
    this.WebSocketImpl = WebSocketImpl
    this.onEvent = onEvent
    this.onStatus = onStatus
    this.log = log
    this.reconnect = reconnect
    this.actionTimeoutMs = actionTimeoutMs
    this.ws = null
    this.selfId = ''
    this.stopped = false
    this.backoff = 1000
    this.pending = new Map()
    this.timer = null
  }

  _endpoint() {
    const u = new URL(this.url)
    if (this.token) u.searchParams.set('access_token', this.token)
    return u.toString()
  }

  connect() {
    if (this.ws || this.stopped) return
    if (typeof this.WebSocketImpl !== 'function') throw new Error('当前 Node 没有 WebSocket，请升级到 22+ 或注入实现')
    const ws = new this.WebSocketImpl(this._endpoint())
    this.ws = ws
    ws.onopen = () => {
      this.backoff = 1000
      this.onStatus({ state: 'connected', selfId: this.selfId })
      this.log('[qq] OneBot 已连接')
    }
    ws.onmessage = (ev) => {
      const data = ev?.data
      if (typeof data === 'string') return this._handle(data)
      if (data && typeof data.text === 'function') data.text().then((t) => this._handle(t)).catch(() => {})
    }
    ws.onclose = () => {
      this.ws = null
      this.onStatus({ state: 'closed' })
      if (!this.stopped && this.reconnect) {
        const wait = this.backoff
        this.backoff = Math.min(this.backoff * 2, 30000)
        this.onStatus({ state: 'reconnecting', inMs: wait })
        this.timer = setTimeout(() => this.connect(), wait)
        if (this.timer.unref) this.timer.unref()
      }
    }
    ws.onerror = () => {
      this.onStatus({ state: 'error' })
    }
  }

  _handle(raw) {
    let msg
    try { msg = JSON.parse(raw) } catch { return }
    if (msg.self_id) this.selfId = String(msg.self_id)
    if (msg.echo && this.pending.has(msg.echo)) {
      const { resolve, reject, timer } = this.pending.get(msg.echo)
      clearTimeout(timer)
      this.pending.delete(msg.echo)
      if (msg.status === 'failed' || (msg.retcode !== undefined && msg.retcode !== 0)) {
        reject(new Error('OneBot 动作失败：' + (msg.message || msg.wording || msg.retcode)))
      } else resolve(msg.data ?? msg)
      return
    }
    try { this.onEvent(msg) } catch (e) { this.log('[qq] 事件处理失败：' + e.message) }
  }

  sendAction(action, params = {}) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('OneBot 未连接'))
    const echo = 'e' + Date.now().toString(36) + '-' + (++seq)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo)
        reject(new Error('OneBot 动作超时：' + action))
      }, this.actionTimeoutMs)
      this.pending.set(echo, { resolve, reject, timer })
      try { this.ws.send(JSON.stringify({ action, params, echo })) }
      catch (e) { clearTimeout(timer); this.pending.delete(echo); reject(e) }
    })
  }

  sendPrivate(userId, content) {
    return this.sendAction('send_private_msg', {
      user_id: Number(userId),
      message: Array.isArray(content) ? content : toSegments(content),
    })
  }

  sendGroup(groupId, content) {
    return this.sendAction('send_group_msg', {
      group_id: Number(groupId),
      message: Array.isArray(content) ? content : toSegments(content),
    })
  }

  close() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('OneBot 已关闭')) }
    this.pending.clear()
    try { this.ws?.close() } catch { /* ignore */ }
    this.ws = null
  }
}