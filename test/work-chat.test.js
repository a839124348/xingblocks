import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWorkMessages } from '../src/work/chat.js'

test('工作会话固定头：规则在头，目标锚点在尾，流水只取 user/assistant', () => {
  const msgs = buildWorkMessages({
    project: { id: 'P-1', title: '演示项目' },
    current: { current: { title: '做第一版', doneWhen: ['测试过'], nonGoals: ['不做 UI'] } },
    rules: { rules: [{ id: 'R-001', level: 'must', when: '改完', do: '跑测试', status: 'active' }] },
    transcript: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在' },
      { role: 'tool', content: '{"ok":true}', kind: 'tool' },
    ],
    text: '继续',
    checkpoint: { summary: '上次做完了 A' },
    workingSummary: '- 完成：准备数据',
    activeDecisions: [{ d: '只做本地，不联网', why: '隐私优先', rejected: ['云端向量库'] }],
    now: new Date(2026, 10, 23, 19, 30, 0),
  })

  assert.equal(msgs[0].role, 'system')
  assert.match(msgs[0].content, /演示项目/)
  assert.match(msgs[0].content, /跑测试/)
  assert.match(msgs[0].content, /上次做完了 A/)
  assert.match(msgs[0].content, /完成：准备数据/)
  assert.match(msgs[0].content, /只做本地，不联网/)
  assert.match(msgs[0].content, /原因：隐私优先/)
  assert.match(msgs[0].content, /否掉：云端向量库/)

  const last = msgs[msgs.length - 1]
  assert.equal(last.role, 'user')
  assert.match(last.content, /继续/)
  assert.match(last.content, /当前目标.*做第一版/)
  assert.match(last.content, /完成标准.*测试过/)
  assert.match(last.content, /不要做.*不做 UI/)
  assert.match(last.content, /链网/)
  assert.match(last.content, /【现在】2026-11-23 19:30 周一/)

  const history = msgs.slice(1, -1)
  assert.deepEqual(history.map((m) => m.role), ['user', 'assistant'])
})

test('工作会话固定头：可以追加运行协议，规则/任务仍在头里', () => {
  const msgs = buildWorkMessages({
    project: { id: 'P-1', title: '演示' },
    current: { current: { title: '目标', doneWhen: ['验收'] } },
    rules: { rules: [] },
    tasks: [{ id: 'T-1', title: '任务一', status: 'todo' }],
    text: '开始',
    systemAppend: '【附加协议】测试标记',
  })
  assert.match(msgs[0].content, /你是星枢的工作会话助手/)
  assert.match(msgs[0].content, /当前任务队列/)
  assert.match(msgs[0].content, /【附加协议】测试标记/)
})
test('工作会话附件：图片进 content parts，文本文件并进 user', () => {
  const msgs = buildWorkMessages({
    project: { id: 'P-1', title: '附件' },
    current: { current: { title: '看图' } },
    rules: { rules: [] },
    transcript: [],
    text: '看看这个',
    attachments: [
      { kind: 'image', name: 'a.png', type: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
      { kind: 'text', name: 'b.txt', type: 'text/plain', text: 'file body' },
    ],
  })
  const last = msgs.at(-1)
  assert.equal(last.role, 'user')
  assert.ok(Array.isArray(last.content))
  assert.equal(last.content[0].type, 'text')
  assert.match(last.content[0].text, /file body/)
  assert.equal(last.content[1].type, 'image_url')
})

