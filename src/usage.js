// usage.js — 平台级 token 用量账本
//
// 主会话和工作会话的提炼共用一个账本：按本地日期落 data/usage/YYYY-MM-DD.json。
// 这里只记账，不碰模型、不碰 UI；记不下（磁盘坏了）也不能影响一轮对话。
import fs from 'node:fs'
import path from 'node:path'

function dayOf(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function empty(kind = '') {
  return { in: 0, out: 0, calls: 0, ...(kind ? { kind } : {}) }
}

export class UsageStore {
  constructor({ root, now = () => new Date() } = {}) {
    if (!root) throw new Error('UsageStore 需要 root')
    this.dir = path.join(root, 'data', 'usage')
    this.now = now
  }

  fileFor(date) {
    return path.join(this.dir, date + '.json')
  }

  _read(date) {
    try {
      const j = JSON.parse(fs.readFileSync(this.fileFor(date), 'utf8'))
      return {
        date,
        chat: { ...empty(), ...(j.chat || {}) },
        refine: { ...empty(), ...(j.refine || {}) },
      }
    } catch {
      return { date, chat: empty(), refine: empty() }
    }
  }

  _write(row) {
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = this.fileFor(row.date) + '.' + process.pid + '.tmp'
    const out = {
      date: row.date,
      chat: { in: Number(row.chat.in) || 0, out: Number(row.chat.out) || 0, calls: Number(row.chat.calls) || 0 },
      refine: { in: Number(row.refine.in) || 0, out: Number(row.refine.out) || 0, calls: Number(row.refine.calls) || 0 },
    }
    fs.writeFileSync(tmp, JSON.stringify(out, null, 1), 'utf8')
    fs.renameSync(tmp, this.fileFor(row.date))
  }

  /** kind: chat（主会话/群聊一轮）| refine（提炼、结算、链头） */
  record(kind, usage) {
    if (!usage || typeof usage !== 'object') return null
    const inTok = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.in) || 0
    const outTok = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.out) || 0
    if (!inTok && !outTok) return null
    const date = dayOf(this.now())
    const row = this._read(date)
    const key = kind === 'refine' ? 'refine' : 'chat'
    row[key].in += inTok
    row[key].out += outTok
    row[key].calls += 1
    try { this._write(row) } catch { return null }
    return row
  }

  /** 某一天（默认今天）的分类用量。 */
  today() {
    const date = dayOf(this.now())
    const row = this._read(date)
    const sum = (a, b) => ({ in: a.in + b.in, out: a.out + b.out, calls: a.calls + b.calls })
    return {
      date,
      total: sum(row.chat, row.refine),
      chat: { ...row.chat },
      refine: { ...row.refine },
    }
  }

  /** 最近 N 天（含今天，缺的天补 0），给总览页画柱状图。 */
  history(days = 14) {
    const n = Math.max(1, Math.min(90, Number(days) || 14))
    const rows = []
    const base = this.now()
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i)
      const date = dayOf(d)
      const row = this._read(date)
      const tin = row.chat.in + row.refine.in
      const tout = row.chat.out + row.refine.out
      rows.push({
        day: date,
        total: { in: tin, out: tout },
        chat: { in: row.chat.in, out: row.chat.out },
        refine: { in: row.refine.in, out: row.refine.out },
      })
    }
    return rows
  }

  state(days = 14) {
    const today = this.today()
    return {
      today: { total: today.total, chat: today.chat, refine: today.refine },
      history: this.history(days),
      days: this.history(days).filter((r) => (r.total.in + r.total.out) > 0).length,
    }
  }
}