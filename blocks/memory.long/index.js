// memory.long — 一个记忆库：读是被叫（recall），写是被推（handler）
//
// 两种后端：
//   backend: 'local'（默认）→ memory/mem.jsonl，开箱即用
//   backend: 'core'        → 接核星（星核引擎 HTTP）：读 /recall，写 /ingest
//
// 拼装在组装时会主动调用 recall(query, cfg, ctx) 来取资料；
// 回答到了，runtime 调 handler 把这一轮写回库。
import { search, append } from '../../src/memstore.js'
import { coreRecall, coreRemember } from '../../src/core-client.js'
import { hexingRecall, hexingRemember, hexingIndex, hexingHeartText } from '../../src/hexing.js'

const backend = (cfg) => String(cfg?.backend || 'local').toLowerCase()
const isCore = (cfg) => backend(cfg) === 'core'      // 私有星核引擎（HTTP）
const isHexing = (cfg) => backend(cfg) === 'hexing'  // 开源核星（同进程）

/** 给拼装调用：返回资料文本。顺手记下本轮提问，供之后的写入配对。 */
export async function recall(query, cfg = {}, ctx) {
  const q = String(query ?? '')
  const channel = String(ctx?.state?.shared?.get('qq.channelType') || '')
  if (channel === 'group' && cfg.groupPrivateMemory !== true) return ''
  if (ctx?.state?.shared) ctx.state.shared.set('memory.pendingUser', q)

  if (isHexing(cfg)) {
    const r = await hexingRecall(cfg, q, { limit: Number(cfg.topK) || 3 })
    const lines = r.hits.map((h) => `- ${String(h.at).slice(0, 16)}｜${h.speaker}：${h.text}`)

    // 今天的心路跟着资料一起进 material（不是常驻位）：日记关着时这里返回空串。
    // 想彻底不带，把 memory.long 的配置写成 heart:false。
    if (cfg.heart !== false) {
      const heart = hexingHeartText(cfg, { maxChars: Number(cfg.heartChars) || 1200 })
      if (heart) lines.push('', '【今天的心路】', heart)
    }
    return lines.join('\n')
  }

  if (isCore(cfg)) {
    const hits = await coreRecall(cfg, q, { limit: Number(cfg.topK) || 3 })
    return hits
      .map((h) => `- ${h.block}/${h.anchor}｜${h.text}`)
      .join('\n')
  }

  const hits = search(
    { root: cfg.root, store: cfg.store },
    q,
    { topK: Number(cfg.topK) || 3, maxChars: Number(cfg.maxChars) || 1200 },
  )
  return hits
    .map((h) => `- ${String(h.at).slice(0, 10)}｜${String(h.text).replace(/\s*\n\s*/g, ' / ')}`)
    .join('\n')
}

/** 回答到了：把这一轮写回库 */
export async function handler(input, ctx) {
  const answer = typeof input === 'string' ? input : String(input?.answer ?? '')
  if (!answer.trim()) {
    ctx.fail(new Error('没有回答可存'))
    return
  }

  const user = String(ctx.state.shared.get('memory.pendingUser') ?? '')
  const cfg = ctx.config
  const channel = String(ctx.state.shared.get('qq.channelType') || '')

  if (channel === 'group' && cfg.groupPrivateMemory !== true) {
    ctx.emit('saved', { skipped: 'group-private-memory' })
    return
  }

  try {
    if (isHexing(cfg)) {
      const r = hexingRemember(cfg, { user, answer })
      if (!r?.ok) {
        const errs = (r?.errors ?? []).map((e) => e?.message || e?.code || String(e))
        throw new Error('核星写入被拒：' + errs.join('；'))
      }
      ctx.emit('saved', { backend: 'hexing', added: r.added, skipped: r.skipped })
      return
    }

    if (isCore(cfg)) {
      const block = cfg.writeBlock || '插曲'
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
      const anchor = '星枢 ' + stamp
      await coreRemember(cfg, { block, anchor, content: `[我] ${user}\n[它] ${answer}` })
      ctx.emit('saved', { backend: 'core', block, anchor })
      return
    }

    const MAX = Number(cfg.maxChars) || 4000
    let text = `[我] ${user}\n[它] ${answer}`
    if (text.length > MAX) text = text.slice(0, MAX) + '…（截断）'
    const rec = append({ root: cfg.root, store: cfg.store }, { kind: 'turn', text })
    ctx.emit('saved', { backend: 'local', id: rec.id, at: rec.at, chars: rec.text.length })
  } catch (e) {
    ctx.fail(e)
  }
}
/** 给拼装调用：索引（一行一条链）。只有开源核星后端能提供。 */
export function index(cfg = {}, ctx) {
  const channel = String(ctx?.state?.shared?.get('qq.channelType') || '')
  if (channel === 'group' && cfg.groupPrivateMemory !== true) return []
  if (isHexing(cfg)) return hexingIndex(cfg)
  return []
}
