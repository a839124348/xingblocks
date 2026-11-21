import test from 'node:test'
import assert from 'node:assert/strict'
import { normalize, toCanvasDoc, order, idleNodes } from '../src/assembly.js'

const canvasDoc = {
  version: '0.2',
  nodes: {
    t: { block: 'trigger.cli', at: [60, 160] },
    c: { block: 'context.assemble', at: [540, 160], config: { system_prompt: '你是星绪。' } },
    l: { block: 'llm.echo', at: [780, 160] },
    u: { block: 'ui.console', at: [1020, 160] },
  },
  links: [
    { from: 't.input', to: 'c.trigger' },
    { from: 'c.messages', to: 'l.messages' },
    { from: 'l.chunk', to: 'u.display' },
  ],
  view: { x: 10, y: 20, k: 0.9 },
}

test('画布文档 → 运行时形状', () => {
  const n = normalize(canvasDoc)
  assert.equal(n.nodes.t, 'trigger.cli')
  assert.deepEqual(n.layout.c, { x: 540, y: 160 })
  assert.equal(n.config.c.system_prompt, '你是星绪。')
  assert.equal(n.links.length, 3)
})

test('旧形状（alias → id 字符串）照样能读', () => {
  const n = normalize({
    nodes: { t: 'trigger.cli', c: 'context.assemble' },
    links: [{ from: 't.input', to: 'c.trigger' }],
  })
  assert.equal(n.nodes.c, 'context.assemble')
  assert.deepEqual(n.layout, {})
})

test('config 两种来源合并，节点上的优先', () => {
  const n = normalize({
    nodes: { c: { block: 'x', at: [0, 0], config: { a: 1, b: 2 } } },
    config: { c: { b: 9, c: 3 } },
  })
  assert.deepEqual(n.config.c, { a: 1, b: 9, c: 3 })
})

test('往返：runtime 形状 → 画布文档不丢坐标和配置', () => {
  const n = normalize(canvasDoc)
  const back = toCanvasDoc(n)
  assert.deepEqual(back.nodes.c, { block: 'context.assemble', at: [540, 160], config: { system_prompt: '你是星绪。' } })
  assert.deepEqual(back.links, canvasDoc.links)
})

test('执行顺序跟连线走，不跟摆放位置走', () => {
  // 故意把 u 摆在最左边：真实顺序仍由连线决定
  const doc = {
    nodes: { u: { block: 'ui.console', at: [0, 0] }, t: { block: 'trigger.cli', at: [900, 0] }, c: { block: 'context.assemble', at: [400, 0] } },
    links: [{ from: 't.input', to: 'c.trigger' }],
  }
  const n = normalize(doc)
  const seq = order(n.nodes, n.links, n.layout)
  assert.deepEqual(seq.order.filter((a) => a === 't' || a === 'c'), ['t', 'c'])
  assert.equal(seq.cycle, false)
})

test('同层并列时按位置打破平手（左先）', () => {
  const nodes = { a: 'x', b: 'x', c: 'x' }
  const layout = { a: { x: 500, y: 0 }, b: { x: 100, y: 0 }, c: { x: 300, y: 0 } }
  assert.deepEqual(order(nodes, [], layout).order, ['b', 'c', 'a'])
})

test('成环被 order 标出来', () => {
  const n = normalize({
    nodes: { a: { block: 'x', at: [0, 0] }, b: { block: 'y', at: [1, 0] } },
    links: [{ from: 'a.o', to: 'b.i' }, { from: 'b.o', to: 'a.i' }],
  })
  assert.equal(order(n.nodes, n.links, n.layout).cycle, true)
})

test('待命判定：没连线且没有自带触发源', () => {
  const blocks = {
    'trigger.cli': { builtin_source: { type: 'stdin' }, ports: {} },
    'context.assemble': { builtin_source: { type: 'none' }, ports: {} },
  }
  const idle = idleNodes(blocks, { t: 'trigger.cli', c: 'context.assemble' }, [])
  assert.deepEqual(idle, ['c'])
})