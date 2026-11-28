// agent/memory-tools.js — 给工作会话/主会话的只读链网检索
//
// 工作会话的锚点一直写着“先查链网”，但之前没有对应工具，
// 模型只能猜一个 chain_search 出来，然后报“没有这个记忆工具”。
// 这里把名字坐实：chain_search 只读，查链节点摘要和原文引用。
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { coreDir, dataRoot, grams } from '../hexing.js'

const require = createRequire(import.meta.url)

export const CHAIN_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'chain_search',
    description: '检索开源核星的链网（长期记忆摘要/决策/旧事）。需要以前发生过什么、以前定过什么时先用它；返回链名、节点文本和原文引用。只读，不改链网。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找的旧事/决策/项目，尽量具体' },
        limit: { type: 'integer', description: '最多返回几条，默认 5' },
      },
      required: ['query'],
    },
  },
}

export const MEMORY_RECALL_TOOL = {
  type: 'function',
  function: {
    name: 'memory_recall',
    description: '按顺序取一段连续旧对话（不是相关性检索）。chain_search 用来找“有没有提过”，memory_recall 用来看“当时到底怎么说的”。默认 around 模式，需要 around=记录 id 或时间点；tail 看最近一段；after 用 nextAfter 往后翻。只读，不写记忆。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['around', 'tail', 'after'], description: '默认 around' },
        around: { type: 'string', description: 'around 模式的锚点：记录 id 或 YYYY-MM-DD HH:MM' },
        after: { type: 'string', description: 'after 模式的游标：上一次返回的 nextAfter' },
        before: { type: 'integer', description: 'around 往前几条，默认 4' },
        afterN: { type: 'integer', description: 'around 往后几条，默认 12' },
        limit: { type: 'integer', description: '总字符预算，默认 2000，最大 20000' },
        session: { type: 'string', description: '会话 cid，默认当前主会话 xingshu' },
        from: { type: 'string', description: '可选，起始日期 YYYY-MM-DD' },
        to: { type: 'string', description: '可选，结束日期 YYYY-MM-DD' },
      },
    },
  },
}

function fallbackScan(store, query, limit) {
  const q = String(query || '').toLowerCase()
  const qg = grams(q)
  const scored = []
  for (const c of store.list()) {
    if (c.parent === null) continue
    const full = store.get(c.name)
    for (let i = 0; i < (full?.nodes?.length || 0); i++) {
      const n = full.nodes[i]
      if (n.superseded) continue
      const text = String(n.text || '')
      const low = text.toLowerCase()
      let score = 0
      if (low.includes(q)) score = 2
      else {
        let hit = 0
        for (const x of qg) if (low.includes(x)) hit++
        score = hit / Math.max(1, Math.sqrt(qg.size || 1))
      }
      if (score <= 0) continue
      scored.push({
        chain: c.name,
        nodeIndex: i,
        nodeCount: full.nodes.length,
        t: n.t || '',
        text,
        refs: Array.isArray(n.refs) ? n.refs : [],
        refsTotal: n.refsTotal || 0,
        projectDir: n.projectDir || '',
        score,
      })
    }
  }
  scored.sort((a, b) => b.score - a.score || String(b.t).localeCompare(String(a.t)))
  return scored.slice(0, limit)
}

export async function runChainSearch(args = {}, { cfg = {} } = {}) {
  const q = String(args.query || '').trim()
  if (!q) throw new Error('chain_search 需要 query')
  const limit = Math.max(1, Math.min(20, Number(args.limit) || 5))
  const dir = coreDir(cfg)
  const root = dataRoot(cfg)
  if (!fs.existsSync(path.join(dir, 'chain.js'))) throw new Error('开源核星不可用：找不到 chain.js')

  const { ChainStore } = require(path.join(dir, 'chain.js'))
  const store = new ChainStore(root)
  let results = []
  let mode = 'keyword'

  if (fs.existsSync(path.join(dir, 'chain_search.js'))) {
    try {
      const { ChainSearch } = require(path.join(dir, 'chain_search.js'))
      const cs = new ChainSearch(root, store)
      const r = await cs.query(q, { limit })
      if (r?.ok) {
        results = (r.results || []).map((x) => ({
          chain: x.chain,
          nodeIndex: x.nodeIndex,
          nodeCount: x.nodeCount,
          t: x.t || '',
          text: String(x.text || ''),
          refs: Array.isArray(x.refs) ? x.refs : [],
          refsTotal: x.refsTotal || 0,
          projectDir: x.projectDir || '',
          score: Number(x.score) || 0,
        }))
        mode = r.mode || 'keyword'
      }
    } catch { /* 语义索引坏了就退回关键词 */ }
  }
  if (!results.length) results = fallbackScan(store, q, limit)

  const lines = results.map((r) => {
    const refs = r.refs.length
      ? '；原文引用 ' + r.refs.length + (r.refsTotal > r.refs.length ? '/' + r.refsTotal : '') + '：' + r.refs.slice(0, 8).join(',')
      : ''
    return `【${r.chain}】${String(r.t || '').slice(0, 16)}｜${r.text}${refs}`
  })
  return {
    text: lines.length ? lines.join('\n\n') : '链网里没有找到相关节点。',
    data: { mode, count: results.length, results },
  }
}

/** 按顺序取一段连续旧对话；和 chain_search 的分工见工具描述。 */
export async function runMemoryRecall(args = {}, { cfg = {} } = {}) {
  const dir = coreDir(cfg)
  const root = dataRoot(cfg)
  if (!fs.existsSync(path.join(dir, 'store.js'))) throw new Error('开源核星不可用：找不到 store.js')
  if (!fs.existsSync(path.join(dir, 'recall.js'))) throw new Error('开源核星不可用：找不到 recall.js')
  const { Store } = require(path.join(dir, 'store.js'))
  const { recall } = require(path.join(dir, 'recall.js'))
  const store = new Store(root)
  const session = String(args.session || cfg.sessionId || 'xingshu')
  const r = recall(store, {
    session,
    mode: args.mode || 'around',
    around: args.around,
    after: args.after,
    before: args.before,
    afterN: args.afterN,
    limit: args.limit,
    dateFrom: args.from || '',
    dateTo: args.to || '',
  })
  if (!r?.ok) throw new Error(r?.error || 'memory_recall 失败')
  return {
    text: r.text || (r.note || '这一段没有记录。'),
    data: r,
  }
}