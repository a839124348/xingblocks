// ui/background.js — 主题的会话背景图（独立数据层）
//
// 图片放 data/ui/backgrounds/，映射放 data/ui/theme-backgrounds.json。
// 只影响会话页（主会话），不改主题 JSON 本身；data/ 不进仓库。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const MAX_BYTES = 5 * 1024 * 1024
const EXT_OK = new Set(['png', 'jpg', 'jpeg', 'webp'])
const MAGIC = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpg: [0xff, 0xd8, 0xff],
  webp: [0x52, 0x49, 0x46, 0x46],
}

function atomicJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

function clamp(n, min, max, def) {
  const x = Number(n)
  if (!Number.isFinite(x)) return def
  return Math.min(max, Math.max(min, x))
}

function sniff(buf, ext) {
  const m = MAGIC[ext === 'jpeg' ? 'jpg' : ext]
  if (!m) return false
  return m.every((b, i) => buf[i] === b)
}

export function mimeOf(file) {
  const ext = path.extname(String(file || '')).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.webp') return 'image/webp'
  return 'image/jpeg'
}

export class BackgroundStore {
  constructor({ root, dirName = 'ui' } = {}) {
    if (!root) throw new Error('BackgroundStore 需要 root')
    this.dir = path.join(root, 'data', dirName)
    this.file = path.join(this.dir, 'theme-backgrounds.json')
    this.imagesDir = path.join(this.dir, 'backgrounds')
  }

  _read() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      return { version: 1, updatedAt: String(j.updatedAt || ''), items: j?.items && typeof j.items === 'object' ? j.items : {} }
    } catch {
      return { version: 1, updatedAt: '', items: {} }
    }
  }

  _write(data) {
    data.updatedAt = new Date().toISOString()
    atomicJson(this.file, data)
    return data
  }

  get(theme) {
    return this._read().items[String(theme || 'default')] || null
  }

  public(theme) {
    const item = this.get(theme)
    if (!item?.file) return null
    return {
      url: '/api/ui/background/file?theme=' + encodeURIComponent(String(theme || 'default')),
      opacity: clamp(item.opacity, 0.05, 0.8, 0.32),
      dim: clamp(item.dim, 0, 0.9, 0.5),
      blur: clamp(item.blur, 0, 20, 0),
      updatedAt: item.updatedAt || '',
    }
  }

  filePath(theme) {
    const item = this.get(theme)
    if (!item?.file) return ''
    return path.join(this.imagesDir, path.basename(String(item.file)))
  }

  set(theme, { filename, data, opacity = 0.32, dim = 0.5, blur = 0 } = {}) {
    const id = String(theme || 'default').trim() || 'default'
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'base64')
    if (!buf.length) throw new Error('背景图为空')
    if (buf.length > MAX_BYTES) throw new Error('背景图超过 5MB')
    const ext = String(path.extname(String(filename || '')).slice(1).toLowerCase() || 'jpg')
    if (!EXT_OK.has(ext)) throw new Error('只收 png/jpg/webp 背景图')
    if (!sniff(buf, ext)) throw new Error('文件内容不像 ' + ext + ' 图片')

    fs.mkdirSync(this.imagesDir, { recursive: true })
    const dataJson = this._read()
    const old = dataJson.items[id]
    if (old?.file) {
      try { fs.unlinkSync(path.join(this.imagesDir, path.basename(old.file))) } catch { /* 旧图不在就算了 */ }
    }
    const safeTheme = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
    const stored = 'bg-' + safeTheme + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex') + '.' + (ext === 'jpeg' ? 'jpg' : ext)
    fs.writeFileSync(path.join(this.imagesDir, stored), buf)
    dataJson.items[id] = {
      file: stored,
      opacity: clamp(opacity, 0.05, 0.8, 0.32),
      dim: clamp(dim, 0, 0.9, 0.5),
      blur: clamp(blur, 0, 20, 0),
      updatedAt: new Date().toISOString(),
    }
    this._write(dataJson)
    return this.public(id)
  }

  remove(theme) {
    const id = String(theme || 'default')
    const dataJson = this._read()
    const old = dataJson.items[id]
    if (old?.file) {
      try { fs.unlinkSync(path.join(this.imagesDir, path.basename(old.file))) } catch { /* ignore */ }
    }
    delete dataJson.items[id]
    this._write(dataJson)
    return true
  }

  update(theme, { opacity, dim, blur } = {}) {
    const id = String(theme || 'default')
    const dataJson = this._read()
    const item = dataJson.items[id]
    if (!item) throw new Error('这个主题还没有背景图')
    if (opacity != null) item.opacity = clamp(opacity, 0.05, 0.8, item.opacity ?? 0.32)
    if (dim != null) item.dim = clamp(dim, 0, 0.9, item.dim ?? 0.5)
    if (blur != null) item.blur = clamp(blur, 0, 20, item.blur ?? 0)
    item.updatedAt = new Date().toISOString()
    this._write(dataJson)
    return this.public(id)
  }
}