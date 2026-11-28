// refine/queue.js — 通用提炼的待处理队列（独立数据层）
//
// 主会话只存轮次 id，不存消息副本；到真正提炼时再从 MainStore 按 id 取。
// 工作会话存结算包（已经是结构化数据），结算后自动入队。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

function today() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export class RefineQueue {
  constructor({ root, dirName = 'refine' } = {}) {
    if (!root) throw new Error('RefineQueue 需要 root')
    this.dir = path.join(root, 'data', dirName)
    this.file = path.join(this.dir, 'queue.json')
  }

  _read() {
    let j
    try { j = JSON.parse(fs.readFileSync(this.file, 'utf8')) } catch { j = null }
    const data = {
      version: 1,
      day: String(j?.day || ''),
      callsToday: Number(j?.callsToday) || 0,
      turns: Array.isArray(j?.turns) ? j.turns : [],
      settlements: Array.isArray(j?.settlements) ? j.settlements : [],
    }
    if (data.day !== today()) {
      data.day = today()
      data.callsToday = 0
    }
    return data
  }

  _write(data) {
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = this.file + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      day: data.day,
      callsToday: data.callsToday,
      turns: data.turns,
      settlements: data.settlements,
    }, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, this.file)
  }

  enqueueTurns(ids, at = new Date().toISOString()) {
    const data = this._read()
    const have = new Set(data.turns.map((x) => x.id))
    let added = 0
    for (const id of Array.isArray(ids) ? ids : []) {
      const s = String(id || '').trim()
      if (!s || have.has(s)) continue
      have.add(s)
      data.turns.push({ id: s, at })
      added += 1
    }
    this._write(data)
    return added
  }

  enqueueSettlement({ package: pkg, projectDir = '', checkpointId = '' } = {}) {
    if (!pkg || typeof pkg !== 'object') throw new Error('结算队列需要 package')
    const data = this._read()
    const id = 's-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
    const item = {
      id,
      at: new Date().toISOString(),
      projectDir: String(projectDir || ''),
      checkpointId: String(checkpointId || pkg.checkpointId || ''),
      attempts: 0,
      package: pkg,
    }
    data.settlements.push(item)
    this._write(data)
    return item
  }

  peekTurns(limit = 20) {
    return this._read().turns.slice(0, Math.max(1, Number(limit) || 20))
  }

  peekSettlements(limit = 1) {
    return this._read().settlements.slice(0, Math.max(1, Number(limit) || 1))
  }

  removeTurns(ids) {
    const drop = new Set((Array.isArray(ids) ? ids : []).map(String))
    const data = this._read()
    data.turns = data.turns.filter((x) => !drop.has(String(x.id)))
    this._write(data)
  }

  bumpTurnAttempts(ids) {
    const want = new Set((Array.isArray(ids) ? ids : []).map(String))
    const data = this._read()
    let max = 0
    for (const item of data.turns) {
      if (!want.has(String(item.id))) continue
      item.attempts = (Number(item.attempts) || 0) + 1
      max = Math.max(max, item.attempts)
    }
    this._write(data)
    return max
  }

  removeSettlement(id) {
    const data = this._read()
    data.settlements = data.settlements.filter((x) => x.id !== id)
    this._write(data)
  }

  removeSettlementsByCheckpoint(checkpointId) {
    const cid = String(checkpointId || '')
    if (!cid) return
    const data = this._read()
    data.settlements = data.settlements.filter((x) => String(x.checkpointId || '') !== cid)
    this._write(data)
  }

  bumpSettlementAttempt(id) {
    const data = this._read()
    const item = data.settlements.find((x) => x.id === id)
    if (!item) return 0
    item.attempts = (Number(item.attempts) || 0) + 1
    this._write(data)
    return item.attempts
  }

  /** 每天最多调用几次；跨天自动清零。 */
  canCall(dailyCap = 30) {
    const data = this._read()
    return data.callsToday < Math.max(1, Number(dailyCap) || 30)
  }

  bumpCall() {
    const data = this._read()
    data.callsToday += 1
    this._write(data)
    return data.callsToday
  }

  counts() {
    const data = this._read()
    return {
      turns: data.turns.length,
      settlements: data.settlements.length,
      callsToday: data.callsToday,
      day: data.day,
    }
  }
}