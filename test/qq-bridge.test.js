import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { QqBridge } from '../src/qq/bridge.js'
import { emptyLibrary, addSticker } from '../src/qq/stickers.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64')

function fakeBot() {
  const sent = []
  return {
    sent,
    selfId: '999',
    connect() {},
    close() {},
    async sendGroup(groupId, text) { sent.push(['group', String(groupId), text]) },
    async sendPrivate(userId, text) { sent.push(['private', String(userId), text]) },
  }
}

const groupEvent = {
  post_type: 'message',
  message_type: 'group',
  self_id: 999,
  group_id: 777,
  user_id: 123,
  sender: { card: '甲' },
  message: [
    { type: 'at', data: { qq: '999' } },
    { type: 'text', data: { text: ' 你好' } },
  ],
}

test('QQ 桥：群消息带昵称+QQ号，回复发回群', async () => {
  const bot = fakeBot()
  const got = []
  const bridge = new QqBridge({
    onebot: bot,
    ownerId: '123',
    groups: ['777'],
    dryRun: false,
    onMessage: async ({ channel, text }) => {
      got.push({ channel, text })
      return '收到[face:14]'
    },
  })
  bridge.handleEvent(groupEvent)
  await bridge.flush()
  assert.equal(got.length, 1)
  assert.equal(got[0].channel.channelType, 'group')
  assert.equal(got[0].text, '甲(123)：你好')
  assert.deepEqual(bot.sent[0], ['group', '777', '收到[face:14]'])
})

test('QQ 桥：私聊只收 owner，回复走私聊', async () => {
  const bot = fakeBot()
  const got = []
  const bridge = new QqBridge({
    onebot: bot,
    ownerId: '123',
    groups: [],
    dryRun: false,
    onMessage: async ({ text }) => { got.push(text); return '私聊回复' },
  })
  bridge.handleEvent({
    post_type: 'message', message_type: 'private', self_id: 999, user_id: 123, message: '在吗',
  })
  await bridge.flush()
  assert.deepEqual(got, ['在吗'])
  assert.deepEqual(bot.sent[0], ['private', '123', '私聊回复'])
})

test('QQ 桥：群不 @ / 非白名单 / 陌生人私聊都不处理', async () => {
  const bot = fakeBot()
  const got = []
  const bridge = new QqBridge({
    onebot: bot, ownerId: '123', groups: ['777'], dryRun: false,
    onMessage: async ({ text }) => { got.push(text); return 'x' },
  })
  bridge.handleEvent({ ...groupEvent, message: [{ type: 'text', data: { text: '没 @' } }] })
  bridge.handleEvent({ ...groupEvent, group_id: 888 })
  bridge.handleEvent({ post_type: 'message', message_type: 'private', self_id: 999, user_id: 456, message: '陌生人' })
  await bridge.flush()
  assert.deepEqual(got, [])
  assert.deepEqual(bot.sent, [])
})

test('QQ 桥：dry-run 只记日志，不真发', async () => {
  const bot = fakeBot()
  const logs = []
  const bridge = new QqBridge({
    onebot: bot, ownerId: '123', groups: ['777'], dryRun: true,
    log: (s) => logs.push(s),
    onMessage: async () => '不会发出去',
  })
  bridge.handleEvent(groupEvent)
  await bridge.flush()
  assert.deepEqual(bot.sent, [])
  assert.ok(logs.some((s) => s.includes('dry-run')))
})

test('QQ 桥：回复里的图片表情转成 image 段', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sticker-bridge-'))
  try {
    let lib = emptyLibrary()
    lib = addSticker(lib, { dir, filename: 'cat.png', data: PNG, name: '猫猫大笑' }).lib
    const bot = fakeBot()
    const bridge = new QqBridge({
      onebot: bot, ownerId: '123', groups: ['777'], dryRun: false,
      stickers: lib, stickerDir: dir,
      onMessage: async () => '好[sticker:猫猫大笑]',
    })
    bridge.handleEvent(groupEvent)
    await bridge.flush()
    const content = bot.sent[0][2]
    assert.ok(Array.isArray(content))
    assert.ok(content.some((s) => s.type === 'image' && String(s.data.file).includes('file:///')))
  } finally {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name)
      if (fs.statSync(p).isDirectory()) {
        for (const f of fs.readdirSync(p)) fs.unlinkSync(path.join(p, f))
        fs.rmdirSync(p)
      } else fs.unlinkSync(p)
    }
    fs.rmdirSync(dir)
  }
})