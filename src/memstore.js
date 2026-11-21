// memstore.js — 最简记忆库：一行一条 JSON，按字面重合检索
//
// 为什么先做这个而不是直接接核星：
// 1. 开源版开箱即用，不需要再跑一个记忆服务；
// 2. 接口留在这一层，将来把 append/search 换成核星 HTTP 调用即可。
//
// 写入是 append-only：不改旧行、不删旧行。这跟上下文"只追加"是同一个道理。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function storePath(cfg = {}) {
  if (cfg.store) return path.resolve(cfg.store)
  const root = cfg.root || process.cwd()
  return path.join(root, 'memory', 'mem.jsonl')
}

export function makeId() {
  return crypto.randomBytes(4).toString('hex')
}

/** 追加一条记忆。返回落盘后的记录。 */
export function append(cfg, entry) {
  const p = storePath(cfg)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const rec = {
    id: entry.id || makeId(),
    at: entry.at || new Date().toISOString(),
    kind: entry.kind || 'note',
    text: String(entry.text ?? ''),
    tags: Array.isArray(entry.tags) ? entry.tags : [],
  }
  fs.appendFileSync(p, JSON.stringify(rec) + '\n', 'utf8')
  return rec
}

/** 读全部。坏行跳过，不因为一行坏掉就整库读不出来。 */
export function all(cfg) {
  const p = storePath(cfg)
  let raw
  try { raw = fs.readFileSync(p, 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return out
}

/** 汉字/字母二元组，用来做字面重合打分 */
function grams(s) {
  const clean = String(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const set = new Set()
  if (clean.length === 1) set.add(clean)
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
  return set
}

/**
 * 按字面重合检索。
 * 分数 = 命中二元组数 / sqrt(条目长度)，避免长条目只靠"什么都沾一点"占便宜。
 * 同分时新的优先。
 */
export function search(cfg, query, { topK = 3, maxChars = 1200, minScore = 0 } = {}) {
  const q = grams(query)
  if (!q.size) return []
  const scored = []
  for (const rec of all(cfg)) {
    const g = grams(rec.text)
    if (!g.size) continue
    let hit = 0
    for (const x of q) if (g.has(x)) hit++
    if (!hit) continue
    const score = hit / Math.sqrt(g.size)
    if (score < minScore) continue
    scored.push({ rec, score })
  }
  scored.sort((a, b) => b.score - a.score || String(b.rec.at).localeCompare(String(a.rec.at)))

  const out = []
  let used = 0
  for (const s of scored) {
    if (out.length >= topK) break
    const len = s.rec.text.length
    if (out.length && used + len > maxChars) break
    out.push(s.rec)
    used += len
  }
  return out
}