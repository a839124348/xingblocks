// main/events.js — 主会话运行事件（给页面回放用）
//
// 只记工具/审批/子代理/检查点；逐字 text.delta 不落盘。
import fs from 'node:fs'
import path from 'node:path'

const KEEP_TYPES = new Set([
  'run.start', 'run.done', 'run.error',
  'text.chunk',
  'reasoning.chunk',
  'tool.start', 'tool.progress', 'tool.result', 'tool.error', 'tool.denied',
  'approval.required', 'approval.expired', 'approval.resolved',
  'preflight', 'preflight.review',
  'subagent.start', 'subagent.progress', 'subagent.end',
  'checkpoint', 'checkpoint.error',
])
const MAX_BYTES = 1024 * 1024

export class MainEvents {
  constructor({ dir } = {}) {
    this.file = dir ? path.join(dir, 'agent-events.jsonl') : ''
  }

  _rotate() {
    if (!this.file) return
    try {
      if (!fs.existsSync(this.file) || fs.statSync(this.file).size < MAX_BYTES) return
      const old = this.file + '.1'
      if (fs.existsSync(old)) fs.unlinkSync(old)
      fs.renameSync(this.file, old)
    } catch { /* 轮转失败不阻塞 */ }
  }

  append(event = {}) {
    if (!this.file) return false
    const type = String(event.type || event.t || '')
    if (!KEEP_TYPES.has(type)) return false
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    this._rotate()
    const rec = {
      at: new Date().toISOString(),
      runId: String(event.runId || ''),
      type,
      ...event,
    }
    delete rec.t
    for (const [k, n] of [['preview', 1000], ['error', 1000], ['summary', 1000], ['task', 500], ['answer', 2000]]) {
      if (typeof rec[k] === 'string' && rec[k].length > n) rec[k] = rec[k].slice(0, n) + '…'
    }
    fs.appendFileSync(this.file, JSON.stringify(rec) + '\n', 'utf8')
    return true
  }

  read({ tail = 80 } = {}) {
    if (!this.file) return []
    try {
      const rows = fs.readFileSync(this.file, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => { try { return JSON.parse(line) } catch { return null } })
        .filter(Boolean)
      const n = Number(tail)
      return n > 0 ? rows.slice(-n) : rows
    } catch {
      return []
    }
  }

  clear() {
    if (!this.file) return
    try { fs.unlinkSync(this.file) } catch { /* 没文件也算清空 */ }
    try { fs.unlinkSync(this.file + '.1') } catch { /* ignore */ }
  }
}