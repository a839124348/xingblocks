// refine/store.js — 通用提炼 LLM 的候选收件箱（独立数据层）
//
// 只存候选和状态，不直接写链网/规则卡/档案。
// pending → accepted / rejected，由人/图书管理员决定。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const STATUS = new Set(['pending', 'accepted', 'rejected', 'written'])

export class RefineStore {
  constructor({ root, dirName = 'refine' } = {}) {
    if (!root) throw new Error('RefineStore 需要 root')
    this.dir = path.join(root, 'data', dirName)
    this.inboxFile = path.join(this.dir, 'inbox.json')
  }

  _read() {
    try {
      const j = JSON.parse(fs.readFileSync(this.inboxFile, 'utf8'))
      return Array.isArray(j?.items) ? j.items : []
    } catch {
      return []
    }
  }

  _write(items) {
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = this.inboxFile + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      items,
    }, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, this.inboxFile)
  }

  list({ status = '', limit = 50 } = {}) {
    let items = this._read()
    const s = String(status || '').trim()
    if (s) items = items.filter((x) => x.status === s)
    const n = Number(limit)
    return (n > 0 ? items.slice(-n) : items).reverse()
  }

  append({ mode, source = '', payload, meta = {} } = {}) {
    if (!mode) throw new Error('候选缺 mode')
    const item = {
      id: 'r-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
      at: new Date().toISOString(),
      mode: String(mode),
      source: String(source || ''),
      status: 'pending',
      payload,
      meta,
    }
    const items = this._read()
    items.push(item)
    this._write(items)
    return item
  }

  get(id) {
    return this._read().find((x) => x.id === id) || null
  }

  updateStatus(id, status) {
    const next = String(status || '').trim()
    if (!STATUS.has(next)) throw new Error('状态只能是 pending / accepted / rejected / written')
    const items = this._read()
    const item = items.find((x) => x.id === id)
    if (!item) throw new Error('没有这个候选：' + id)
    item.status = next
    item.updatedAt = new Date().toISOString()
    this._write(items)
    return item
  }

  markApplied(id, result = {}) {
    const items = this._read()
    const item = items.find((x) => x.id === id)
    if (!item) throw new Error('没有这个候选：' + id)
    item.status = 'written'
    item.appliedAt = new Date().toISOString()
    item.writeResult = result
    this._write(items)
    return item
  }

  counts() {
    const out = { pending: 0, accepted: 0, rejected: 0, written: 0, total: 0 }
    for (const x of this._read()) {
      out.total += 1
      if (out[x.status] != null) out[x.status] += 1
    }
    return out
  }
}