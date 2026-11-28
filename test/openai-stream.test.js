import test from 'node:test'
import assert from 'node:assert/strict'
import { chatStreamEvents } from '../src/openai.js'

function sseResponse(lines) {
  const enc = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(enc.encode(line))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('流式解析：reasoning_content / reasoning 单独发事件，不混进正文', async () => {
  const old = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    'data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning":"再检查一遍"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
    'data: [DONE]\n\n',
  ])
  try {
    const events = []
    const r = await chatStreamEvents({ apiKey: 'test', baseURL: 'http://x/v1', model: 'm' }, {
      messages: [{ role: 'user', content: 'go' }],
      onEvent: (e) => events.push(e),
    })
    assert.equal(r.text, '答案')
    assert.deepEqual(
      events.filter((e) => e.type === 'reasoning').map((e) => e.delta),
      ['先想一下', '再检查一遍'],
    )
    assert.deepEqual(
      events.filter((e) => e.type === 'text').map((e) => e.delta),
      ['答案'],
    )
  } finally {
    globalThis.fetch = old
  }
})