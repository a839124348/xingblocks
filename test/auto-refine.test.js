import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventBus } from '../src/shared/event-bus.js'
import { RefineQueue } from '../src/refine/queue.js'
import { AutoRefine } from '../src/refine/auto.js'

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-auto-refine-'))
}

const pkg = {
  checkpointId: 'C-1',
  completedGoals: ['G-1'],
  chainNodes: [{
    goalId: 'G-1', goal: '做完', outcome: 'done', decisions: [], artifacts: [], rawIds: [],
  }],
  rulesDelta: { add: [], replace: [], retire: [] },
  archivePatch: '',
  summary: '完成',
  evidence: [],
}

function fakeRefiner(calls) {
  return {
    running: true,
    async chat({ turns }) {
      calls.push(['chat', turns.length])
      return { ok: true, item: { id: 'inbox-chat' } }
    },
    async settlement({ package: p }) {
      calls.push(['settlement', p.checkpointId])
      return { ok: true, item: { id: 'inbox-settle' } }
    },
  }
}

test('自动提炼：主会话满 batch 才跑，只从队列取 id', async () => {
  const dir = tmp()
  try {
    const bus = new EventBus()
    const queue = new RefineQueue({ root: dir })
    const calls = []
    const auto = new AutoRefine({
      queue,
      refiner: fakeRefiner(calls),
      loadTurns: async (ids) => ids.map((id) => ({ id, role: 'user', text: '原话 ' + id })),
      bus,
      batch: 1,
      retryMs: 1000,
    })
    await auto.init()
    await auto.start()

    auto.onMainTurn({ turnIds: ['t-1'], at: '2026-11-24T01:00:00.000Z' })
    await auto.runNow({ force: true })
    assert.deepEqual(calls, [])
    assert.equal(queue.counts().turns, 1)

    auto.onMainTurn({ turnIds: ['t-2'] })
    assert.equal(queue.counts().turns, 2)
    const r = await auto.runNow({ force: true })
    assert.equal(r.ok, true)
    assert.deepEqual(calls, [['chat', 2]])
    assert.equal(queue.counts().turns, 0)

    await auto.stop()
    await auto.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('自动提炼：工作结算包立即入队并自动归纳，不阻塞调用方', async () => {
  const dir = tmp()
  try {
    const bus = new EventBus()
    const queue = new RefineQueue({ root: dir })
    const calls = []
    const auto = new AutoRefine({
      queue,
      refiner: fakeRefiner(calls),
      loadTurns: async () => [],
      bus,
      batch: 20,
    })
    await auto.init()
    await auto.start()

    const item = auto.onWorkSettled({ package: pkg, checkpointId: 'C-1', projectDir: 'P' })
    assert.ok(item.id)
    assert.equal(queue.counts().settlements, 1)

    const r = await auto.runNow({ force: true })
    assert.equal(r.ok, true)
    assert.deepEqual(calls, [['settlement', 'C-1']])
    assert.equal(queue.counts().settlements, 0)

    await auto.stop()
    await auto.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('自动提炼：段压缩只写检查点，不进提炼队列、不写链', async () => {
  const dir = tmp()
  try {
    const bus = new EventBus()
    const queue = new RefineQueue({ root: dir })
    const calls = []
    const auto = new AutoRefine({
      queue,
      refiner: fakeRefiner(calls),
      loadTurns: async () => [],
      bus,
      batch: 20,
    })
    await auto.init()
    await auto.start()

    bus.emit('work:segment', {
      segment: {
        checkpointId: 'C-SEG-1',
        summary: '本段推进 5 轮，完成词表单字层',
        evidence: ['edit_file 回执'],
      },
      projectDir: 'P',
    })
    assert.equal(queue.counts().settlements, 0, '段压缩不是结算，不能入提炼队列')
    const r = await auto.runNow({ force: true })
    assert.equal(r.ok, true)
    assert.deepEqual(calls, [])
    assert.equal(queue.counts().settlements, 0)

    await auto.stop()
    await auto.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('自动提炼：队头失败不堵后面的结算包', async () => {
  const dir = tmp()
  try {
    const bus = new EventBus()
    const queue = new RefineQueue({ root: dir })
    const calls = []
    const auto = new AutoRefine({
      queue,
      refiner: {
        running: true,
        async chat() { return { ok: true, item: { id: 'chat' } } },
        async settlement({ package: p }) {
          calls.push(p.checkpointId)
          if (p.checkpointId === 'C-1') throw new Error('坏结算包')
          return { ok: true, item: { id: 'inbox-' + p.checkpointId } }
        },
      },
      loadTurns: async () => [],
      bus,
      batch: 20,
      retryMs: 60_000,
    })
    await auto.init()
    await auto.start()
    auto.onWorkSettled({ package: { ...pkg, checkpointId: 'C-1' }, checkpointId: 'C-1' })
    auto.onWorkSettled({ package: { ...pkg, checkpointId: 'C-2' }, checkpointId: 'C-2' })

    const r = await auto.runNow({ force: true })
    assert.deepEqual(calls, ['C-1', 'C-2'], '第一个失败后仍要处理第二个')
    assert.equal(r.done.filter((x) => x.kind === 'settlement').length, 1)
    assert.equal(queue.counts().settlements, 1, '失败的 C-1 留在队列等重试')
    await auto.stop()
    await auto.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('自动提炼：手动提炼过的轮次/检查点从队列撤掉', async () => {
  const dir = tmp()
  try {
    const bus = new EventBus()
    const queue = new RefineQueue({ root: dir })
    const auto = new AutoRefine({
      queue,
      refiner: fakeRefiner([]),
      loadTurns: async () => [],
      bus,
    })
    await auto.init()
    await auto.start()

    auto.onMainTurn({ turnIds: ['t-1', 't-2'] })
    auto.onWorkSettled({ package: pkg, checkpointId: 'C-1' })
    assert.equal(queue.counts().turns, 2)
    assert.equal(queue.counts().settlements, 1)

    auto.clearQueuedTurns(['t-1', 't-2'])
    auto.clearQueuedSettlement('C-1')
    assert.equal(queue.counts().turns, 0)
    assert.equal(queue.counts().settlements, 0)

    await auto.stop()
    await auto.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})