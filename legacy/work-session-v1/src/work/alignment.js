// alignment.js — 任务对齐模块对项目档案的唯一写入口
//
// project.md 是保护文件。运行时的所有写入（按节更新、追加日志、改状态）
// 都从这里走：保留格式、写前备份、原子替换。Archive/Refine 只产补丁，
// 不再自己拼 project.md。
import fs from 'node:fs'
import path from 'node:path'
import { backupBeforeWrite } from './write-journal.js'
import { openProject, saveRules } from './project.js'
import { addRule } from './rules.js'

export function escapeArchiveRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

/** 按二级标题替换一整节；节不存在就追加。 */
export function updateArchiveSection(text, section, content) {
  const title = String(section || '').replace(/^#+\s*/, '').trim()
  if (!title) throw new Error('update_section 需要 section')
  const body = String(content ?? '').trim()
  const lines = String(text || '').split(/\r?\n/)
  const head = new RegExp('^##\\s+' + escapeArchiveRe(title) + '\\s*$')
  const start = lines.findIndex((l) => head.test(l))
  if (start < 0) {
    return lines.join('\n').replace(/\s*$/, '') + '\n\n## ' + title + '\n' + body + '\n'
  }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break }
  }
  const before = lines.slice(0, start + 1)
  const after = lines.slice(end)
  const middle = body ? body.split(/\r?\n/) : ['']
  return [...before, ...middle, ...(after.length ? [''] : []), ...after].join('\n').replace(/\s*$/, '') + '\n'
}

/** 追加到「## 追加日志」；没有就创建。 */
export function appendArchiveLog(text, log) {
  const entry = String(log ?? '').trim()
  if (!entry) throw new Error('append_log 需要 text')
  const lines = String(text || '').split(/\r?\n/)
  const start = lines.findIndex((l) => /^##\s+追加日志\s*$/.test(l))
  if (start < 0) return lines.join('\n').replace(/\s*$/, '') + '\n\n## 追加日志\n' + entry + '\n'
  const before = lines.slice(0, start + 1)
  const after = lines.slice(start + 1)
  const body = after.join('\n').replace(/\s*$/, '')
  return [...before, body, body ? '' : '', entry].join('\n').replace(/\s*$/, '') + '\n'
}

export function readArchive(projectDir) {
  const file = path.join(path.resolve(projectDir), 'project.md')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

/**
 * 写入下一版档案。内容没变不写、不备份。
 * 返回 { changed, backup, bytes }
 */
export function writeArchiveText(projectDir, next, { runId = '', op = 'edit' } = {}) {
  const dir = path.resolve(projectDir)
  const file = path.join(dir, 'project.md')
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const text = String(next ?? '')
  if (text === old) return { changed: false, backup: '', bytes: Buffer.byteLength(old, 'utf8') }
  const backup = backupBeforeWrite(dir, 'project.md', runId || ('archive-' + Date.now().toString(36)), { op, journal: false })
  atomicWrite(file, text)
  return { changed: true, backup: backup.backup, bytes: Buffer.byteLength(text, 'utf8') }
}

/** Archive 侧只交补丁，这里负责真正落盘。 */
export function appendArchivePatchToDir(projectDir, patch, { runId = '' } = {}) {
  const old = readArchive(projectDir)
  if (!old) throw new Error('项目档案不存在：' + path.join(path.resolve(projectDir), 'project.md'))
  const next = appendArchiveLog(old, patch)
  return writeArchiveText(projectDir, next, { runId, op: 'append' })
}

export function setProjectStatusFile(projectDir, status) {
  const old = readArchive(projectDir)
  if (!old) return { changed: false, backup: '', bytes: 0 }
  const next = old.replace(/状态：[^|\n]+/, '状态：' + status)
  return writeArchiveText(projectDir, next, { runId: 'status-' + Date.now().toString(36), op: 'status' })
}

/**
 * 规则卡也归 Alignment。Archive/Refine 只交规则候选，不自己写保存。
 * 返回 { written, skipped, warnings }。
 */
export function addRulesToProject(projectDir, rules = [], { source = 'refine', status = 'pending' } = {}) {
  const list = Array.isArray(rules) ? rules : []
  if (!list.length) return { written: 0, skipped: 0, warnings: [] }
  const opened = openProject(projectDir)
  let doc = opened.rules
  let written = 0
  const warnings = []
  for (const r of list) {
    try {
      doc = addRule(doc, {
        level: r.level,
        when: r.when,
        do: r.do,
        source,
        status,
      })
      written += 1
    } catch (e) {
      warnings.push(e.message || String(e))
    }
  }
  if (written) saveRules(projectDir, doc)
  return { written, skipped: list.length - written, warnings }
}