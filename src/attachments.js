// attachments.js — 聊天附件（图片/文本文件）归一化
//
// 图片走 OpenAI vision 的 image_url content part；文本文件并进最后一条 user 文本。
// 不支持的文件类型明确拒绝，避免把二进制塞进上下文。
const MAX_ATTACHMENTS = 4
const MAX_BYTES = 8 * 1024 * 1024
const MAX_TEXT = 30000

export function normalizeAttachments(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const a of list.slice(0, MAX_ATTACHMENTS)) {
    if (!a || typeof a !== 'object') continue
    const name = String(a.name || '附件').slice(0, 200)
    const type = String(a.type || '')
    if (type.startsWith('image/')) {
      const dataUrl = String(a.dataUrl || '')
      if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) throw new Error('图片附件格式不合法：' + name)
      const bytes = Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4)
      if (bytes > MAX_BYTES) throw new Error('图片太大（最多 8MB）：' + name)
      out.push({ kind: 'image', name, type, dataUrl })
    } else if (type.startsWith('text/') || /\.(txt|md|json|js|ts|css|html|xml|ya?ml|csv|log)$/i.test(name)) {
      const text = String(a.text || '').slice(0, MAX_TEXT)
      if (!text) continue
      out.push({ kind: 'text', name, type, text })
    } else {
      throw new Error('只支持图片和文本文件：' + name)
    }
  }
  return out
}

export function attachmentSummary(atts = []) {
  return atts.map((a) => (a.kind === 'image' ? '[图片：' + a.name + ']' : '[文件：' + a.name + ']')).join(' ')
}

export function textWithAttachments(text, atts = []) {
  let s = String(text || '')
  for (const a of atts) {
    if (a.kind !== 'text') continue
    s += '\n\n【附件：' + a.name + '】\n' + a.text
  }
  return s
}

/** 把图片附加到最后一条 user 消息；返回新数组，不改原消息。 */
export function applyAttachments(messages, atts = []) {
  const images = atts.filter((a) => a.kind === 'image')
  if (!images.length || !Array.isArray(messages) || !messages.length) return messages
  const out = messages.slice()
  const last = { ...out[out.length - 1] }
  if (last.role !== 'user') return messages
  const text = typeof last.content === 'string' ? last.content : ''
  last.content = [
    { type: 'text', text },
    ...images.map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl } })),
  ]
  out[out.length - 1] = last
  return out
}

/** 估算 content（string 或 content parts）的 token。图片按 800 粗估。 */
export function contentTokens(content) {
  if (typeof content === 'string') {
    let cjk = 0
    for (const ch of content) if (ch.codePointAt(0) >= 0x2e80) cjk++
    return cjk + Math.ceil((content.length - cjk) / 3.5)
  }
  if (!Array.isArray(content)) return 0
  let n = 0
  for (const p of content) {
    if (p?.type === 'text') n += String(p.text || '').length
    else if (p?.type === 'image_url') n += 800
  }
  return n
}