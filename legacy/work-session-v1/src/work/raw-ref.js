// raw-ref.js — 跨模块原文引用
//
// 链节点/检查点/收件箱只存引用，不存原文。引用必须带来源，避免工作会话的
// t-xxx 和主会话的 m-xxx 撞 id。落盘统一用短字符串：
//   work:<encodeURIComponent(projectId)>:<encodeURIComponent(turnId)>
//   main::<encodeURIComponent(turnId)>
// 旧数据里的裸 t-xxx 仍按 work 引用兼容读取。
const SOURCES = new Set(['work', 'main'])

export function makeRawRef({ source = 'work', id = '', projectId = '', at = '' } = {}) {
  const s = SOURCES.has(source) ? source : 'work'
  return {
    source: s,
    id: String(id || ''),
    ...(s === 'work' && projectId ? { projectId: String(projectId) } : {}),
    ...(at ? { at: String(at) } : {}),
  }
}

export function formatRawRef(ref) {
  const r = ref && typeof ref === 'object' ? makeRawRef(ref) : parseRawRef(ref)
  if (!r.id) return ''
  if (r.source === 'main') return 'main::' + encodeURIComponent(r.id)
  return 'work:' + encodeURIComponent(r.projectId || '') + ':' + encodeURIComponent(r.id)
}

export function parseRawRef(value, { source = 'work', projectId = '' } = {}) {
  if (value && typeof value === 'object') {
    return makeRawRef({
      source: value.source,
      id: value.id,
      projectId: value.projectId || projectId,
      at: value.at,
    })
  }
  const s = String(value || '').trim()
  const m = /^(work|main):([^:]*):(.+)$/.exec(s)
  if (m) {
    return makeRawRef({
      source: m[1],
      projectId: decodeURIComponent(m[2] || ''),
      id: decodeURIComponent(m[3] || ''),
    })
  }
  return makeRawRef({ source, projectId, id: s })
}

export function normalizeRawRefs(list, defaults = {}) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    const r = parseRawRef(item, defaults)
    if (!r.id) continue
    const key = formatRawRef(r)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
    if (out.length >= 500) break
  }
  return out
}