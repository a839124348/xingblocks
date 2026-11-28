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

function headingParts(line) {
  const m = /^(#{2,6})\s+(.+?)\s*$/.exec(String(line || ''))
  return m ? { level: m[1].length, title: m[2] } : null
}

function sectionTitle(line) {
  const h = headingParts(line)
  return h ? h.title : ''
}

/** 列出所有二级节；重复标题带 occurrence/total，同名不同编号也单独统计。 */
export function listArchiveSections(text) {
  const lines = String(text || '').split(/\r?\n/)
  const counts = new Map()
  const sameNameCounts = new Map()
  const rows = []
  for (let i = 0; i < lines.length; i++) {
    const title = sectionTitle(lines[i])
    if (!title) continue
    const key = canonicalSectionTitle(title)
    counts.set(title, (counts.get(title) || 0) + 1)
    sameNameCounts.set(key, (sameNameCounts.get(key) || 0) + 1)
    rows.push({ title, line: i + 1, occurrence: counts.get(title), sameNameOccurrence: sameNameCounts.get(key) })
  }
  return rows.map((r) => ({
    ...r,
    total: counts.get(r.title) || 1,
    duplicate: (counts.get(r.title) || 1) > 1,
    sameNameTotal: sameNameCounts.get(canonicalSectionTitle(r.title)) || 1,
    protected: isProtectedSection(r.title),
  }))
}

function findSection(lines, title, occurrence = 1) {
  const head = new RegExp('^##\\s+' + escapeArchiveRe(title) + '\\s*$')
  let found = 0
  for (let i = 0; i < lines.length; i++) {
    if (!head.test(lines[i])) continue
    found += 1
    if (found === occurrence) return i
  }
  return -1
}

function findSectionAnyLevel(lines, title, occurrence = 1) {
  const head = new RegExp('^#{2,6}\\s+' + escapeArchiveRe(title) + '\\s*$')
  let found = 0
  for (let i = 0; i < lines.length; i++) {
    if (!head.test(lines[i])) continue
    found += 1
    if (found === occurrence) return i
  }
  return -1
}

/** 按标题替换一整节（支持 ## / ###）；不存在的节不会偷偷追加，新增请用 add_section。 */
export function updateArchiveSection(text, section, content, { occurrence = 1 } = {}) {
  const title = String(section || '').replace(/^#+\s*/, '').trim()
  if (!title) throw new Error('update_section 需要 section')
  const occ = Math.max(1, Number(occurrence) || 1)
  const lines = String(text || '').split(/\r?\n/)
  const start = findSectionAnyLevel(lines, title, occ)
  if (start < 0) throw new Error('没有第 ' + occ + ' 个「' + title + '」节；新增节请用 add_section')
  // 模型有时把整节（含 ## 标题）当 content 传进来；剥掉同名标题，禁止再塞 ## 子节标题。
  const body = String(content ?? '').trim()
    .replace(new RegExp('^#{2,6}\\s+' + escapeArchiveRe(title) + '\\s*\\r?\\n+'), '')
    .trim()
  if (/^##\s+/m.test(body)) throw new Error('update_section 的 content 不要再包含 ## 节标题；标题由平台维护')
  const level = headingParts(lines[start]).level
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const h = headingParts(lines[i])
    if (h && h.level <= level) { end = i; break }
  }
  const before = lines.slice(0, start + 1)
  const after = lines.slice(end)
  const middle = body ? body.split(/\r?\n/) : ['']
  return [...before, ...middle, ...(after.length ? [''] : []), ...after].join('\n').replace(/\s*$/, '') + '\n'
}

/** 显式新增一整节；只在确实没有这一节时使用。 */
export function addArchiveSection(text, section, content) {
  const title = String(section || '').replace(/^#+\s*/, '').trim()
  if (!title) throw new Error('add_section 需要 section')
  const body = String(content ?? '').trim()
  if (/^##\s+/m.test(body)) throw new Error('add_section 的 content 不要再包含 ## 节标题；标题由平台维护')
  return String(text || '').replace(/\s*$/, '') + '\n\n## ' + title + '\n' + body + '\n'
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

function canonicalSectionTitle(title) {
  return String(title || '').replace(/^[一二三四五六七八九十百]+、/, '').trim()
}

function isProtectedSection(title) {
  return ['项目概况', '当前状态'].includes(canonicalSectionTitle(title))
}

function sectionBodyLength(lines, start) {
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break }
  }
  return lines.slice(start + 1, end).join('\n').trim().length
}

function sameNameSectionIndexes(lines, title) {
  const key = canonicalSectionTitle(title)
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const t = sectionTitle(lines[i])
    if (t && canonicalSectionTitle(t) === key) out.push(i)
  }
  return out
}

/** 删除一整节（含 ### 子节），保留保护头和前后其它节。 */
export function deleteArchiveSection(text, section, { occurrence = 1, allowProtected = false } = {}) {
  const title = String(section || '').replace(/^#+\s*/, '').trim()
  if (!title) throw new Error('delete_section 需要 section')
  const occ = Math.max(1, Number(occurrence) || 1)
  const lines = String(text || '').split(/\r?\n/)
  if (!allowProtected && isProtectedSection(title)) {
    const sameName = sameNameSectionIndexes(lines, title)
    if (sameName.length <= 1) {
      throw new Error('「' + title + '」是项目状态底盘的最后一节，不允许删除；存在多份同名状态节时才能删除多余副本')
    }
    const start = findSection(lines, title, occ)
    if (start < 0) throw new Error('没有第 ' + occ + ' 个「' + title + '」节')
    const targetLength = sectionBodyLength(lines, start)
    const longest = Math.max(...sameName.map((i) => sectionBodyLength(lines, i)))
    if (targetLength > 0 && targetLength === longest) {
      throw new Error('「' + title + '」是同名状态节里内容最多的一份，不允许删除；请删除占位副本，或先用 update_section 合并内容')
    }
  }
  const start = findSection(lines, title, occ)
  if (start < 0) throw new Error('没有第 ' + occ + ' 个「' + title + '」节')
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break }
  }
  const before = lines.slice(0, start)
  while (before.length && !before[before.length - 1].trim()) before.pop()
  const after = lines.slice(end)
  const out = [...before]
  if (after.length) out.push('', ...after)
  return out.join('\n').replace(/\s*$/, '') + '\n'
}

/** 按行号删除一节；dedupe 内部使用，调用前已经决定保留哪份。 */
function removeSectionAt(lines, start) {
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break }
  }
  const before = lines.slice(0, start)
  while (before.length && !before[before.length - 1].trim()) before.pop()
  const after = lines.slice(end)
  const out = [...before]
  if (after.length) out.push('', ...after)
  return out
}

/**
 * 同名节只留一份：去掉编号后的标题相同即视为同名。
 * 受保护的「项目概况 / 当前状态」自动保留正文最多的一份，避免把权威状态删掉；
 * 其它节按 keep=first/last 保留。
 */
export function dedupeArchiveSections(text, section, { keep = 'last' } = {}) {
  const title = String(section || '').replace(/^#+\s*/, '').trim()
  if (!title) throw new Error('dedupe_sections 需要 section')
  const lines = String(text || '').split(/\r?\n/)
  const entries = []
  for (let i = 0; i < lines.length; i++) {
    const t = sectionTitle(lines[i])
    if (t && canonicalSectionTitle(t) === canonicalSectionTitle(title)) entries.push({ start: i, title: t })
  }
  if (entries.length <= 1) return text
  let keepEntry = keep === 'first' ? entries[0] : entries[entries.length - 1]
  if (isProtectedSection(title)) {
    keepEntry = entries.reduce((best, e) => (
      sectionBodyLength(lines, e.start) >= sectionBodyLength(lines, best.start) ? e : best
    ), entries[0])
  }
  let outLines = lines
  for (const e of [...entries].sort((a, b) => b.start - a.start)) {
    if (e.start === keepEntry.start) continue
    outLines = removeSectionAt(outLines, e.start)
  }
  return outLines.join('\n').replace(/\s*$/, '') + '\n'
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