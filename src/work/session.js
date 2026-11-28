// session.js — 会话流水与检查点
//
// transcript.jsonl 只追加；剪枝用墓碑，不删行。
// checkpoints/ 存每次结算包和报告。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const ROLES = ['user', 'assistant', 'tool', 'system']

function nowIso() {
  return new Date().toISOString()
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

export function turnId() {
  return 't-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
}

export function appendTurn(file, turn = {}) {
  const role = String(turn.role || '')
  if (!ROLES.includes(role)) throw new Error('turn.role 不合法：' + role)
  const content = String(turn.content ?? '')
  if (!content.trim()) throw new Error('turn.content 为空')
  const rec = {
    id: String(turn.id || turnId()),
    at: String(turn.at || nowIso()),
    role,
    content,
    scope: String(turn.scope || 'project'),
    kind: String(turn.kind || 'turn'),
    ...(turn.modelContent ? { modelContent: String(turn.modelContent) } : {}),
    ...(turn.goalId ? { goalId: String(turn.goalId) } : {}),
    ...(turn.source ? { source: String(turn.source) } : {}),
    ...(turn.meta && typeof turn.meta === 'object' ? { meta: turn.meta } : {}),
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8')
  return rec
}

/** 读流水；坏行跳过并计数，不因一行坏掉整段。 */
export function readTurns(file, { tail = 0 } = {}) {
  if (!fs.existsSync(file)) return { turns: [], bad: 0 }
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim())
  let bad = 0
  const turns = []
  for (const line of lines) {
    try { turns.push(JSON.parse(line)) } catch { bad++ }
  }
  return { turns: tail > 0 ? turns.slice(-tail) : turns, bad }
}

/** 按 turn id 精确取原文；链节点的 refs 就是这些 id。 */
export function readTurnsByIds(file, ids = []) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))
  const { turns } = readTurns(file)
  const hits = turns.filter((t) => wanted.has(String(t.id)))
  return {
    turns: hits,
    missing: [...wanted].filter((id) => !hits.some((t) => String(t.id) === id)),
  }
}

export function writeCheckpoint(dir, checkpoint = {}) {
  const id = String(checkpoint.checkpointId || '').trim()
  if (!/^C-[A-Za-z0-9._-]{1,40}$/.test(id)) throw new Error('checkpointId 不合法：' + id)
  const rec = {
    checkpointId: id,
    at: String(checkpoint.at || nowIso()),
    projectId: String(checkpoint.projectId || ''),
    sessionId: String(checkpoint.sessionId || ''),
    completedGoals: Array.isArray(checkpoint.completedGoals) ? checkpoint.completedGoals : [],
    chainNodes: Array.isArray(checkpoint.chainNodes) ? checkpoint.chainNodes : [],
    rulesDelta: checkpoint.rulesDelta || { add: [], replace: [], retire: [] },
    archivePatch: String(checkpoint.archivePatch || ''),
    evidence: Array.isArray(checkpoint.evidence) ? checkpoint.evidence : [],
    summary: String(checkpoint.summary || ''),
    cost: checkpoint.cost && typeof checkpoint.cost === 'object' ? checkpoint.cost : {},
    // 段压缩：未完成目标的中途压缩，不是完结节点。
    ...(checkpoint.kind ? { kind: String(checkpoint.kind) } : {}),
    ...(checkpoint.goalId ? { goalId: String(checkpoint.goalId) } : {}),
    ...(checkpoint.goal ? { goal: String(checkpoint.goal) } : {}),
    ...(checkpoint.outcome ? { outcome: String(checkpoint.outcome) } : {}),
    ...(Array.isArray(checkpoint.done) ? { done: checkpoint.done } : {}),
    ...(Array.isArray(checkpoint.why) ? { why: checkpoint.why } : {}),
    ...(Array.isArray(checkpoint.rejected) ? { rejected: checkpoint.rejected } : {}),
    ...(Array.isArray(checkpoint.open) ? { open: checkpoint.open } : {}),
    ...(Array.isArray(checkpoint.next) ? { next: checkpoint.next } : {}),
    ...(Array.isArray(checkpoint.decisions) ? { decisions: checkpoint.decisions } : {}),
    ...(Array.isArray(checkpoint.tasks) ? { tasks: checkpoint.tasks } : {}),
    ...(Array.isArray(checkpoint.rawIds) ? { rawIds: checkpoint.rawIds } : {}),
    ...(Array.isArray(checkpoint.recent) ? { recent: checkpoint.recent } : {}),
  }
  const file = path.join(dir, id + '.json')
  atomicWrite(file, JSON.stringify(rec, null, 2) + '\n')
  return { ok: true, file, checkpoint: rec }
}

export function listCheckpoints(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
      out.push({
        checkpointId: j.checkpointId || f.replace(/\.json$/, ''),
        at: j.at || '',
        completedGoals: Array.isArray(j.completedGoals) ? j.completedGoals : [],
        rulesChanges: [
          ...(j.rulesDelta?.add || []).length ? ['+' + j.rulesDelta.add.length] : [],
          ...(j.rulesDelta?.replace || []).length ? ['~' + j.rulesDelta.replace.length] : [],
          ...(j.rulesDelta?.retire || []).length ? ['-' + j.rulesDelta.retire.length] : [],
        ].join(' '),
        summary: String(j.summary || '').slice(0, 200),
      })
    } catch { /* 坏文件跳过 */ }
  }
  out.sort((a, b) => String(b.at).localeCompare(String(a.at)))
  return out
}

export function loadCheckpoint(dir, id) {
  const file = path.join(dir, String(id) + '.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}