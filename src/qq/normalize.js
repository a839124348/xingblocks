// normalize.js — OneBot 11 事件归一化
//
// 只认三类：
//   owner 私聊       → private
//   群 @ 机器人      → group（群里没 @ 的一律不理）
//   其他             → null
//
// 群聊只保留必要的 channel/user/group/text，不把整条原始事件往下传。
export function textOfMessage(message) {
  if (message == null) return ''
  if (typeof message === 'string') {
    // CQ 码字符串：face 转成 [face:id]，at 保留文字，其余去掉
    return message
      .replace(/\[CQ:face,id=(\d+)\]/g, '[face:$1]')
      .replace(/\[CQ:at,qq=([^,\]]+)(?:,name=([^\]]+))?\]/g, (_m, qq, name) => '@' + (name || qq) + ' ')
      .replace(/\[CQ:image,[^\]]*\]/g, '[图片]')
      .replace(/\[CQ:[^\]]+\]/g, '')
  }
  if (!Array.isArray(message)) return ''
  const parts = []
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue
    const type = String(seg.type || '')
    const data = seg.data || {}
    if (type === 'text') parts.push(String(data.text || ''))
    else if (type === 'face') parts.push('[face:' + String(data.id || '') + ']')
    else if (type === 'at') parts.push('@' + String(data.name || data.qq || '') + ' ')
    else if (type === 'image') parts.push('[图片]')
    else if (type === 'reply') continue
  }
  return parts.join('')
}

/** 群里必须 @ 机器人；顺便把 @ 段从文本里去掉。 */
export function extractGroupText(message, selfId) {
  if (typeof message === 'string') {
    const hasAt = new RegExp('\\[CQ:at,qq=' + String(selfId) + '(?:,[^\\]]*)?\\]').test(message)
    if (!hasAt) return { text: '', mentioned: false }
    const text = message
      .replace(new RegExp('\\[CQ:at,qq=' + String(selfId) + '(?:,[^\\]]*)?\\]', 'g'), '')
      .replace(/\[CQ:face,id=(\d+)\]/g, '[face:$1]')
      .replace(/\[CQ:image,[^\]]*\]/g, '[图片]')
      .replace(/\[CQ:[^\]]+\]/g, '')
      .trim()
    return { text, mentioned: true }
  }
  if (!Array.isArray(message)) return { text: '', mentioned: false }
  let mentioned = false
  const parts = []
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue
    const type = String(seg.type || '')
    const data = seg.data || {}
    if (type === 'at') {
      if (String(data.qq) === String(selfId)) mentioned = true
      else parts.push('@' + String(data.name || data.qq || '') + ' ')
    } else if (type === 'text') parts.push(String(data.text || ''))
    else if (type === 'face') parts.push('[face:' + String(data.id || '') + ']')
    else if (type === 'image') parts.push('[图片]')
  }
  return { text: parts.join('').trim(), mentioned }
}

/**
 * 群聊上下文里给每条发言加“谁说的”。
 * 昵称可能重名，所以带 QQ 号；模型只靠这一行区分群友。
 */
export function formatGroupText({ senderName = '', userId = '', text = '' } = {}) {
  const name = String(senderName || '').trim()
  const uid = String(userId || '').trim()
  const who = name && uid ? name + '(' + uid + ')' : (name || ('QQ' + uid))
  return who + '：' + String(text || '').trim()
}

/**
 * @param {object} event OneBot 11 事件
 * @param {object} opt { ownerId, groups, selfId }
 * @returns {null | { channelType, channelKey, userId, senderName, groupId, text }}
 */
export function normalizeEvent(event, opt = {}) {
  if (!event || event.post_type !== 'message' || event.message_type === 'message_sent') return null
  const selfId = String(opt.selfId || event.self_id || '')
  const ownerId = String(opt.ownerId || '')
  const groups = Array.isArray(opt.groups) ? opt.groups.map(String) : []
  const sender = event.sender || {}
  const senderName = String(sender.card || sender.nickname || '').trim()

  if (event.message_type === 'private') {
    const uid = String(event.user_id || '')
    if (!ownerId || uid !== ownerId) return null
    const text = textOfMessage(event.message).trim()
    if (!text) return null
    return { channelType: 'private', channelKey: 'private:' + uid, userId: uid, senderName, groupId: '', messageId: String(event.message_id || ''), text }
  }

  if (event.message_type === 'group') {
    const gid = String(event.group_id || '')
    if (groups.length && !groups.includes(gid)) return null
    const { text, mentioned } = extractGroupText(event.message, selfId)
    if (!mentioned || !text) return null
    return {
      channelType: 'group',
      channelKey: 'group:' + gid,
      userId: String(event.user_id || ''),
      senderName,
      groupId: gid,
      messageId: String(event.message_id || ''),
      text,
    }
  }

  return null
}