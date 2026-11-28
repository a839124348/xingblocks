// stickers.js — 用户图片表情库
//
// 用户导入图片并命名；模型只看到名字/标签，回复里写 [sticker:名字]；
// 桥把标记换成 OneBot image 段发出去。
//
// 安全：只收 png/jpg/gif/webp，单张 ≤2MB，文件名由库生成，不允许路径。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { FACES } from './faces.js'

export const MAX_BYTES = 2 * 1024 * 1024
const EXT_OK = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
const MAGIC = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpg: [0xff, 0xd8, 0xff],
  gif: [0x47, 0x49, 0x46, 0x38],
  webp: [0x52, 0x49, 0x46, 0x46],
}

function nowIso() { return new Date().toISOString() }

function atomicJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

export function emptyLibrary() {
  return { version: 1, updatedAt: nowIso(), items: [] }
}

export function loadLibrary(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { version: 1, updatedAt: String(j.updatedAt || ''), items: Array.isArray(j.items) ? j.items : [] }
  } catch {
    return emptyLibrary()
  }
}

export function saveLibrary(file, lib) {
  lib.updatedAt = nowIso()
  atomicJson(file, lib)
  return lib
}

function sniff(buf, ext) {
  const m = MAGIC[ext === 'jpeg' ? 'jpg' : ext]
  if (!m) return false
  return m.every((b, i) => buf[i] === b)
}

export function addSticker(lib, { dir, filename, data, name, tags = [], desc = '' } = {}) {
  const n = String(name || '').trim()
  if (!n) throw new Error('表情缺名字')
  if (lib.items.some((x) => x.name === n)) throw new Error('表情名字已存在：' + n)
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'base64')
  if (!buf.length) throw new Error('图片为空')
  if (buf.length > MAX_BYTES) throw new Error('图片超过 2MB')
  const ext = String(path.extname(String(filename || '')).slice(1).toLowerCase() || 'png')
  if (!EXT_OK.has(ext)) throw new Error('只收 png/jpg/gif/webp')
  if (!sniff(buf, ext)) throw new Error('文件内容不像 ' + ext + ' 图片')

  fs.mkdirSync(dir, { recursive: true })
  const id = 's-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
  const stored = id + '.' + (ext === 'jpeg' ? 'jpg' : ext)
  fs.writeFileSync(path.join(dir, stored), buf)
  const item = {
    id,
    name: n,
    file: stored,
    tags: (Array.isArray(tags) ? tags : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 12),
    desc: String(desc || '').trim().slice(0, 80),
    enabled: true,
    bytes: buf.length,
    addedAt: nowIso(),
  }
  lib.items.push(item)
  return { lib, item }
}

export function removeSticker(lib, id, { dir } = {}) {
  const i = lib.items.findIndex((x) => x.id === id)
  if (i < 0) throw new Error('没有这个表情：' + id)
  const [item] = lib.items.splice(i, 1)
  if (dir && item.file) {
    try { fs.unlinkSync(path.join(dir, item.file)) } catch { /* 文件不在就算了 */ }
  }
  return { lib, item }
}

export function findSticker(lib, name) {
  const q = String(name || '').trim().toLowerCase()
  if (!q) return null
  return (lib.items || []).find((x) => x.enabled !== false && (
    String(x.name).toLowerCase() === q ||
    String(x.id).toLowerCase() === q
  )) || null
}

/** 给模型看的名字/标签清单；太多就截断。 */
export function stickerHint(lib, { limit = 30 } = {}) {
  const items = (lib.items || []).filter((x) => x.enabled !== false)
  if (!items.length) return ''
  const lines = items.slice(0, limit).map((x) => {
    const extra = [x.tags?.length ? x.tags.join('/') : '', x.desc || ''].filter(Boolean).join('；')
    return `[sticker:${x.name}]` + (extra ? '（' + extra + '）' : '')
  })
  const more = items.length > limit ? `\n……还有 ${items.length - limit} 个，按名字优先用上面这些。` : ''
  return '可用图片表情（回复里写 [sticker:名字] 就会发图）：\n' + lines.join('\n') + more
}

function imageSegment(file) {
  const abs = path.resolve(file).replace(/\\/g, '/')
  return { type: 'image', data: { file: 'file:///' + abs } }
}

/**
 * 把回复文本拆成 OneBot 段：文本 / face / image(sticker)。
 * 未知名字留在原文并给 warning，不猜。
 */
export function buildOutgoing(input, { lib, dir } = {}) {
  const src = String(input ?? '')
  const out = []
  const warnings = []
  let text = ''
  let last = 0
  const re = /\[(face|sticker):([^\]]+)\]/g
  let m
  const flush = () => { if (text) { out.push({ type: 'text', data: { text } }); text = '' } }
  while ((m = re.exec(src))) {
    text += src.slice(last, m.index)
    const kind = m[1]
    const raw = String(m[2] || '').trim()
    if (kind === 'face') {
      const id = /^\d+$/.test(raw) ? Number(raw) : null
      if (id !== null && FACES[id]) { flush(); out.push({ type: 'face', data: { id: String(id) } }) }
      else { warnings.push('未知表情：' + raw); text += m[0] }
    } else {
      const item = findSticker(lib, raw)
      if (item) {
        flush()
        out.push(imageSegment(path.join(dir || '', item.file)))
      } else {
        warnings.push('未知图片表情：' + raw)
        text += m[0]
      }
    }
    last = m.index + m[0].length
  }
  text += src.slice(last)
  flush()
  return { segments: out, warnings }
}