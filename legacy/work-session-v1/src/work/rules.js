// rules.js — 项目规则卡
//
// 只收标准：级别、什么时候、做什么。
// 不收 why；why 在链节点里，source 指过去。
// 不设硬上限；只做软提醒、去重、冲突检查。
import { estimateTokens } from '../assembler.js'

export const LEVELS = ['must', 'never', 'should']
export const STATUSES = ['active', 'pending', 'retired']
export const SOFT_TOKEN_WARN = 1500

function nowIso() {
  return new Date().toISOString()
}

function clone(x) {
  return JSON.parse(JSON.stringify(x))
}

export function emptyRules() {
  return {
    _protected: true,
    version: 1,
    updatedAt: nowIso(),
    rules: [],
  }
}

function ruleErrors(r, where) {
  const e = []
  if (!r || typeof r !== 'object') return [where + ' 不是对象']
  if (!String(r.id || '').trim()) e.push(where + ' 缺 id')
  if (!LEVELS.includes(r.level)) e.push(where + ' level 只能是 must / never / should')
  if (!String(r.when || '').trim()) e.push(where + ' 缺 when（什么时候适用）')
  if (!String(r.do || '').trim()) e.push(where + ' 缺 do（做什么）')
  if (r.status !== undefined && !STATUSES.includes(r.status)) e.push(where + ' status 不合法：' + r.status)
  if (r.source !== undefined && typeof r.source !== 'string') e.push(where + ' source 必须是字符串')
  return e
}

export function validateRules(doc) {
  const errors = []
  const warnings = []
  if (!doc || typeof doc !== 'object') return { ok: false, errors: ['规则卡不是对象'], warnings }
  if (doc._protected !== true) warnings.push('规则卡缺少 _protected: true')
  if (!Number.isInteger(doc.version) || doc.version < 1) errors.push('version 必须是 ≥1 的整数')
  if (!Array.isArray(doc.rules)) errors.push('rules 不是数组')

  const ids = new Set()
  const texts = new Map()
  for (let i = 0; i < (doc.rules || []).length; i++) {
    const r = doc.rules[i]
    errors.push(...ruleErrors(r, 'rules[' + i + ']'))
    if (!r || typeof r !== 'object') continue
    if (r.id) {
      if (ids.has(r.id)) errors.push('规则 id 重复：' + r.id)
      ids.add(r.id)
    }
    const t = String(r.do || '').trim().toLowerCase()
    if (t) {
      if (texts.has(t)) errors.push('规则内容重复：' + r.id + ' 与 ' + texts.get(t))
      else texts.set(t, r.id)
    }
  }

  const active = (doc.rules || []).filter((r) => r && r.status !== 'retired')
  const rendered = active.map((r) => '[' + r.level + '] ' + r.when + '：' + r.do).join('\n')
  const tokens = estimateTokens(rendered)
  if (tokens > SOFT_TOKEN_WARN) warnings.push('规则卡约 ' + tokens + ' token，建议合并/退休（不阻断）')

  return { ok: errors.length === 0, errors, warnings }
}

export function nextId(doc) {
  let max = 0
  for (const r of doc.rules || []) {
    const m = /^R-(\d+)$/.exec(String(r.id || ''))
    if (m) max = Math.max(max, Number(m[1]))
  }
  return 'R-' + String(max + 1).padStart(3, '0')
}

/** 加一条规则；默认 pending，硬坑由调用方显式传 active。 */
export function addRule(doc, rule) {
  const d = clone(doc)
  if (!Array.isArray(d.rules)) throw new Error('规则卡 rules 不是数组')
  const r = {
    id: String(rule?.id || nextId(d)),
    level: String(rule?.level || ''),
    when: String(rule?.when || '').trim(),
    do: String(rule?.do || '').trim(),
    source: String(rule?.source || ''),
    status: String(rule?.status || 'pending'),
    addedAt: String(rule?.addedAt || nowIso()),
  }
  const errs = ruleErrors(r, '新规则')
  if (errs.length) throw new Error(errs.join('；'))
  if (d.rules.some((x) => x.id === r.id)) throw new Error('规则 id 已存在：' + r.id)
  const dup = d.rules.find((x) => String(x.do || '').trim().toLowerCase() === r.do.toLowerCase())
  if (dup) throw new Error('已有同样内容：' + dup.id)

  d.rules.push(r)
  d.version = Number(d.version || 1) + 1
  d.updatedAt = nowIso()
  return d
}

/** 替换一条规则的字段（不换 id）。 */
export function replaceRule(doc, id, patch = {}) {
  const d = clone(doc)
  const r = (d.rules || []).find((x) => x.id === id)
  if (!r) throw new Error('没有这条规则：' + id)
  if (r.status === 'retired') throw new Error('已退休的规则不能替换，请新增：' + id)
  for (const k of ['level', 'when', 'do', 'source', 'status']) {
    if (patch[k] !== undefined) r[k] = String(patch[k])
  }
  r.updatedAt = nowIso()
  const errs = ruleErrors(r, '规则 ' + id)
  if (errs.length) throw new Error(errs.join('；'))
  d.version = Number(d.version || 1) + 1
  d.updatedAt = nowIso()
  return d
}

/** 退休：不删除，留审计。 */
export function retireRule(doc, id, why = '') {
  const d = clone(doc)
  const r = (d.rules || []).find((x) => x.id === id)
  if (!r) throw new Error('没有这条规则：' + id)
  if (r.status === 'retired') return d
  r.status = 'retired'
  r.retiredAt = nowIso()
  r.retireWhy = String(why || '')
  d.version = Number(d.version || 1) + 1
  d.updatedAt = nowIso()
  return d
}

/** 渲染进上下文：active + pending（标待审），retired 不出现。 */
export function renderRules(doc, { includePending = true } = {}) {
  const order = { never: 0, must: 1, should: 2 }
  const list = (doc.rules || [])
    .filter((r) => r && (r.status === 'active' || (includePending && r.status === 'pending')))
    .slice()
    .sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9) || String(a.id).localeCompare(String(b.id)))

  return list.map((r) => {
    const tag = r.status === 'pending' ? '待审 · ' : ''
    const level = r.level === 'never' ? '禁止' : r.level === 'must' ? '必须' : '应该'
    return `[${tag}${level}] ${r.when}：${r.do}`
  }).join('\n')
}

export function ruleBudget(doc) {
  const text = renderRules(doc)
  const tokens = estimateTokens(text)
  const count = (doc.rules || []).filter((r) => r && r.status !== 'retired').length
  return {
    tokens,
    count,
    warning: tokens > SOFT_TOKEN_WARN ? '规则卡约 ' + tokens + ' token，建议合并/退休（不阻断）' : '',
  }
}