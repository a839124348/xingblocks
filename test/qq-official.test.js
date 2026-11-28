import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OfficialTransport } from '../src/qq/official.js'
import { loadQqConfig } from '../src/qq/config.js'

function transport(over = {}) {
  const t = new OfficialTransport({
    appId: 'app',
    clientSecret: 'secret',
    ownerId: 'owner-openid',
    groups: ['group-openid'],
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    ...over,
  })
  t.token = 'token'
  t.expiresAt = Date.now() + 3600_000
  return t
}

test('官方事件：群 @ 和 owner 私聊归一化成频道', () => {
  const t = transport()
  const group = t._channel('GROUP_AT_MESSAGE_CREATE', {
    id: 'msg-1',
    group_openid: 'group-openid',
    content: '<@!bot> 你好',
    timestamp: '2026-11-24T12:00:00Z',
    author: { member_openid: 'member-1', username: '群友' },
  })
  assert.equal(group.channelType, 'group')
  assert.equal(group.groupId, 'group-openid')
  assert.equal(group.userId, 'member-1')
  assert.equal(group.messageId, 'msg-1')
  assert.equal(group.text, '你好')
  assert.equal(group.senderName, '群友')

  const priv = t._channel('C2C_MESSAGE_CREATE', {
    id: 'msg-2',
    content: '在吗',
    author: { user_openid: 'owner-openid' },
  })
  assert.equal(priv.channelType, 'private')
  assert.equal(priv.userId, 'owner-openid')
  assert.equal(priv.text, '在吗')

  assert.equal(t._channel('C2C_MESSAGE_CREATE', {
    id: 'msg-3', content: '陌生人', author: { user_openid: 'stranger' },
  }), null)
  assert.equal(t._channel('GROUP_AT_MESSAGE_CREATE', {
    id: 'msg-4', group_openid: 'other-group', content: 'hi', author: { member_openid: 'm' },
  }), null)
})

test('官方被动回复：带 msg_id，群里带 markdown @', async () => {
  const calls = []
  const t = transport({
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts })
      return { ok: true, json: async () => ({ id: 'sent' }) }
    },
  })
  const channel = {
    channelType: 'group', groupId: 'group-openid', userId: 'member-1', messageId: 'msg-1',
  }
  await t.sendGroup('group-openid', [{ type: 'text', data: { text: '收到' } }], { channel })
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/v2\/groups\/group-openid\/messages$/)
  const body = JSON.parse(calls[0].opts.body)
  assert.equal(body.msg_id, 'msg-1')
  assert.equal(body.msg_type, 2)
  assert.match(body.markdown.content, /qqbot-at-user id="member-1"/)
  assert.match(body.markdown.content, /收到/)
})

test('官方私聊回复：发到 user_openid，不需要 @', async () => {
  const calls = []
  const t = transport({
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts })
      return { ok: true, json: async () => ({ id: 'sent' }) }
    },
  })
  await t.sendPrivate('owner-openid', '晚安', {
    channel: { channelType: 'private', userId: 'owner-openid', messageId: 'msg-2' },
  })
  assert.match(calls[0].url, /\/v2\/users\/owner-openid\/messages$/)
  const body = JSON.parse(calls[0].opts.body)
  assert.equal(body.content, '晚安')
  assert.equal(body.msg_id, 'msg-2')
})

test('QQ 配置能读官方 transport 段', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingblocks-qqcfg-'))
  const file = path.join(root, 'qq.json')
  fs.writeFileSync(file, JSON.stringify({
    enabled: true,
    transport: 'official',
    ownerId: 'owner-openid',
    groups: ['g1'],
    official: { appId: 'app', clientSecret: 'secret', sandbox: true },
  }), 'utf8')
  const cfg = loadQqConfig({ root, configPath: file })
  assert.equal(cfg.transport, 'official')
  assert.equal(cfg.official.appId, 'app')
  assert.equal(cfg.official.sandbox, true)
})