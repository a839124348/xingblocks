// memory.heart — 心路历程（日记）的工具积木
//
// 一次调用一个 op（write / read / search / state），和 canvas.ops 一样由
// agent.tool 按配置调用。它不画在画布上，也没有数据端口——它是「能力」，不是流水线一站。
//
// 三条硬规矩：
//   1. 写只在用户打开日记之后才允许；模型没有开关权限
//   2. 一条 ≤150 字，写具体那一刻；没东西写就不写
//   3. 数据只在本机 data/heart/，不进检索、不外传
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const require = createRequire(import.meta.url)
const MAX_TEXT = 150
let cache = { key: '', heart: null }

function cfgOf(ctx) {
  return ctx?.config ?? {}
}

function coreDir(cfg) {
  return path.resolve(process.env.HEXING_CORE || cfg.hexingCore || path.join(ROOT, '..', 'AI-SF-14-开源记忆系统-MVP', 'src'))
}

function dataRoot(cfg) {
  // heartData 优先，其次 hexingData，最后默认 data/hexing
  return path.resolve(process.env.HEXING_DATA || cfg.heartData || cfg.hexingData || path.join(ROOT, 'data', 'hexing'))
}

function heartOf(ctx) {
  const cfg = cfgOf(ctx)
  const dir = coreDir(cfg)
  const root = dataRoot(cfg)
  const key = dir + '|' + root
  if (cache.key === key) return cache.heart
  if (!fs.existsSync(path.join(dir, 'heart.js'))) {
    throw new Error('找不到开源核星的内核：' + dir + '（用 HEXING_CORE 指到它的 src 目录）')
  }
  const { Heart } = require(path.join(dir, 'heart.js'))
  cache = { key, heart: new Heart(root) }
  return cache.heart
}

function today() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export async function run(args, ctx) {
  const op = String(args?.__op ?? args?.op ?? 'state')
  try {
    const heart = heartOf(ctx)

    if (op === 'state') {
      const st = heart.state()
      const days = heart.days()
      return {
        ok: true,
        ...st,
        today: heart.statsOf(),
        totalDays: days.length,
        days: days.slice(0, 30),
      }
    }

    if (op === 'write') {
      const st = heart.state()
      if (!st.enabled) {
        return { error: '日记没开。开不开由用户决定：请让用户在「记忆总览 → 心路」里打开，模型不要自己开。' }
      }
      const text = String(args?.text ?? '').trim()
      if (!text) return { error: '缺 text' }
      if (text.length > MAX_TEXT) {
        return { error: `一条心路最多 ${MAX_TEXT} 字，写短一点（现在是 ${text.length} 字）` }
      }
      const r = heart.append(
        { t: args?.t, text, tags: args?.tags, cid: args?.cid },
        { by: 'model' },
      )
      if (!r?.ok) return { error: r?.error || '写入被拒' }
      return {
        ok: true,
        date: r.date,
        kept: r.kept,
        ...(r.skipped ? { note: '这条和已有的重复，没有重复写' } : {}),
        ...(r.warning ? { warning: r.warning } : {}),
      }
    }

    if (op === 'read') {
      const date = String(args?.date || '').slice(0, 10) || today()
      const list = heart.entriesFor(date)
      return {
        ok: true,
        date,
        count: list.length,
        entries: list.slice(-50).map((r) => ({
          t: String(r.t || ''),
          text: String(r.text || ''),
          ...(Array.isArray(r.tags) && r.tags.length ? { tags: r.tags } : {}),
        })),
      }
    }

    if (op === 'search') {
      const r = heart.search({
        q: args?.q,
        tag: args?.tag,
        from: args?.from,
        to: args?.to,
        limit: args?.limit,
      })
      return { ok: true, ...r, hits: (r.hits ?? []).slice(0, 20) }
    }

    return { error: '没有这个动作：' + op + '（只有 write / read / search / state）' }
  } catch (e) {
    return { error: e.message }
  }
}