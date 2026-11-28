import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventBus } from '../src/shared/event-bus.js'
import { RefineStore } from '../src/refine/store.js'
import { RefineService } from '../src/refine/service.js'
import { validateChatCandidates, validateSettlementCandidates } from '../src/refine/librarian.js'
import { parseJsonObject } from '../src/refine/prompts.js'

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-refine-'))
}

const chatOut = {
  chainNodes: [{
    chain: '项目',
    title: '主会话接入',
    state: '已完成',
    outcome: 'done',
    decisions: [{ d: '用轴程模块', why: '边界清楚', rejected: ['塞进 serve.js'] }],
    artifacts: [],
    rawIds: ['t-1'],
  }],
  rules: [{ level: 'must', when: '改主会话', do: '走 MainService' }],
  projects: [],
  notes: [],
}

const settlementOut = {
  summary: '完成：主会话接入',
  chainNodes: [{
    goalId: 'G-1',
    goal: '主会话接入',
    outcome: 'done',
    decisions: [{ d: '用轴程模块', why: '边界清楚', rejected: ['塞进 serve.js'] }],
    artifacts: [],
    rawIds: [],
  }],
  rulesDelta: { add: [], replace: [], retire: [] },
  archivePatch: '### 进度更新\n- 主会话接入',
  evidence: [],
}

const pkg = {
  checkpointId: 'C-1',
  completedGoals: ['G-1'],
  chainNodes: [{
    goalId: 'G-1',
    goal: '主会话接入',
    outcome: 'done',
    decisions: [{ d: '用轴程模块', why: '边界清楚', rejected: ['塞进 serve.js'] }],
    artifacts: [],
    rawIds: ['t-1', 't-2'],
  }],
  rulesDelta: { add: [], replace: [], retire: [] },
  archivePatch: '### 进度更新\n- 主会话接入',
  summary: '完成：主会话接入',
  evidence: [],
}

test('通用提炼：聊天口产出候选进收件箱，事件走总线', async () => {
  const dir = tmp()
  try {
    const store = new RefineStore({ root: dir })
    const bus = new EventBus()
    const events = []
    bus.on('refine:chat-ready', (d) => events.push(d))
    const service = new RefineService({
      store,
      bus,
      chatFn: async () => ({ message: { content: JSON.stringify(chatOut) }, usage: { prompt_tokens: 12 } }),
    })
    await service.init()
    await service.start()

    const r = await service.chat({ turns: [{ id: 't-1', role: 'user', text: '把主会话接进轴程' }] })
    assert.equal(r.ok, true)
    assert.equal(r.candidates.chainNodes.length, 1)
    assert.equal(r.candidates.chainNodes[0].rawRefs[0].source, 'main')
    assert.equal(r.candidates.chainNodes[0].rawRefs[0].id, 't-1')
    assert.equal(r.promptVersion, 'chat-v1')
    assert.equal(store.list().length, 1)
    assert.equal(store.counts().pending, 1)
    assert.equal(events.length, 1)

    const inbox = service.inbox({ status: 'pending' })
    assert.equal(inbox.items[0].mode, 'chat')
    assert.equal(inbox.items[0].payload.chainNodes[0].decisions[0].why, '边界清楚')

    service.setStatus(inbox.items[0].id, 'accepted')
    assert.equal(store.counts().accepted, 1)
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('结算归纳：项目链由来源决定，不被模型改回项目根', async () => {
  const dir = tmp()
  try {
    const store = new RefineStore({ root: dir })
    const service = new RefineService({
      store,
      chatFn: async () => ({ message: { content: JSON.stringify(settlementOut) }, usage: null }),
    })
    await service.init()
    await service.start()
    const p2 = {
      ...pkg,
      chainNodes: [{ ...pkg.chainNodes[0], chain: '项目链-P-1' }],
    }
    const r = await service.settlement({ package: p2 })
    assert.equal(r.candidates.chainNodes[0].chain, '项目链-P-1')
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('通用提炼：结算口保留 goalId 覆盖，产出候选', async () => {
  const dir = tmp()
  try {
    const store = new RefineStore({ root: dir })
    const service = new RefineService({
      store,
      chatFn: async () => ({ message: { content: JSON.stringify(settlementOut) }, usage: null }),
    })
    await service.init()
    await service.start()

    const r = await service.settlement({ package: pkg })
    assert.equal(r.ok, true)
    assert.equal(r.candidates.chainNodes[0].goalId, 'G-1')
    assert.equal(r.candidates.chainNodes[0].chain, '项目')
    assert.equal(r.candidates.chainNodes[0].title, '主会话接入')
    assert.equal(r.candidates.chainNodes[0].state, '已完成')
    assert.deepEqual(r.candidates.chainNodes[0].rawIds, ['t-1', 't-2'])
    assert.equal(r.promptVersion, 'settlement-v1')
    assert.equal(store.list()[0].mode, 'settlement')

    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('通用提炼：决策缺 why、结算缺 goalId 都拒绝，不写收件箱', async () => {
  const dir = tmp()
  try {
    const store = new RefineStore({ root: dir })
    const badChat = {
      ...chatOut,
      chainNodes: [{ ...chatOut.chainNodes[0], decisions: [{ d: 'x', why: '', rejected: [] }] }],
    }
    const service = new RefineService({
      store,
      chatFn: async () => ({ message: { content: JSON.stringify(badChat) }, usage: null }),
    })
    await service.init()
    await service.start()

    await assert.rejects(
      () => service.chat({ turns: [{ id: 't-1', role: 'user', text: 'x' }] }),
      /决策缺 why/,
    )
    assert.equal(store.list().length, 0)

    const badSettlement = validateSettlementCandidates({
      ...settlementOut,
      chainNodes: [{ ...settlementOut.chainNodes[0], goalId: 'G-2' }],
    }, { package: pkg })
    assert.equal(badSettlement.ok, false)
    assert.match(badSettlement.errors.join('；'), /完成目标没有链节点：G-1/)

    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('结算候选保留链名、标题、状态和原始 turn id', () => {
  const out = validateSettlementCandidates({
    ...settlementOut,
    chainNodes: [{
      ...settlementOut.chainNodes[0],
      chain: '项目',
      title: '主会话接入',
      state: '已完成',
      rawIds: ['t-1', 't-2'],
    }],
  }, { package: pkg })
  assert.equal(out.ok, true)
  const node = out.value.chainNodes[0]
  assert.equal(node.chain, '项目')
  assert.equal(node.title, '主会话接入')
  assert.equal(node.state, '已完成')
  assert.deepEqual(node.rawIds, ['t-1', 't-2'])
})

test('结算归纳 JSON 坏掉时退回结算包，保住 rawIds 链接', async () => {
  const dir = tmp()
  try {
    const store = new RefineStore({ root: dir })
    const service = new RefineService({
      store,
      chatFn: async () => ({ message: { content: '{"summary": "坏掉"' }, usage: null }),
    })
    await service.init()
    await service.start()
    const r = await service.settlement({ package: pkg })
    assert.equal(r.ok, true)
    assert.equal(r.fallback, true)
    assert.equal(r.item.meta.fallback, true)
    assert.deepEqual(r.candidates.chainNodes[0].rawIds, ['t-1', 't-2'])
    assert.equal(r.candidates.chainNodes[0].chain, '项目')
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('通用提炼：只输出 JSON 也允许 ```json 围栏', () => {
  assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 })
  assert.throws(() => parseJsonObject('没有对象'), /JSON/)
  const bad = validateChatCandidates({ chainNodes: [{ title: '' }] })
  assert.equal(bad.ok, false)
  assert.match(bad.errors.join('；'), /缺 title/)
  const fakeWhy = validateChatCandidates({
    chainNodes: [{ title: 'x', decisions: [{ d: '决定', why: '未说明', rejected: [] }] }],
  })
  assert.equal(fakeWhy.ok, false)
  assert.match(fakeWhy.errors.join('；'), /缺 why/)
})