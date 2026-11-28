import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeEvent, textOfMessage, extractGroupText, formatGroupText } from '../src/qq/normalize.js'

test('QQ 归一化：只收 owner 私聊', () => {
  const base = { post_type: 'message', message_type: 'private', self_id: 999, user_id: 123, sender: { nickname: '小明' } }
  assert.equal(normalizeEvent({ ...base, message: '你好' }, { ownerId: '456' }), null)
  const r = normalizeEvent({ ...base, message: '你好' }, { ownerId: '123' })
  assert.equal(r.channelType, 'private')
  assert.equal(r.channelKey, 'private:123')
  assert.equal(r.senderName, '小明')
  assert.equal(r.text, '你好')
})

test('QQ 归一化：群聊必须 @ 机器人，且群在白名单里', () => {
  const event = {
    post_type: 'message',
    message_type: 'group',
    self_id: 999,
    group_id: 777,
    user_id: 123,
    sender: { card: '群名片', nickname: '昵称' },
    message: [
      { type: 'at', data: { qq: '999', name: '星绪' } },
      { type: 'text', data: { text: ' 在吗' } },
      { type: 'face', data: { id: '14' } },
    ],
  }
  assert.equal(normalizeEvent(event, { groups: [] }).channelType, 'group')
  assert.equal(normalizeEvent(event, { groups: ['888'] }), null, '不在白名单的群不理')

  const noAt = { ...event, message: [{ type: 'text', data: { text: '在吗' } }] }
  assert.equal(normalizeEvent(noAt, { groups: ['777'] }), null, '没 @ 不理')

  const r = normalizeEvent(event, { groups: ['777'] })
  assert.equal(r.channelKey, 'group:777')
  assert.equal(r.senderName, '群名片')
  assert.equal(r.text, '在吗[face:14]')
  assert.equal(formatGroupText(r), '群名片(123)：在吗[face:14]')
})

test('QQ 归一化：CQ 码字符串也能拆', () => {
  assert.equal(textOfMessage('[CQ:face,id=14]好[CQ:image,file=a.jpg]'), '[face:14]好[图片]')
  const g = extractGroupText('[CQ:at,qq=999] 你好', '999')
  assert.equal(g.mentioned, true)
  assert.equal(g.text, '你好')
  assert.equal(extractGroupText('没 @', '999').mentioned, false)
})

test('QQ 归一化：消息段文本拼装', () => {
  assert.equal(textOfMessage([
    { type: 'reply', data: { id: '1' } },
    { type: 'text', data: { text: 'A' } },
    { type: 'face', data: { id: '20' } },
    { type: 'image', data: {} },
  ]), 'A[face:20][图片]')
})