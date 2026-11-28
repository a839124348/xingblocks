// main/store.js — 轴程框架 · 独立数据层
//
// 主会话和画布试跑分开：
//   - history.json   模型真正看到的 messages（带拼装锚点），重启后原样喂回，缓存前缀不断
//   - transcript.jsonl  给人看的聊天记录（原话 + 回答），只追加
//
// 不存“摘要”，不改写原话。清空主会话只清这两个文件，不动核星记忆。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export class MainStore {
  constructor({ root, dirName = 'main' } = {}) {
    if (!root) throw new Error('MainStore 需要 root')
    this.dir = path.join(root, 'data', dirName)
    this.historyFile = path.join(this.dir, 'history.json')
    this.transcriptFile = path.join(this.dir, 'transcript.jsonl')
  }

  _ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true })
  }

  history() {
    try {
      const j = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'))
      return Array.isArray(j?.history) ? j.history : []
    } catch {
      return []
    }
  }

  saveHistory(history) {
    this._ensureDir()
    const tmp = this.historyFile + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      history: Array.isArray(history) ? history : [],
    }, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, this.historyFile)
  }

  /** 给人看的聊天记录；默认取最近 limit 条。 */
  transcript(limit = 100) {
    try {
      const lines = fs.readFileSync(this.transcriptFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
      const rows = []
      for (const line of lines) {
        try {
          const row = JSON.parse(line)
          if (row && (row.role === 'user' || row.role === 'assistant') && typeof row.text === 'string') {
            rows.push(row)
          }
        } catch { /* 坏行跳过，不让一行脏数据拖垮整段 */ }
      }
      const n = Number(limit)
      return n > 0 ? rows.slice(-n) : rows
    } catch {
      return []
    }
  }

  append(entries) {
    const rows = (Array.isArray(entries) ? entries : [entries]).filter(Boolean).map((r) => ({
      id: r.id || ('m-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')),
      at: r.at || new Date().toISOString(),
      role: r.role,
      text: String(r.text ?? ''),
      ...(r.origin ? { origin: r.origin } : {}),
      ...(r.usage ? { usage: r.usage } : {}),
    }))
    if (!rows.length) return []
    this._ensureDir()
    const body = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
    fs.appendFileSync(this.transcriptFile, body, 'utf8')
    return rows
  }

  /** 按 id 取回轮次，保持输入顺序；提炼队列只存 id，不存消息副本。 */
  byIds(ids) {
    const want = Array.isArray(ids) ? ids.map(String) : []
    if (!want.length) return []
    const map = new Map()
    for (const row of this.transcript(0)) map.set(row.id, row)
    return want.map((id) => map.get(id)).filter(Boolean)
  }

  clear() {
    this._ensureDir()
    this.saveHistory([])
    fs.writeFileSync(this.transcriptFile, '', 'utf8')
  }
}