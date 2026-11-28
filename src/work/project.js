// project.js — 项目文件夹契约
//
// 一个项目 = 一个文件夹：
//   project.md            项目档案（不可删除）
//   project.rules.json    项目规则卡（不可删除）
//   .session/             会话（不可删除）
//     current.json        目标栈、活跃决策、最后检查点
//     transcript.jsonl    只追加
//     checkpoints/        结算报告
//
// 这里只做“建、开、读、写、扫”。目标栈和规则卡的语义在 goals.js / rules.js。
import fs from 'node:fs'
import path from 'node:path'
import { validateRules } from './rules.js'
import { validateState } from './goals.js'

export const ARCHIVE = 'project.md'
export const RULES = 'project.rules.json'
export const SESSION_DIR = '.session'
export const CURRENT = 'current.json'
export const TRANSCRIPT = 'transcript.jsonl'
export const CHECKPOINTS = 'checkpoints'
export const MD_PROTECTED = '<!-- PROTECTED: project-archive; do not delete -->'

function nowIso() {
  return new Date().toISOString()
}

function dateOnly() {
  return nowIso().slice(0, 10)
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

function atomicJson(file, obj) {
  atomicWrite(file, JSON.stringify(obj, null, 2) + '\n')
}

export function pathsOf(dir) {
  const root = path.resolve(dir)
  const session = path.join(root, SESSION_DIR)
  return {
    dir: root,
    archive: path.join(root, ARCHIVE),
    rules: path.join(root, RULES),
    session,
    current: path.join(session, CURRENT),
    transcript: path.join(session, TRANSCRIPT),
    checkpoints: path.join(session, CHECKPOINTS),
  }
}

export function projectMd({ id, title, date = dateOnly(), status = '🟡 进行中' }) {
  return `${MD_PROTECTED}
# ${title}

> 项目编号：${id} | 状态：${status} | 创建：${date}

## 一、项目概况
（待补）

## 二、问题背景（为什么做）
（待补）

## 三、核心设计
（待补）

## 四、与现有资产的关系
（待补）

## 五、设计来源记录
（待补）

## 六、开发计划
（待补）

## 七、风险与边界
（待补）

## 八、架构定稿
（待补）

## 九、当前状态
（待补）

## 十、落地形态
（待补）

## 追加日志
`
}

export function rulesDoc() {
  return {
    _protected: true,
    version: 1,
    updatedAt: nowIso(),
    rules: [],
  }
}

export function currentDoc({ projectId, sessionId }) {
  const at = nowIso()
  return {
    _protected: true,
    projectId,
    sessionId,
    status: 'active',
    current: null,
    paused: [],
    done: [],
    activeDecisions: [],
    compactedGoals: [],
    workingSummary: '',
    lastCheckpoint: null,
    createdAt: at,
    updatedAt: at,
  }
}

function safeId(s) {
  const v = String(s || '').trim()
  if (!/^[一-龥A-Za-z0-9_-]{1,40}$/.test(v)) {
    throw new Error('项目编号不合法（只允许中文/字母/数字/_/-，≤40 字）：' + v)
  }
  return v
}

function baseTitle(dir) {
  return path.basename(path.resolve(dir)) || '未命名项目'
}

/**
 * 新建项目文件夹。
 * 已存在档案时默认拒绝；force=true 只补缺，不覆盖已有档案。
 */
export function createProject(dir, opts = {}) {
  const p = pathsOf(dir)
  fs.mkdirSync(p.dir, { recursive: true })

  const id = safeId(opts.id || baseTitle(p.dir))
  const title = String(opts.title || baseTitle(p.dir))
  const sessionId = String(opts.sessionId || 's-' + dateOnly().replace(/-/g, '') + '-01')

  if (fs.existsSync(p.archive) && !opts.force) {
    throw new Error('项目档案已存在：' + p.archive + '（要打开请用 openProject）')
  }

  if (!fs.existsSync(p.archive)) atomicWrite(p.archive, projectMd({ id, title }))
  if (!fs.existsSync(p.rules)) atomicJson(p.rules, rulesDoc())
  fs.mkdirSync(p.session, { recursive: true })
  if (!fs.existsSync(p.current)) atomicJson(p.current, currentDoc({ projectId: id, sessionId }))
  if (!fs.existsSync(p.transcript)) atomicWrite(p.transcript, '')
  fs.mkdirSync(p.checkpoints, { recursive: true })

  return openProject(p.dir)
}

/**
 * 打开项目：缺的文件补骨架，坏的 JSON 直接拦住。
 * 返回 { dir, paths, archive, rules, current, warnings }。
 */
export function openProject(dir, opts = {}) {
  const p = pathsOf(dir)
  if (!fs.existsSync(p.dir)) throw new Error('项目文件夹不存在：' + p.dir)
  if (!fs.existsSync(p.archive)) return createProject(p.dir, { ...opts, force: true })

  const warnings = []
  const archive = fs.readFileSync(p.archive, 'utf8')
  if (!archive.startsWith(MD_PROTECTED)) warnings.push('项目档案缺少保护标记（建议补回第一行）')

  fs.mkdirSync(p.session, { recursive: true })
  if (!fs.existsSync(p.rules)) {
    atomicJson(p.rules, rulesDoc())
    warnings.push('缺少规则卡，已建空卡')
  }
  if (!fs.existsSync(p.current)) {
    const id = (archive.match(/项目编号：([^\s|]+)/) || [])[1] || baseTitle(p.dir)
    atomicJson(p.current, currentDoc({ projectId: id, sessionId: 's-' + dateOnly().replace(/-/g, '') + '-01' }))
    warnings.push('缺少会话状态，已建空状态')
  }
  if (!fs.existsSync(p.transcript)) atomicWrite(p.transcript, '')
  fs.mkdirSync(p.checkpoints, { recursive: true })

  let rules
  let current
  try { rules = JSON.parse(fs.readFileSync(p.rules, 'utf8')) }
  catch (e) { throw new Error('规则卡不是合法 JSON：' + p.rules + '（' + e.message + '）') }
  try { current = JSON.parse(fs.readFileSync(p.current, 'utf8')) }
  catch (e) { throw new Error('会话状态不是合法 JSON：' + p.current + '（' + e.message + '）') }

  const rv = validateRules(rules)
  if (!rv.ok) throw new Error('规则卡校验失败：' + rv.errors.join('；'))
  const cv = validateState(current)
  if (!cv.ok) throw new Error('会话状态校验失败：' + cv.errors.join('；'))

  return { ok: true, dir: p.dir, paths: p, archive, rules, current, warnings }
}

export function saveRules(dir, doc) {
  const p = pathsOf(dir)
  const v = validateRules(doc)
  if (!v.ok) throw new Error('规则卡校验失败：' + v.errors.join('；'))
  atomicJson(p.rules, doc)
  return doc
}

export function saveCurrent(dir, doc) {
  const p = pathsOf(dir)
  const v = validateState(doc)
  if (!v.ok) throw new Error('会话状态校验失败：' + v.errors.join('；'))
  doc.updatedAt = nowIso()
  atomicJson(p.current, doc)
  return doc
}

/** 项目目录：按需扫描，不常驻。 */
export function scanProjects(root) {
  const base = path.resolve(root)
  if (!fs.existsSync(base)) return []
  const out = []
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const dir = path.join(base, e.name)
    const archive = path.join(dir, ARCHIVE)
    if (!fs.existsSync(archive)) continue
    let text = ''
    try { text = fs.readFileSync(archive, 'utf8').slice(0, 4000) } catch { continue }
    const title = (text.match(/^#\s+(.+)$/m) || [])[1] || e.name
    const id = (text.match(/项目编号：([^\s|]+)/) || [])[1] || e.name
    const status = (text.match(/状态：([^|\n]+)/) || [])[1]?.trim() || ''
    let rules = 0
    try {
      const rd = JSON.parse(fs.readFileSync(path.join(dir, RULES), 'utf8'))
      rules = Array.isArray(rd.rules) ? rd.rules.filter((r) => r.status !== 'retired').length : 0
    } catch { /* 规则卡坏了不影响目录 */ }
    out.push({ id, title, status, dir, rules, updatedAt: fs.statSync(archive).mtime.toISOString() })
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

/** 按名字/编号找项目：主会话拼装时用，结果不进 prompt。 */
export function findProject(root, query, { limit = 5 } = {}) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return []
  const all = scanProjects(root)
  const scored = []
  for (const p of all) {
    const hay = (p.id + ' ' + p.title).toLowerCase()
    if (!hay.includes(q)) continue
    const score = hay === q ? 3 : (p.id.toLowerCase() === q ? 2 : 1)
    scored.push({ ...p, score })
  }
  scored.sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return scored.slice(0, limit)
}