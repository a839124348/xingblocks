// memory.js — 记忆总览的只读数据口
//
// 和 hexing.js 的区别：hexing 只做「拼装要用的取/存」；
// 这里给记忆页看全貌：多少天、多少条、链长什么样、日记写过没有。
// 全部直接读开源核星的数据目录，不复制、不缓存到自己的文件。
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { coreDir, dataRoot, grams } from './hexing.js'

const require = createRequire(import.meta.url)

let cache = { key: '', mods: null }

function load(cfg = {}) {
  const dir = coreDir(cfg)
  const root = dataRoot(cfg)
  const key = dir + '|' + root
  if (cache.key === key) return cache.mods

  if (!fs.existsSync(path.join(dir, 'store.js'))) {
    throw new Error('找不到开源核星的内核：' + dir + '（用 HEXING_CORE 指到它的 src 目录）')
  }
  const { Store } = require(path.join(dir, 'store.js'))
  const { Search } = require(path.join(dir, 'search.js'))
  const { ChainStore } = require(path.join(dir, 'chain.js'))
  const { Draft } = require(path.join(dir, 'draft.js'))
  const { Refiner } = require(path.join(dir, 'refine.js'))
  const { Heart } = require(path.join(dir, 'heart.js'))
  const { TopicStore } = require(path.join(dir, 'topics.js'))

  const store = new Store(root)
  const draft = new Draft(root)
  const mods = {
    dir,
    root,
    store,
    search: new Search(root, store),
    chains: new ChainStore(root),
    draft,
    refiner: new Refiner(root, store, draft),
    heart: new Heart(root),
    topics: new TopicStore(root),
  }
  cache = { key, mods }
  return mods
}

function dayOf(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function chainRow(c) {
  return {
    name: c.name,
    parent: c.parent,
    nodes: Number(c.nodes || 0),
    header: String(c.header || ''),
    headerNodeCount: Number(c.headerNodeCount || 0),
    headerBy: String(c.headerBy || ''),
    headerAt: String(c.headerAt || ''),
    needHeader: !!c.needHeader,
    needRefresh: !!c.needRefresh,
    updatedAt: String(c.updatedAt || ''),
  }
}

/** 总览：原文/索引/链/草稿/提炼/日记，一次拿全（都是本地小文件，很快）。 */
export function memoryOverview(cfg = {}) {
  const m = load(cfg)

  const storeStats = m.store.stats()
  let todayCount = 0
  try { todayCount = m.store.readDay(dayOf()).length } catch { /* 今天还没文件就是 0 */ }
  const store = { ...storeStats, today: todayCount }
  const index = m.search.stats()
  const chains = m.chains.list().filter((c) => c.parent !== null)

  let draft = { pending: 0, oldest: null, newest: null }
  try { draft = m.draft.stats() } catch { /* 草稿坏了不影响总览 */ }

  let refine = { runs: 0, lastRunAt: null, lastError: null }
  try {
    const st = m.refiner.state()
    refine = { runs: Number(st.runs || 0), lastRunAt: st.lastRunAt ?? null, lastError: st.lastError ?? null }
  } catch { /* 提炼状态读不到不影响总览 */ }

  let heart = { enabled: false, configured: false, days: [], today: { date: dayOf(), count: 0, chars: 0 } }
  try {
    const st = m.heart.state()
    const days = m.heart.days()
    heart = {
      ...st,
      days: days.slice(0, 400),
      totalDays: days.length,
      today: m.heart.statsOf(),
    }
  } catch { /* 日记读不到不影响总览 */ }

  let topics = { total: 0, open: 0, promoted: 0, closed: 0 }
  try { topics = m.topics.stats() } catch { /* 创意池读不到不影响总览 */ }

  return {
    ok: true,
    source: { core: m.dir, data: m.root },
    store,
    index,
    chains: chains.map(chainRow),
    draft,
    refine,
    heart,
    topics,
  }
}

/** 一条链的全部节点（给点开看细节用）。full=false 时用核星 chain_view 的头尾+中间抽样。 */
export function memoryChain(cfg = {}, name = '', { full = true, offset = null, limit = 500 } = {}) {
  const m = load(cfg)
  const key = String(name || '').trim()
  if (!key) return { ok: false, error: '缺链名' }
  const c = m.chains.get(key)
  if (!c) return { ok: false, error: '没有这条链：' + key }
  const nodes = Array.isArray(c.nodes) ? c.nodes : []
  let header = {}
  let selected = { nodes: nodes.slice(-500), digest: false, indices: nodes.map((_, i) => i) }
  if (fs.existsSync(path.join(m.dir, 'chain_view.js'))) {
    try {
      const { headerState, selectChainNodes } = require(path.join(m.dir, 'chain_view.js'))
      header = headerState(c)
      if (full) {
        const start = Math.max(0, nodes.length - 500)
        const slice = nodes.slice(start)
        selected = { nodes: slice, digest: false, indices: slice.map((_, i) => start + i) }
      } else {
        selected = selectChainNodes(nodes, { offset, limit })
      }
    } catch { /* 核星 chain_view 坏了就退回全量 */ }
  }
  return {
    ok: true,
    ...chainRow({ ...c, nodes: nodes.length }),
    ...header,
    headerAt: String(c.headerAt || ''),
    total: nodes.length,
    digest: !!selected.digest,
    offset: selected.indices?.[0] ?? 0,
    nodes: selected.nodes.map((n) => ({
      t: String(n.t || ''),
      who: String(n.who || ''),
      type: n.type === 'state' ? 'state' : 'event',
      text: String(n.text || ''),
      source: String(n.source || ''),
      superseded: !!n.superseded,
      ...(Array.isArray(n.refs) && n.refs.length ? { refs: n.refs } : {}),
      ...(n.refsTotal ? { refsTotal: n.refsTotal } : {}),
      ...(n.projectDir ? { projectDir: String(n.projectDir) } : {}),
    })),
  }
}

/** 汉字二元组打分（中文没有空格，关键词整句匹配基本等于没匹配）。 */
function gramScore(query, text) {
  const qg = grams(query)
  const g = grams(text)
  if (!qg.size || !g.size) return 0
  let hit = 0
  for (const x of qg) if (g.has(x)) hit++
  return hit / Math.sqrt(g.size)
}

/** 检索：向量优先；没有向量服务时走二元组 + 关键词，并显式标降级。链节点也一起找。 */
export async function memorySearch(cfg = {}, query = '', { limit = 10 } = {}) {
  const m = load(cfg)
  const q = String(query ?? '').trim()
  if (!q) return { ok: false, error: '先说一句要找什么' }
  const n = Math.max(1, Math.min(50, Number(limit) || 10))

  const r = await m.search.query(q, { limit: n, context: 0 })
  let hits = (r.results ?? []).map((x) => ({
    kind: 'raw', id: x.id, at: x.t, speaker: x.s || '?', text: String(x.c || ''), score: Number(x.score) || 0,
  }))
  let mode = r.mode || 'keyword'

  // 关键词路径对中文太弱：再扫一遍全文的二元组，补上整句匹配漏掉的
  if (mode !== 'vector') {
    const extra = []
    for (const row of m.store.readRange()) {
      const s = gramScore(q, row.c)
      if (s > 0) extra.push({ kind: 'raw', id: row.id, at: row.t, speaker: row.s || '?', text: String(row.c || ''), score: s })
    }
    extra.sort((a, b) => b.score - a.score)
    hits = [...extra, ...hits]
    mode = 'gram+keyword'
  }

  // 链是摘要，检索只扫原文会漏掉结论；同一套二元组给链节点打分
  try {
    for (const c of m.chains.list()) {
      if (c.parent === null) continue
      const full = m.chains.get(c.name)
      for (const node of full?.nodes ?? []) {
        if (node.superseded) continue
        const s = gramScore(q, node.text)
        if (s <= 0) continue
        hits.push({
          kind: 'chain', chain: c.name, at: node.t, speaker: '链·' + c.name,
          text: String(node.text || ''), score: s,
          ...(Array.isArray(node.refs) && node.refs.length ? { refs: node.refs } : {}),
          ...(node.refsTotal ? { refsTotal: node.refsTotal } : {}),
          ...(node.projectDir ? { projectDir: String(node.projectDir) } : {}),
        })
      }
    }
  } catch { /* 链读不到不影响原文检索 */ }

  const seen = new Set()
  const merged = []
  hits.sort((a, b) => b.score - a.score)
  for (const h of hits) {
    const k = String(h.text).slice(0, 40)
    if (seen.has(k)) continue
    seen.add(k)
    merged.push(h)
    if (merged.length >= n) break
  }

  return {
    ok: true,
    query: q,
    mode,
    degraded: !!r.degraded,
    reason: r.degradedReason || '',
    count: merged.length,
    hits: merged.map((h) => ({ ...h, text: String(h.text).replace(/\s+/g, ' ').slice(0, 500) })),
  }
}

/** 心路历程：开关、有内容的日期、某天的条目。只读。 */
export function memoryHeart(cfg = {}, { date = '' } = {}) {
  const m = load(cfg)
  const state = m.heart.state()
  const days = m.heart.days()
  const pick = String(date || '').slice(0, 10) || days[0]?.date || dayOf()
  let entries = []
  try { entries = m.heart.entriesFor(pick) } catch { /* 空目录就是没写过 */ }
  return {
    ok: true,
    state,
    days: days.slice(0, 400),
    totalDays: days.length,
    date: pick,
    entries: entries.slice(-200).map((e) => ({
      t: String(e.t || ''),
      text: String(e.text || ''),
      tags: Array.isArray(e.tags) ? e.tags : [],
      by: String(e.by || ''),
    })),
  }
}

/**
 * 开关日记。只有用户会调（记忆页的按钮）——
 * 模型没有这个工具，避免它自己决定开始写日记。
 */
export function memoryHeartSetEnabled(cfg = {}, enabled = false, by = 'user') {
  const m = load(cfg)
  const r = m.heart.setEnabled(!!enabled, String(by || 'user'))
  if (!r?.ok) return { ok: false, error: r?.error || '开关没写进去' }
  return { ok: true, enabled: !!enabled, updatedAt: r.updatedAt, state: m.heart.state() }
}

/** 从链节点找原文：链节点只带分钟级时间，按「同分钟 + 文本重合」找最像的几条。 */
export function memoryRaw(cfg = {}, { t = '', q = '' } = {}) {
  const m = load(cfg)
  const stamp = String(t || '').slice(0, 16)
  const day = String(t || '').slice(0, 10)
  const text = String(q || '').slice(0, 200)
  if (!stamp && !text) return { ok: false, error: '需要 t（时间）或 q（文本）才能找原文' }

  const days = new Set()
  if (day) {
    days.add(day)
    const d = new Date(day + 'T00:00:00')
    for (const off of [-1, 1]) {
      const x = new Date(d)
      x.setDate(x.getDate() + off)
      days.add(dayOf(x))
    }
  }

  let rows = []
  for (const d of days) {
    try { rows.push(...m.store.readDay(d)) } catch { /* 跳过坏日期 */ }
  }
  if (!rows.length) rows = m.store.readRange()

  const scored = []
  for (const r of rows) {
    const body = String(r.c || '')
    let score = 0
    if (stamp && String(r.t || '').slice(0, 16) === stamp) score += 10
    if (text && body.includes(text)) score += 6
    score += gramScore(text || stamp, body)
    if (score > 0) scored.push({ r, score })
  }
  scored.sort((a, b) => b.score - a.score || String(b.r.t).localeCompare(String(a.r.t)))

  return {
    ok: true,
    hits: scored.slice(0, 3).map(({ r, score }) => ({
      id: r.id,
      at: r.t,
      speaker: r.s || '?',
      text: String(r.c || ''),
      score: Number(score.toFixed(3)),
    })),
  }
}