import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WakeService } from '../src/wake.js'
import { MainService } from '../src/main/service.js'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingblocks-wake-'))
}

function fakeMain(over = {}) {
  return {
    busy: false,
    wake: async () => ({ ok: true, text: '在呢。' }),
    ...over,
  }
}

test('主动唤醒：手动触发不受开关限制，写状态并发 owner 私聊', async () => {
  const root = tempRoot()
  const sent = []
  const main = fakeMain()
  const wake = new WakeService({
    root,
    mainService: main,
    qqService: { sendOwner: async (t) => { sent.push(t); return { ok: true } } },
    now: () => new Date(2026, 10, 24, 9, 0),
  })
  wake.init()
  const r = await wake.trigger({ manual: true })
  assert.equal(r.ok, true)
  assert.equal(r.text, '在呢。')
  assert.deepEqual(sent, ['在呢。'])
  const st = wake.state()
  assert.equal(st.lastWakeReply, '在呢。')
  assert.equal(st.today, 1)
  assert.ok(fs.existsSync(path.join(root, 'data', 'wake-state.json')))
})

test('自动唤醒：默认关；开启后只在配置时间点、非静默时段触发', () => {
  const root = tempRoot()
  const wake = new WakeService({
    root,
    mainService: fakeMain(),
    now: () => new Date(2026, 10, 24, 9, 0),
  })
  wake.init()
  assert.equal(wake.state().enabled, false)
  assert.equal(wake._due(new Date(2026, 10, 24, 9, 0)), false)
  wake.setEnabled(true)
  assert.equal(wake._due(new Date(2026, 10, 24, 9, 0)), true)
  assert.equal(wake._due(new Date(2026, 10, 24, 9, 2)), true)
  assert.equal(wake._due(new Date(2026, 10, 24, 9, 3)), false)
  assert.equal(wake._due(new Date(2026, 10, 24, 23, 45)), false)
})

test('主动唤醒：主会话忙时跳过，不写状态', async () => {
  const root = tempRoot()
  const wake = new WakeService({
    root,
    mainService: fakeMain({ busy: true }),
    now: () => new Date(2026, 10, 24, 9, 0),
  })
  wake.init()
  const r = await wake.trigger({ manual: true })
  assert.equal(r.skipped, true)
  assert.equal(r.reason, 'main-busy')
  assert.equal(wake.state().today, 0)
})

test('主会话 wake：假模型复述提示词会被拒，不写流水', async () => {
  const appended = []
  const service = new MainService({
    store: {
      history: () => [],
      saveHistory: () => { throw new Error('不该保存') },
      append: (rows) => { appended.push(...rows); return rows },
      transcript: () => appended,
    },
    createRuntime: async () => ({}),
    runTurn: async () => ({
      text: '[echo] [WAKE] 你主动醒了\n现在：...',
      history: [{ role: 'user', content: 'wake' }, { role: 'assistant', content: '[echo] ...' }],
    }),
  })
  service.start()
  await assert.rejects(() => service.wake('[WAKE] 你主动醒了'), /假模型/)
  assert.equal(appended.length, 0)
})

test('主会话 wake：模型历史保留，流水只加 assistant(origin=wake)', async () => {
  const saved = []
  const appended = []
  const usages = []
  const store = {
    history: () => [],
    saveHistory: (h) => saved.push(h),
    append: (rows) => {
      const out = rows.map((r, i) => ({ ...r, id: 'm-' + i }))
      appended.push(...out)
      return out
    },
    transcript: () => appended,
  }
  const service = new MainService({
    store,
    createRuntime: async () => ({}),
    runTurn: async () => ({ text: '晚上好。', history: [{ role: 'user', content: 'wake' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
    onUsage: (kind, usage) => usages.push({ kind, usage }),
  })
  service.start()
  const r = await service.wake('[WAKE] 你主动醒了')
  assert.equal(r.text, '晚上好。')
  assert.equal(saved.length, 1)
  assert.equal(appended.length, 1)
  assert.equal(appended[0].role, 'assistant')
  assert.equal(appended[0].origin, 'wake')
  assert.equal(usages[0].kind, 'chat')
})