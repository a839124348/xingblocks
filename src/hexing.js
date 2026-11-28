// hexing.js — 接"开源核星"（AI-SF-14 的 core，同进程，不是 HTTP）
//
// 它和私有引擎不是一套东西：核星是 raw/YYYY-MM-DD.jsonl + 向量索引 + 链；
// 没有服务、没有端口，直接 require 它的 Store / Search。
//
// 没有向量服务也能用：Search.query 会降级成关键词，并显式标 degraded。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

let cache = { key: '', store: null, search: null }

export function coreDir(cfg = {}) {
  return path.resolve(process.env.HEXING_CORE || cfg.hexingCore || path.join(ROOT, '..', 'AI-SF-14-开源记忆系统-MVP', 'src'))
}

export function dataRoot(cfg = {}) {
  return path.resolve(process.env.HEXING_DATA || cfg.hexingData || path.join(ROOT, 'data', 'hexing'))
}

function ensure(cfg) {
  const dir = coreDir(cfg)
  const root = dataRoot(cfg)
  const key = dir + '|' + root
  if (cache.key === key) return cache

  if (!fs.existsSync(path.join(dir, 'store.js'))) {
    throw new Error('找不到开源核星的核心：' + dir + '（用 HEXING_CORE 指到 AI-SF-14 的 src 目录）')
  }
  const { Store } = require(path.join(dir, 'store.js'))
  const { Search } = require(path.join(dir, 'search.js'))
  const store = new Store(root)
  const search = new Search(root, store)
  cache = { key, store, search }
  return cache
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 汉字二元组，用于没有向量服务时的兜底 */
export function grams(s) {
  const clean = String(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const set = new Set()
  if (clean.length === 1) set.add(clean)
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
  return set
}

/** 读：拿相关旧事。有向量走向量；没有向量时用二元组兜底（核星自带的关键词是整句匹配，中文太弱）。 */
export async function hexingRecall(cfg, query, { limit = 3 } = {}) {
  const { search, store } = ensure(cfg)
  const q = String(query ?? '')
  const r = await search.query(q, { limit, context: 0 })

  let hits = (r.results ?? []).map((x) => ({ at: x.t, speaker: x.s, text: x.c, score: x.score }))
  let mode = r.mode

  const qg = grams(q)

  if (!hits.length && r.mode !== 'vector') {
    const scored = []
    for (const row of store.readRange()) {
      const g = grams(row.c)
      if (!g.size) continue
      let hit = 0
      for (const x of qg) if (g.has(x)) hit++
      if (!hit) continue
      scored.push({ row, score: hit / Math.sqrt(g.size) })
    }
    scored.sort((x, y) => y.score - x.score || String(y.row.t).localeCompare(String(x.row.t)))
    hits = scored.slice(0, limit).map(({ row, score }) => ({ at: row.t, speaker: row.s, text: row.c, score }))
    mode = 'gram'
  }

  // 链节点也要能被取到：原文是证据，链是摘要，检索只扫原文会漏掉链上的结论。
  // 这里用同一套二元组给链节点打分，和原文结果合在一起取前 limit 条。
  try {
    const dir = coreDir(cfg)
    const root = dataRoot(cfg)
    if (fs.existsSync(path.join(dir, 'chain.js'))) {
      const { ChainStore } = require(path.join(dir, 'chain.js'))
      const chains = new ChainStore(root)
      for (const c of chains.list()) {
        if (c.parent === null) continue
        const full = chains.get(c.name)
        for (const n of full?.nodes ?? []) {
          if (n.superseded) continue
          const g = grams(n.text)
          if (!g.size) continue
          let hit = 0
          for (const x of qg) if (g.has(x)) hit++
          if (!hit) continue
          hits.push({ at: n.t, speaker: '链·' + c.name, text: n.text, score: hit / Math.sqrt(g.size) })
        }
      }
      mode = mode === 'vector' ? 'vector+chain' : mode + '+chain'
    }
  } catch { /* 链读不到不影响原文检索 */ }

  // 合并排序 + 去重（同一句话可能既在原文又在链里）
  hits.sort((x, y) => y.score - x.score)
  const seen = new Set()
  const merged = []
  for (const h of hits) {
    const k = String(h.text).slice(0, 40)
    if (seen.has(k)) continue
    seen.add(k)
    merged.push(h)
    if (merged.length >= limit) break
  }
  hits = merged

  return {
    mode,
    degraded: !!r.degraded,
    hits: hits.slice(0, limit).map((x) => ({
      at: x.at,
      speaker: x.speaker,
      text: String(x.text).replace(/\s+/g, ' ').slice(0, 220),
      score: x.score,
    })),
  }
}

/** 写：把这一轮问答追加进 raw（只追加，原子写）。 */
export function hexingRemember(cfg, { user, answer }) {
  const { store } = ensure(cfg)
  const cid = cfg.sessionId || 'xingshu'
  const t = stamp()
  return store.append([
    { t, s: '我', c: String(user ?? ''), cid, v: 1, type: 'human', origin: 'human' },
    { t, s: '星枢', c: String(answer ?? ''), cid, v: 1, type: 'ai', origin: 'ai' },
  ])
}

/** 状态：索引里有多少条、用的什么模型 */
export function hexingStats(cfg) {
  const { search } = ensure(cfg)
  return search.stats()
}

/** 读：今天的心路（日记开着才返回；关着/没写返回空串）。 */
export function hexingHeartText(cfg = {}, { date = '', maxChars = 1200 } = {}) {
  const dir = coreDir(cfg)
  const root = dataRoot(cfg)
  if (!fs.existsSync(path.join(dir, 'heart.js'))) return ''
  const { Heart } = require(path.join(dir, 'heart.js'))
  return new Heart(root).loadText(date || undefined, { maxChars: Number(maxChars) || 1200 })
}
/**
 * 索引：把开源核星的链列成"一行一条"，给拼装的索引槽位用。
 * 只放状态（几节 / 最后更新），不放事实列表 —— 13 的实测结论。
 */
export function hexingIndex(cfg = {}, { limit = 200 } = {}) {
  const dir = coreDir(cfg)
  const root = dataRoot(cfg)
  if (!fs.existsSync(path.join(dir, 'chain.js'))) return []
  const { ChainStore } = require(path.join(dir, 'chain.js'))
  const chain = new ChainStore(root)
  const rows = chain.list()
    .filter((c) => c.parent !== null)          // 根节点不占索引行
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  const nonEmpty = rows.filter((c) => (c.nodes || 0) > 0)
  const empty = rows.filter((c) => !(c.nodes > 0)).map((c) => c.name)
  const out = nonEmpty.slice(0, limit).map((c) => ({
    id: c.name,
    title: c.name,
    state: (c.nodes || 0) + ' 节 · ' + String(c.updatedAt || '').slice(0, 10),
  }))
  // 空链不逐条占行：名字还在，模型知道它们存在，但不占版面。
  if (empty.length) {
    const shown = empty.slice(0, 5)
    const rest = empty.length - shown.length
    out.push({
      id: '空链',
      title: '空链',
      state: `空链（${empty.length}）：${shown.join(' / ')}${rest > 0 ? ' 等 ' + rest + ' 条' : ''}`,
    })
  }
  return out
}
