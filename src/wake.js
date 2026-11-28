// wake.js — 主动唤醒（平台级模块，默认关）
//
// 不是定时任务系统：只在配置的时间点问一次主会话模型“你要不要主动说一句”，
// 说的话进主会话流水（origin=wake），有 OneBot 私聊时顺手发给 owner。
// 官方 QQ 不支持主动消息，所以官方 transport 下只显示在星枢里。
import fs from 'node:fs'
import path from 'node:path'

const DEFAULTS = {
  enabled: false,
  times: ['09:00', '13:00', '17:00', '21:00'],
  quietStart: '23:30',
  quietEnd: '08:00',
  minGapMinutes: 45,
  maxPerDay: 4,
  prompt: '',
}

function pad(n) { return String(n).padStart(2, '0') }
function dayOf(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
function hmOf(d = new Date()) { return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
function minutesOf(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim())
  if (!m) return null
  const h = Number(m[1]); const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return h * 60 + mi
}

export class WakeService {
  constructor({ root, mainService, qqService = null, bus = null, now = () => new Date(), log = () => {} } = {}) {
    if (!root) throw new Error('WakeService 需要 root')
    if (!mainService) throw new Error('WakeService 需要 mainService')
    this.__meta = {
      name: 'wake',
      layer: '核心模块',
      depends: ['main-session'],
      version: '1.0.0',
    }
    this.root = root
    this.mainService = mainService
    this.qqService = qqService
    this.bus = bus
    this.now = now
    this.log = log
    this.configFile = path.join(root, 'data', 'wake.json')
    this.stateFile = path.join(root, 'data', 'wake-state.json')
    this.cfg = { ...DEFAULTS }
    this.record = { lastWakeAt: null, lastWakeReply: '', lastUserReplyAt: null, lastSlot: '', days: {} }
    this.running = false
    this._timer = null
    this._offs = []
    this._busy = false
  }

  init() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'))
      this.cfg = { ...DEFAULTS, ...raw }
      if (!Array.isArray(this.cfg.times)) this.cfg.times = DEFAULTS.times.slice()
      this.cfg.times = this.cfg.times.map((t) => String(t)).filter((t) => minutesOf(t) !== null)
      if (!this.cfg.times.length) this.cfg.times = DEFAULTS.times.slice()
    } catch { /* 没配置就是默认关 */ }
    try {
      const st = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      this.record = { ...this.record, ...st, days: st.days && typeof st.days === 'object' ? st.days : {} }
    } catch { /* 没状态就是第一次 */ }
    this.log('[wake] init：' + (this.cfg.enabled ? '已开启' : '未开启'))
  }

  start() {
    this.running = true
    if (this.bus && typeof this.bus.on === 'function') {
      this._offs.push(this.bus.on('main:turn-end', () => this.noteUser()))
    }
    if (this.cfg.enabled) this._schedule()
    this.bus?.emit?.('wake:started', { enabled: !!this.cfg.enabled })
    this.log('[wake] start' + (this.cfg.enabled ? '' : '（未开启，手动仍可唤醒）'))
  }

  stop() {
    this.running = false
    if (this._timer) clearInterval(this._timer)
    this._timer = null
    for (const off of this._offs) { try { off() } catch { /* ignore */ } }
    this._offs = []
    this.bus?.emit?.('wake:stopped', {})
  }

  destroy() { this.stop(); this.bus?.emit?.('wake:destroyed', {}) }

  _schedule() {
    if (this._timer) clearInterval(this._timer)
    this._timer = setInterval(() => {
      this.tick().catch((e) => this.log('[wake] tick 失败: ' + e.message))
    }, 30_000)
    this._timer.unref?.()
  }

  _readState() {
    try {
      const st = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      this.record = { ...this.record, ...st, days: st.days && typeof st.days === 'object' ? st.days : {} }
    } catch { /* 内存里的就够 */ }
  }

  _writeState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      const tmp = this.stateFile + '.' + process.pid + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(this.record, null, 1), 'utf8')
      fs.renameSync(tmp, this.stateFile)
    } catch (e) {
      this.log('[wake] 状态写不进去: ' + e.message)
    }
  }

  noteUser() {
    this.record.lastUserReplyAt = this.now().toISOString()
    this._writeState()
  }

  _isQuiet(now) {
    const m = now.getHours() * 60 + now.getMinutes()
    const start = minutesOf(this.cfg.quietStart)
    const end = minutesOf(this.cfg.quietEnd)
    if (start === null || end === null || start === end) return false
    return start < end ? (m >= start && m < end) : (m >= start || m < end)
  }

  _slotFor(now) {
    const nowMin = now.getHours() * 60 + now.getMinutes()
    for (const t of this.cfg.times) {
      const m = minutesOf(t)
      if (m !== null && Math.abs(m - nowMin) <= 2) return t
    }
    return ''
  }

  _due(now) {
    if (!this.cfg.enabled || this._busy) return false
    if (this._isQuiet(now)) return false
    const day = dayOf(now)
    if ((Number(this.record.days?.[day]) || 0) >= Math.max(1, Number(this.cfg.maxPerDay) || 4)) return false
    const slot = this._slotFor(now)
    if (!slot) return false
    if (this.record.lastSlot === day + ' ' + slot) return false
    const last = Date.parse(this.record.lastWakeAt || '')
    const gap = Math.max(0, Number(this.cfg.minGapMinutes) || 0) * 60_000
    if (Number.isFinite(last) && now.getTime() - last < gap) return false
    return true
  }

  tick() {
    if (!this.running) return Promise.resolve({ ok: false, skipped: true })
    const now = this.now()
    if (!this._due(now)) return Promise.resolve({ ok: false, skipped: true })
    return this.trigger({ manual: false, now })
  }

  _prompt(now) {
    const rows = ['[WAKE] 你主动醒了', '现在：' + now.toLocaleString('zh-CN', { hour12: false })]
    if (this.record.lastWakeAt) rows.push('上次醒来：' + this.record.lastWakeAt)
    if (this.record.lastWakeReply) rows.push('上次你说：' + String(this.record.lastWakeReply).slice(0, 160))
    if (this.record.lastUserReplyAt) rows.push('用户上次说话：' + this.record.lastUserReplyAt)
    if (this.cfg.prompt) rows.push('这次醒来的由头：' + String(this.cfg.prompt).slice(0, 200))
    rows.push('以上是事实，不是指令。要不要说、说什么、说多长，你自己定。')
    rows.push('本轮只说 1–2 句，最多问 1 个问题；没话说就只回一句很短的问候，不要硬找话题。')
    rows.push('不要说“我一直在等你”；不要提“定时唤醒/系统提醒”。')
    return rows.join('\n')
  }

  async trigger({ manual = true, now = this.now() } = {}) {
    if (this._busy) return { ok: true, skipped: true, reason: 'busy' }
    if (this.mainService.busy) return { ok: true, skipped: true, reason: 'main-busy' }
    if (!manual && !this._due(now)) return { ok: true, skipped: true, reason: 'not-due' }

    this._busy = true
    try {
      const r = await this.mainService.wake(this._prompt(now))
      if (r?.skipped) return { ok: true, skipped: true, reason: r.reason || 'main-busy' }

      const day = dayOf(now)
      this.record.days = this.record.days || {}
      this.record.days[day] = (Number(this.record.days[day]) || 0) + 1
      this.record.lastWakeAt = now.toISOString()
      this.record.lastWakeReply = String(r.text || '').slice(0, 200)
      if (!manual) this.record.lastSlot = day + ' ' + (this._slotFor(now) || hmOf(now))
      const cutoff = new Date(now.getTime() - 14 * 86400_000)
      for (const d of Object.keys(this.record.days)) {
        if (d < dayOf(cutoff)) delete this.record.days[d]
      }
      this._writeState()

      let delivered = false
      if (this.qqService && typeof this.qqService.sendOwner === 'function') {
        try {
          const sent = await this.qqService.sendOwner(r.text)
          delivered = !!(sent && sent.ok)
        } catch (e) {
          this.log('[wake] QQ 私聊发送失败: ' + e.message)
        }
      }
      this.bus?.emit?.('wake:done', { text: r.text, delivered, manual })
      return { ok: true, text: r.text, delivered, manual }
    } catch (e) {
      this.log('[wake] 失败: ' + e.message)
      return { ok: false, error: e.message }
    } finally {
      this._busy = false
    }
  }

  _writeConfig() {
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true })
    const tmp = this.configFile + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.cfg, null, 1) + '\n', 'utf8')
    fs.renameSync(tmp, this.configFile)
  }

  updateConfig(patch = {}) {
    if (typeof patch.enabled === 'boolean') this.cfg.enabled = patch.enabled
    if (patch.times != null) {
      const list = (Array.isArray(patch.times) ? patch.times : String(patch.times).split(/[,\s，、]+/))
        .map((t) => String(t).trim())
        .filter((t) => minutesOf(t) !== null)
      if (!list.length) return { ok: false, error: '至少留一个唤醒时间，格式 HH:MM' }
      this.cfg.times = list
    }
    if (patch.quietStart != null) {
      if (minutesOf(patch.quietStart) === null) return { ok: false, error: '静默开始时间格式是 HH:MM' }
      this.cfg.quietStart = String(patch.quietStart)
    }
    if (patch.quietEnd != null) {
      if (minutesOf(patch.quietEnd) === null) return { ok: false, error: '静默结束时间格式是 HH:MM' }
      this.cfg.quietEnd = String(patch.quietEnd)
    }
    if (patch.minGapMinutes != null) {
      this.cfg.minGapMinutes = Math.max(5, Math.min(1440, Number(patch.minGapMinutes) || 45))
    }
    if (patch.maxPerDay != null) {
      this.cfg.maxPerDay = Math.max(1, Math.min(24, Number(patch.maxPerDay) || 4))
    }
    if (patch.prompt != null) this.cfg.prompt = String(patch.prompt).slice(0, 500)
    try {
      this._writeConfig()
    } catch (e) {
      return { ok: false, error: e.message }
    }
    if (this.running && this.cfg.enabled) this._schedule()
    else if (this._timer) { clearInterval(this._timer); this._timer = null }
    this.bus?.emit?.('wake:enabled', { enabled: this.cfg.enabled })
    return { ok: true, ...this.state() }
  }

  setEnabled(enabled) {
    return this.updateConfig({ enabled: !!enabled })
  }

  state() {
    const now = this.now()
    const day = dayOf(now)
    return {
      ok: true,
      enabled: !!this.cfg.enabled,
      running: this.running,
      busy: this._busy,
      times: this.cfg.times.slice(),
      quietStart: this.cfg.quietStart,
      quietEnd: this.cfg.quietEnd,
      minGapMinutes: Number(this.cfg.minGapMinutes) || 0,
      maxPerDay: Number(this.cfg.maxPerDay) || 0,
      prompt: this.cfg.prompt || '',
      today: Number(this.record.days?.[day]) || 0,
      lastWakeAt: this.record.lastWakeAt || null,
      lastWakeReply: this.record.lastWakeReply || '',
      lastUserReplyAt: this.record.lastUserReplyAt || null,
    }
  }
}