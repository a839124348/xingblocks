import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assemble, estimateTokens, renderIndex, countTurns, oldestTurnSlice,
} from '../src/assembler.js'
import { normalizeAttachments, applyAttachments, textWithAttachments } from '../src/attachments.js'

const persona = '你是星绪。话不多，先说结论。'
const manual = '你由 12 块积木组成：trigger.cli → context.assemble → agent.tool → ui.console。'
const index = [
  { id: 'work.xh', title: '星核引擎', state: '推进中' },
  { id: 'work.rd', title: '远程桌面', state: '挂起中' },
  { id: 'life', title: '生活状态', state: '偏低' },
]

// 模拟一次真实会话：历史只追加，渲染出的 user 消息原样进历史
function session() {
  let history = []
  return {
    turn(text, material = []) {
      const out = assemble({ persona, manual, index, history, material, input: text })
      return {
        ...out,
        commit(reply) {
          history = [...history, out.messages.at(-1), { role: 'assistant', content: reply }]
        },
      }
    },
    history: () => history,
  }
}

test('槽位顺序 = 变化频率升序', () => {
  const out = assemble({ persona, manual, index, history: [], material: [{ id: 'a', text: '甲' }], input: '问' })
  assert.deepEqual(out.report.slots, ['persona', 'manual', 'index', 'history', 'material', 'input'])
  const roles = out.messages.map((m) => m.role)
  assert.deepEqual(roles, ['system', 'system', 'system', 'user'])
  assert.match(out.messages[0].content, /星绪/)
  assert.match(out.messages[1].content, /积木/)
  assert.match(out.messages[2].content, /板块索引/)
})

test('只追加：上一轮的整个请求是下一轮请求的前缀', () => {
  const s = session()
  const t1 = s.turn('老王问我进度')
  t1.commit('他那边在等接口。')
  const t2 = s.turn('那我先出接口')
  t2.commit('好。')

  // 逐条逐字节相同 —— 少一个字节，缓存就从那里断开
  assert.deepEqual(t2.messages.slice(0, t1.messages.length), t1.messages)

  const t3 = s.turn('排期呢')
  assert.deepEqual(t3.messages.slice(0, t2.messages.length), t2.messages)
})

test('索引全量常驻：选材多少都不影响索引条数', () => {
  const a = assemble({ persona, manual, index, history: [], material: [], input: 'x' })
  const b = assemble({
    persona, manual, index, history: [], input: 'x',
    material: [{ id: 'work.xh', text: '一大段明细'.repeat(500) }],
  })
  const idxA = a.messages.find((m) => m.content.includes('板块索引')).content
  const idxB = b.messages.find((m) => m.content.includes('板块索引')).content
  assert.equal(idxA, idxB)
  for (const row of index) assert.ok(idxB.includes(row.id), '索引缺了 ' + row.id)
})

test('预算裁剪：先砍选材，再砍最老历史，绝不动索引和输入', () => {
  const s = session()
  const t1 = s.turn('第一轮'.repeat(50))
  t1.commit('答一'.repeat(50))
  const t2 = s.turn('第二轮'.repeat(50))
  t2.commit('答二'.repeat(50))

  const out = assemble({
    persona, manual, index,
    history: s.history(),
    material: [
      { id: 'big', text: '厚资料'.repeat(400), priority: 0 },
      { id: 'edge', text: '边缘资料'.repeat(50), priority: 9 },
    ],
    input: '本轮问题',
    maxTokens: 300,
    minHistoryTurns: 1,
  })

  // 高优先级（数字大）的先被砍
  assert.deepEqual(out.report.dropped.material.map((d) => d.id), ['edge', 'big'])
  assert.equal(out.report.historyTurns, 1)
  assert.equal(out.report.dropped.historyTurns, 1)
  // 索引和输入还在，且索引完整
  const idx = out.messages.find((m) => m.content.includes('板块索引'))
  for (const row of index) assert.ok(idx.content.includes(row.id))
  assert.ok(out.messages.at(-1).content.includes('本轮问题'))
})

test('determinism：同样输入产出同样字节（否则缓存不成立）', () => {
  const args = {
    persona, manual, index,
    history: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }],
    material: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }],
    input: '问',
  }
  assert.deepEqual(assemble(args), assemble(args))
  assert.equal(JSON.stringify(assemble(args)), JSON.stringify(assemble(args)))
})

test('素材并进最后一条 user，不产生连续两条 user', () => {
  const out = assemble({
    persona, manual, index,
    history: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }],
    material: [{ id: 'x', text: '细节' }],
    input: '新的问题',
  })
  for (let i = 1; i < out.messages.length; i++) {
    assert.ok(!(out.messages[i].role === 'user' && out.messages[i - 1].role === 'user'), '出现了连续 user')
  }
  const last = out.messages.at(-1)
  assert.match(last.content, /【背景资料】/)
  assert.match(last.content, /【背景资料结束】/)
  assert.ok(last.content.trimEnd().endsWith('新的问题'))
})

test('索引只放状态行，不放事实列表', () => {
  const txt = renderIndex(index)
  assert.equal(txt.split('\n').filter((l) => l.startsWith('- ')).length, 3)
  assert.match(txt, /推进中/)
})

test('轮计数与切片', () => {
  const h = [
    { role: 'user', content: '1' }, { role: 'assistant', content: 'a' },
    { role: 'user', content: '2' }, { role: 'assistant', content: 'b' },
  ]
  assert.equal(countTurns(h), 2)
  assert.equal(oldestTurnSlice(h), 2)
  assert.equal(oldestTurnSlice([{ role: 'user', content: '1' }]), 0)
})

test('token 粗估：中文一字一 token，英文按长度折算', () => {
  assert.equal(estimateTokens(''), 0)
  assert.ok(Math.abs(estimateTokens('星枢') - 2) < 0.01)
  assert.ok(estimateTokens('hello world') < 6)
  assert.ok(estimateTokens('中文' + 'a'.repeat(35)) < 14)
})

test('附件：图片变 content parts，文本并进 user', () => {
  const atts = normalizeAttachments([
    { name: 'a.png', type: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
    { name: 'b.txt', type: 'text/plain', text: 'hello file' },
  ])
  assert.equal(atts.length, 2)
  assert.match(textWithAttachments('看看', atts), /hello file/)
  const messages = applyAttachments([{ role: 'user', content: '看看' }], atts)
  assert.ok(Array.isArray(messages[0].content))
  assert.equal(messages[0].content[0].type, 'text')
  assert.equal(messages[0].content[1].type, 'image_url')
  assert.throws(() => normalizeAttachments([{ name: 'x.bin', type: 'application/octet-stream' }]), /只支持/)
})