// faces.js — QQ 表情解析
//
// 两种写法都支持：
//   [face:14] / [face:微笑]  → OneBot 原生 face 段
//   直接打 Unicode 表情（😊）→ 留在文本里，QQ 也认
//
// 未知名字不猜：留在原文里并给 warning，让用户看见。
export const FACES = {
  3: '发呆', 4: '得意', 5: '流泪', 6: '害羞', 9: '大哭', 12: '调皮', 13: '呲牙',
  14: '微笑', 15: '难过', 16: '酷', 20: '偷笑', 22: '白眼', 32: '疑问', 34: '晕',
  39: '再见', 40: '擦汗', 41: '抠鼻', 42: '鼓掌', 44: '坏笑', 49: '委屈',
  50: '快哭了', 52: '亲亲', 54: '可怜', 56: '西瓜', 60: '咖啡', 63: '玫瑰',
  66: '爱心', 75: '月亮', 76: '太阳', 77: '礼物', 78: '拥抱', 79: '强',
  82: '胜利', 83: '抱拳', 87: '爱你', 89: 'OK', 91: '飞吻', 99: '挥手',
}

const LABEL_TO_ID = Object.fromEntries(Object.entries(FACES).map(([id, label]) => [label, Number(id)]))

/** 给模型看的提示：只列常用。 */
export function faceHint() {
  const common = [14, 20, 12, 13, 6, 9, 42, 52, 66, 63]
  return '可用表情：' + common.map((id) => `[face:${id}]${FACES[id]}`).join(' ')
}

/**
 * 解析文本里的 [face:...]。
 * @returns {{ text: string, faces: Array<{id:number,label:string}>, warnings: string[] }}
 */
export function parseFaces(input) {
  const src = String(input ?? '')
  const faces = []
  const warnings = []
  let text = ''
  let last = 0
  const re = /\[face:([^\]]+)\]/g
  let m
  while ((m = re.exec(src))) {
    text += src.slice(last, m.index)
    const raw = String(m[1] || '').trim()
    let id = null
    if (/^\d+$/.test(raw)) id = Number(raw)
    else if (LABEL_TO_ID[raw] !== undefined) id = LABEL_TO_ID[raw]
    if (id === null || !FACES[id]) {
      warnings.push('未知表情：' + raw)
      text += m[0]
    } else {
      faces.push({ id, label: FACES[id] })
    }
    last = m.index + m[0].length
  }
  text += src.slice(last)
  return { text, faces, warnings }
}

/** 转 OneBot 11 消息段；文本里的 Unicode 表情原样保留。 */
export function toSegments(input) {
  const src = String(input ?? '')
  const out = []
  let last = 0
  const re = /\[face:([^\]]+)\]/g
  let m
  const pushText = (s) => { if (s) out.push({ type: 'text', data: { text: s } }) }
  while ((m = re.exec(src))) {
    pushText(src.slice(last, m.index))
    const raw = String(m[1] || '').trim()
    const id = /^\d+$/.test(raw) ? Number(raw) : LABEL_TO_ID[raw]
    if (id !== undefined && FACES[id]) out.push({ type: 'face', data: { id: String(id) } })
    else pushText(m[0])
    last = m.index + m[0].length
  }
  pushText(src.slice(last))
  return out
}