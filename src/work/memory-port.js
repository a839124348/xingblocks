// memory-port.js — 记忆模块对工作会话/归档暴露的唯一端口
//
// 读写都从这里走：工作会话只读链网；Archive 接受候选后通过 writeAcceptedChainNodes
// 写链。以后换实现（DSH 插件/自建）只改这一层。
import path from 'node:path'
import { createRequire } from 'node:module'
import { coreDir, dataRoot } from '../hexing.js'
import { formatRawRef } from './raw-ref.js'

const require = createRequire(import.meta.url)
const ROOTS = new Set(['身份', '项目', '学习', '关系', '避坑', '存储', '想法', '日常', '约定链'])

export { CHAIN_SEARCH_TOOL, MEMORY_RECALL_TOOL, runChainSearch, runMemoryRecall } from '../agent/memory-tools.js'
export {
  memoryOverview,
  memorySearch,
  memoryChain,
  memoryRaw,
  memoryHeart,
} from '../memory.js'

export function createChainStore() {
  const dir = coreDir()
  const { ChainStore } = require(path.join(dir, 'chain.js'))
  return new ChainStore(dataRoot())
}

function normalizeChain(store, raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (ROOTS.has(s)) return s
  const noChain = s.replace(/链$/, '')
  if (ROOTS.has(noChain)) return noChain
  if (store.get(s)) return s
  if (/^项目链[-_].{1,80}$/.test(s)) return s
  return ''
}

function nodeText(n) {
  const lines = [String(n.title || n.goal || '').trim()]
  if (n.state) lines.push('状态：' + String(n.state))
  for (const d of n.decisions || []) {
    const extra = [
      d.why ? '原因：' + d.why : '',
      Array.isArray(d.rejected) && d.rejected.length ? '否掉：' + d.rejected.join('、') : '',
    ].filter(Boolean).join('；')
    lines.push('决策：' + d.d + (extra ? '（' + extra + '）' : ''))
  }
  return lines.filter(Boolean).join('\n')
}

/** 把 accepted 候选里的链节点写进核星；返回统计，不碰规则/档案。 */
export function writeAcceptedChainNodes({ store, nodes = [], itemId = '', projectDir = '' } = {}) {
  const out = {
    writtenNodes: 0,
    mergedNodes: 0,
    skippedNodes: 0,
    headerChains: [],
    warnings: [],
    errors: [],
  }
  const list = Array.isArray(nodes) ? nodes : []
  if (!list.length) return out
  let s = store
  if (!s) {
    try { s = createChainStore() } catch (e) {
      out.errors.push('核星链网不可用：' + e.message)
      return out
    }
  }

  const headerChains = new Set()
  for (const n of list) {
    const name = normalizeChain(s, n.chain || n.chainName || '')
    if (!name) {
      out.skippedNodes += 1
      out.warnings.push('链名不是默认根或已有链，跳过：' + (n.chain || n.title || n.goal || ''))
      continue
    }
    const text = nodeText(n)
    if (!text) { out.skippedNodes += 1; continue }
    const cur = s.get(name)
    if (!cur) {
      const parent = name.startsWith('项目链') ? '项目' : '核星'
      const c = s.create(name, parent, '')
      if (!c?.ok) { out.errors.push('建链失败：' + name + ' · ' + (c?.error || '')); continue }
    }
    const chain = s.get(name)
    const rawRefs = Array.isArray(n.rawRefs) ? n.rawRefs : []
    const raw = rawRefs.length
      ? rawRefs.map(formatRawRef).filter(Boolean)
      : (Array.isArray(n.rawIds) ? n.rawIds.filter(Boolean).map(String) : [])
    const node = {
      who: '',
      type: n.outcome === 'active' ? 'state' : 'event',
      text,
      source: ('refine:' + itemId + (raw.length ? ' raw=' + raw.join(',') : '')).slice(0, 120),
      refs: raw,
      ...(projectDir ? { projectDir: path.resolve(projectDir) } : {}),
    }
    const byDay = name === '日常' || name.startsWith('项目链')
    if (byDay && typeof s.upsertDay === 'function') {
      let r
      try {
        r = s.upsertDay(name, node)
      } catch (e) {
        out.errors.push('按天写链失败：' + name + ' · ' + (e.message || String(e)))
        continue
      }
      if (!r?.ok) { out.errors.push('按天写链失败：' + name + ' · ' + (r?.error || '')); continue }
      if (r.merged) {
        if (r.refsChanged || !r.skipped) out.mergedNodes += 1
        else {
          out.skippedNodes += 1
          out.warnings.push('当天已有同一要点，跳过：' + name + ' · ' + n.title)
        }
      } else {
        out.writtenNodes += 1
      }
      if (r.needHeader || r.needRefresh) headerChains.add(name)
      continue
    }
    const dup = (chain?.nodes || []).some((x) => String(x.text || '').startsWith(text.split('\n')[0]))
    if (dup) {
      out.skippedNodes += 1
      out.warnings.push('链里已有同名节点，跳过：' + name + ' · ' + n.title)
      continue
    }
    const r = s.append(name, node)
    if (!r?.ok) { out.errors.push('写链失败：' + name + ' · ' + (r?.error || '')); continue }
    out.writtenNodes += 1
    if (r.needHeader || r.needRefresh) headerChains.add(name)
  }
  out.headerChains = [...headerChains]
  return out
}

export function writeChainHeader(store, name, header, opts = {}) {
  return store.setHeader(name, header, opts)
}