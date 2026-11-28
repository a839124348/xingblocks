// qq/official.js — QQ 官方机器人 transport（API v2）
//
// 只做最小闭环：AppID/AppSecret → access_token → WebSocket gateway → 收 @/私聊 → 被动回复。
// 不做主动消息、不拉历史、不发本地图片。群消息本来就是 @ 机器人才会推过来。
const API_BASE = 'https://api.sgroup.qq.com'
const SANDBOX_BASE = 'https://sandbox.api.sgroup.qq.com'
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const WS_URL = 'wss://api.sgroup.qq.com/websocket'
const INTENT_GROUP_AND_C2C = 1 << 25

function stripMentions(text) {
  return String(text || '')
    .replace(/<@!?[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

function segmentsText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const seg of content) {
    if (!seg || typeof seg !== 'object') continue
    if (seg.type === 'text') out.push(String(seg.data?.text || ''))
    else if (seg.type === 'image') out.push('[图片]')
  }
  return out.join('')
}

export class OfficialTransport {
  constructor({
    appId,
    clientSecret,
    ownerId = '',
    groups = [],
    sandbox = false,
    apiBase = '',
    tokenUrl = '',
    wsUrl = '',
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    log = () => {},
  } = {}) {
    this.appId = String(appId || '')
    this.clientSecret = String(clientSecret || '')
    this.ownerId = String(ownerId || '')
    this.groups = Array.isArray(groups) ? groups.map(String) : []
    this.apiBase = String(apiBase || (sandbox ? SANDBOX_BASE : API_BASE)).replace(/\/$/, '')
    this.tokenUrl = String(tokenUrl || TOKEN_URL)
    this.wsUrl = String(wsUrl || (sandbox ? 'wss://sandbox.api.sgroup.qq.com/websocket' : WS_URL))
    this.fetch = fetchImpl
    this.WebSocketImpl = WebSocketImpl
    this.log = log
    this.onEvent = null
    this.selfId = ''
    this.token = ''
    this.expiresAt = 0
    this.ws = null
    this.seq = null
    this.sessionId = ''
    this.heartbeat = null
    this.reconnectTimer = null
    this.attempt = 0
    this.closed = false
    this._msgSeq = 0
  }

  get connected() {
    return !!this.selfId && !!this.ws && this.ws.readyState === 1
  }

  async _accessToken(force = false) {
    if (!force && this.token && Date.now() < this.expiresAt - 30_000) return this.token
    const r = await this.fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok || !j.access_token) {
      throw new Error('官方 access_token 失败：' + (j.message || j.error || ('HTTP ' + r.status)))
    }
    this.token = String(j.access_token)
    const ttl = Number(j.expires_in) || 7200
    this.expiresAt = Date.now() + ttl * 1000
    return this.token
  }

  async _gateway() {
    const token = await this._accessToken()
    try {
      const r = await this.fetch(this.apiBase + '/gateway', {
        headers: { Authorization: 'QQBot ' + token },
      })
      const j = await r.json().catch(() => ({}))
      if (r.ok && j.url) return String(j.url)
    } catch { /* 拿不到 gateway 就用默认地址 */ }
    return this.wsUrl
  }

  async connect() {
    this.closed = false
    if (!this.appId || !this.clientSecret) throw new Error('官方 transport 缺 appId / clientSecret')
    if (typeof this.WebSocketImpl !== 'function') throw new Error('当前 Node 没有 WebSocket（需要 Node 22+）')
    const url = await this._gateway()
    const ws = new this.WebSocketImpl(url)
    this.ws = ws
    ws.onopen = () => { this.attempt = 0 }
    ws.onmessage = (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      this._onGateway(msg).catch((e) => this.log('[official] 处理失败：' + e.message))
    }
    ws.onerror = (e) => this.log('[official] WebSocket 错误：' + (e?.message || 'socket error'))
    ws.onclose = () => {
      this._stopHeartbeat()
      this.selfId = ''
      if (!this.closed) this._scheduleReconnect()
    }
  }

  _scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(5, this.attempt++))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect().catch((e) => this.log('[official] 重连失败：' + e.message))
    }, wait)
    this.reconnectTimer.unref?.()
  }

  async _onGateway(msg) {
    const op = Number(msg?.op)
    if (op === 10) {
      const interval = Number(msg?.d?.heartbeat_interval) || 30_000
      this._startHeartbeat(interval)
      const token = await this._accessToken()
      this._send({
        op: 2,
        d: {
          token: 'QQBot ' + token,
          intents: INTENT_GROUP_AND_C2C,
          properties: { $os: 'linux', $browser: 'xingblocks', $device: 'xingblocks' },
        },
      })
      return
    }
    if (op === 11) return
    if (op === 0) {
      this.seq = msg.s ?? this.seq
      const t = String(msg.t || '')
      if (t === 'READY') {
        this.sessionId = String(msg.d?.session_id || '')
        this.selfId = String(msg.d?.user?.id || '')
        this.log('[official] READY ' + (msg.d?.user?.username || this.selfId))
        return
      }
      if (t === 'RESUMED') {
        this.log('[official] RESUMED')
        return
      }
      if (t === 'GROUP_AT_MESSAGE_CREATE' || t === 'C2C_MESSAGE_CREATE') {
        const channel = this._channel(t, msg.d)
        if (channel && typeof this.onEvent === 'function') this.onEvent(channel)
      }
    }
  }

  _channel(type, d) {
    if (!d || !d.id) return null
    const group = type === 'GROUP_AT_MESSAGE_CREATE'
    const author = d.author || {}
    const userId = String(group ? (author.member_openid || '') : (author.user_openid || ''))
    const groupId = group ? String(d.group_openid || '') : ''
    if (!userId || (group && !groupId)) return null
    if (!group && this.ownerId && userId !== this.ownerId) return null
    if (group && this.groups.length && !this.groups.includes(groupId)) return null
    const text = stripMentions(d.content)
    if (!text) return null
    const senderName = String(author.username || author.nickname || '').trim()
    return {
      channelType: group ? 'group' : 'private',
      channelKey: (group ? 'group:' : 'private:') + (group ? groupId : userId),
      userId,
      senderName,
      groupId,
      messageId: String(d.id),
      text,
    }
  }

  _send(obj) {
    try { this.ws?.send(JSON.stringify(obj)) } catch { /* 断线由 onclose 重连 */ }
  }

  _startHeartbeat(interval) {
    this._stopHeartbeat()
    this.heartbeat = setInterval(() => this._send({ op: 1, d: this.seq }), interval)
    this.heartbeat.unref?.()
  }

  _stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
  }

  async _api(method, path, body) {
    const token = await this._accessToken()
    const r = await this.fetch(this.apiBase + path, {
      method,
      headers: {
        Authorization: 'QQBot ' + token,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error('官方 API ' + r.status + '：' + (j.message || j.error || path))
    return j
  }

  async _reply(channel, content, { mentionSender = false } = {}) {
    const msgId = String(channel?.messageId || '')
    if (!msgId) throw new Error('官方被动回复缺少 msg_id')
    const text = segmentsText(content).trim()
    if (!text) throw new Error('官方回复内容为空')
    const group = channel.channelType === 'group'
    const path = group
      ? `/v2/groups/${encodeURIComponent(channel.groupId)}/messages`
      : `/v2/users/${encodeURIComponent(channel.userId)}/messages`
    this._msgSeq = (this._msgSeq % 4) + 1
    const body = { content: text.slice(0, 2000), msg_type: 0, msg_id: msgId, msg_seq: this._msgSeq }
    if (mentionSender && group && channel.userId) {
      try {
        return await this._api('POST', path, {
          msg_type: 2,
          markdown: { content: `<qqbot-at-user id="${channel.userId}" /> ${text}`.slice(0, 2000) },
          msg_id: msgId,
          msg_seq: this._msgSeq,
        })
      } catch (e) {
        this.log('[official] Markdown @ 失败，降级纯文本：' + e.message)
        const fallbackSeq = (this._msgSeq % 4) + 1
        this._msgSeq = fallbackSeq
        return this._api('POST', path, { ...body, msg_seq: fallbackSeq })
      }
    }
    return this._api('POST', path, body)
  }

  async sendGroup(groupId, content, { channel } = {}) {
    return this._reply(channel || { channelType: 'group', groupId }, content, { mentionSender: true })
  }

  async sendPrivate(userId, content, { channel } = {}) {
    return this._reply(channel || { channelType: 'private', userId }, content)
  }

  async close() {
    this.closed = true
    this._stopHeartbeat()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    try { this.ws?.close() } catch { /* ignore */ }
    this.ws = null
    this.selfId = ''
  }
}

export { INTENT_GROUP_AND_C2C }