import test from 'node:test'
import assert from 'node:assert/strict'
import { OneBot } from '../src/qq/onebot.js'

class FakeWS {
  static instances = []
  constructor(url) {
    this.url = url
    this.sent = []
    this.readyState = 0
    FakeWS.instances.push(this)
  }
  send(s) { this.sent.push(JSON.parse(s)) }
  close() { this.readyState = 3; this.onclose?.({}) }
  open() { this.readyState = 1; this.onopen?.({}) }
  recv(obj) { this.onmessage?.({ data: JSON.stringify(obj) }) }
}

test('OneBot：token 进 URL，发私聊带 face 段，echo 能回 promise', async () => {
  const events = []
  const bot = new OneBot({
    url: 'ws://127.0.0.1:3001',
    token: 't0k',
    WebSocketImpl: FakeWS,
    onEvent: (e) => events.push(e),
  })
  bot.connect()
  const ws = FakeWS.instances.at(-1)
  assert.match(ws.url, /access_token=t0k/)
  ws.open()

  const p = bot.sendPrivate('123', 'hi[face:14]')
  const sent = ws.sent.at(-1)
  assert.equal(sent.action, 'send_private_msg')
  assert.equal(sent.params.user_id, 123)
  assert.deepEqual(sent.params.message, [
    { type: 'text', data: { text: 'hi' } },
    { type: 'face', data: { id: '14' } },
  ])

  ws.recv({ echo: sent.echo, status: 'ok', retcode: 0, data: { message_id: 7 } })
  const r = await p
  assert.equal(r.message_id, 7)

  ws.recv({ post_type: 'message', message_type: 'private', self_id: 999, user_id: 1, message: 'x' })
  assert.equal(events.length, 1)
  assert.equal(bot.selfId, '999')
  bot.close()
})

test('OneBot：未连接时发消息直接报错', async () => {
  const bot = new OneBot({ WebSocketImpl: FakeWS })
  await assert.rejects(() => bot.sendPrivate('1', 'x'), /未连接/)
})