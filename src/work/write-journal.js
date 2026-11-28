// work/write-journal.js — 写文件前的备份与按运行回滚
//
// 只覆盖 write_file 工具；run_node 可能写任意文件，不在自动回滚范围内。
// 备份放在 .session/backups/<runId>/，agent 的文件工具不允许碰 .session。
import fs from 'node:fs'
import path from 'node:path'

function journalPath(projectDir) {
  return path.join(projectDir, '.session', 'write-journal.jsonl')
}

function backupPath(projectDir, runId, rel) {
  return path.join(projectDir, '.session', 'backups', runId, rel)
}

function appendJournal(projectDir, row) {
  const file = journalPath(projectDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n', 'utf8')
}

/** 给 run_node 快照等外部来源补写一条写入记录。 */
export function recordWrite(projectDir, { runId, path: relPath, existed, backup = '', op = 'write' }) {
  const rel = String(relPath || '').split(path.sep).join('/')
  appendJournal(projectDir, { type: 'write', runId, path: rel, existed: !!existed, backup, op: String(op || 'write') })
}

export function readJournal(projectDir) {
  try {
    return fs.readFileSync(journalPath(projectDir), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
  } catch {
    return []
  }
}

/** 在 write_file 执行前调用：文件已存在就备份，不存在就记“新建”。 */
export function backupBeforeWrite(projectDir, relPath, runId, { op = 'write', journal = true } = {}) {
  const rel = String(relPath || '').split(path.sep).join('/')
  if (!rel || rel === '.session' || rel.startsWith('.session/') || rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) {
    throw new Error('写路径不合法：' + relPath)
  }
  const abs = path.join(projectDir, rel)
  const existed = fs.existsSync(abs)
  let backup = ''
  if (existed) {
    const b = backupPath(projectDir, runId, rel)
    if (!fs.existsSync(b)) {
      fs.mkdirSync(path.dirname(b), { recursive: true })
      fs.copyFileSync(abs, b)
    }
    backup = path.relative(projectDir, b).split(path.sep).join('/')
  }
  if (journal) appendJournal(projectDir, { type: 'write', runId, path: rel, existed, backup, op: String(op || 'write') })
  return { path: rel, existed, backup }
}

/** 最近一次有写入、且还没回滚过的运行。 */
export function lastWriteRun(projectDir) {
  const rows = readJournal(projectDir)
  const rolled = new Set(rows.filter((r) => r.type === 'rollback').map((r) => String(r.runId || '')))
  const writes = rows.filter((r) => r.type === 'write' && !rolled.has(String(r.runId || '')))
  return writes.length ? String(writes.at(-1).runId || '') : ''
}

export function writeSummary(projectDir) {
  const rows = readJournal(projectDir)
  const lastRunId = lastWriteRun(projectDir)
  const writes = rows.filter((r) => r.type === 'write')
  const last = lastRunId
    ? writes.filter((r) => String(r.runId || '') === lastRunId)
    : []
  // 同一条路径只取本次运行第一次出现，避免覆盖多次时列多行。
  const first = new Map()
  for (const r of last) if (!first.has(r.path)) first.set(r.path, r)
  const files = [...first.values()].map((r) => {
    const op = String(r.op || '')
    let action = r.existed ? 'modified' : 'created'
    if (op === 'delete') action = 'deleted'
    else if (op === 'move-out') action = 'moved'
    else if (op === 'move-in') action = 'created'
    else if (op === 'edit') action = 'modified'
    return { path: r.path, action, op, backup: !!r.backup }
  })
  return {
    lastRunId,
    writes: writes.length,
    paths: files.length,
    files,
  }
}

/** 把一个运行里 write_file 造成的改动恢复到运行前。 */
export function rollbackRun(projectDir, runId = '') {
  const id = String(runId || lastWriteRun(projectDir) || '')
  if (!id) throw new Error('没有可回滚的写入')
  const rows = readJournal(projectDir).filter((r) => r.type === 'write' && String(r.runId || '') === id)
  if (!rows.length) throw new Error('这个运行没有写入记录：' + id)

  // 同一条路径只认第一次写入前的状态，后面的覆盖不重复回滚。
  const first = new Map()
  for (const r of rows) if (!first.has(r.path)) first.set(r.path, r)

  const result = { runId: id, restored: [], removed: [], errors: [] }
  for (const [rel, row] of first) {
    try {
      const abs = path.join(projectDir, rel)
      if (row.existed) {
        const b = path.join(projectDir, row.backup || '')
        if (!fs.existsSync(b)) throw new Error('备份丢失：' + (row.backup || ''))
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.copyFileSync(b, abs)
        result.restored.push(rel)
      } else {
        if (fs.existsSync(abs)) fs.unlinkSync(abs)
        result.removed.push(rel)
      }
    } catch (e) {
      result.errors.push({ path: rel, error: e.message || String(e) })
    }
  }
  appendJournal(projectDir, {
    type: 'rollback',
    runId: id,
    restored: result.restored,
    removed: result.removed,
    errors: result.errors,
  })
  return result
}