// work/events.js — 工作会话运行事件（给页面回放用）
//
// 只记 UI 需要的事件：工具、审批、子代理、检查点、运行开始/结束。
// 不记 text.delta，避免每个字一行。
import fs from 'node:fs'
import path from 'node:path'

const KEEP_TYPES = new Set([
  'run.start', 'run.done', 'run.error',
  'tool.start', 'tool.progress', 'tool.result', 'tool.error', 'tool.denied',
  'text.chunk',
  'reasoning.chunk',
  'approval.required', 'approval.expired', 'approval.resolved',
  'preflight', 'preflight.review',
  'subagent.start', 'subagent.progress', 'subagent.end',
  'checkpoint', 'checkpoint.error',
])

const MAX_BYTES = 2 * 1024 * 1024

function fileOf(projectDir) {
  return path.join(projectDir, '.session', 'agent-events.jsonl')
}

function rotateIfNeeded(file) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < MAX_BYTES) return
    const old = file + '.1'
    if (fs.existsSync(old)) fs.unlinkSync(old)
    fs.renameSync(file, old)
  } catch { /* 轮转失败不阻塞写事件 */ }
}

export function appendWorkEvent(projectDir, event = {}) {
  if (!KEEP_TYPES.has(String(event.type || ''))) return false
  const file = fileOf(projectDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  rotateIfNeeded(file)
  const rec = {
    at: new Date().toISOString(),
    runId: String(event.runId || ''),
    type: String(event.type),
    ...event,
  }
  delete rec.t
  for (const [k, n] of [['answer', 2000], ['error', 1000], ['preview', 1000], ['summary', 1000], ['task', 500]]) {
    if (typeof rec[k] === 'string' && rec[k].length > n) rec[k] = rec[k].slice(0, n) + '…'
  }
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8')
  return true
}

export function readWorkEvents(projectDir, { tail = 200 } = {}) {
  try {
    const rows = fs.readFileSync(fileOf(projectDir), 'utf8')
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