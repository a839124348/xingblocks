import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventBus } from '../src/shared/event-bus.js'
import { MainStore } from '../src/main/store.js'
import { MainService } from '../src/main/service.js'

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-main-svc-'))
}

function fakeRuntime() {
  return {
    state: { shared: new Map() },
    stopped: false,
    async stop() { this.stopped = true },
  }
}

test('主会话：按 main RawRef 精确回原文', () => {
  const dir = tmp()
  try {
    const store = new MainStore({ root: dir })
    const service = new MainService({
      store,
      createRuntime: async () => fakeRuntime(),
      runTurn: async () => ({ text: '', dead: [], history: [] }),
    })
    store.append([
      { id: 'm-1', role: 'user', text: '主会话原话', at: '2026-11-27T01:00:00.000Z' },
      { id: 'm-2', role: 'assistant', text: '主会话回答', at: '2026-11-27T01:01:00.000Z' },
    ])
    const r = service.rawByRefs(['main::m-1', 'main::m-missing'])
    assert.equal(r.ok, true)
    assert.equal(r.turns.length, 1)
    assert.equal(r.turns[0].content, '主会话原话')
    assert.equal(r.turns[0].ref.source, 'main')
    assert.deepEqual(r.missing, ['main::m-missing'])
    const s = service.rawByRefs('main::m-1')
    assert.equal(s.turns.length, 1, 'HTTP 传过来的是逗号字符串，也要能读')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
test('主会话服务：聊天存盘、事件走总线、重启回灌历史', async () => {
  const dir = tmp()
  try {
    const store = new MainStore({ root: dir })
    const bus = new EventBus()
    const events = []
    bus.on('main:chunk', (d) => events.push(['chunk', d.delta]))
    bus.on('main:turn-end', (d) => events.push(['end', d.text]))

    let rev = 1
    const runtimes = []
    const turns = []
    const service = new MainService({
      store,
      createRuntime: async () => { const r = fakeRuntime(); runtimes.push(r); return r },
      runTurn: async (text, push, opts) => {
        await opts.runtime()
        push({ t: 'chunk', delta: '答' })
        await new Promise((r) => setTimeout(r, 1))
        push({ t: 'chunk', delta: '案' })
        turns.push({ role: 'user', content: text }, { role: 'assistant', content: '答案' })
        return {
          text: '答案',
          dead: [],
          history: turns.slice(),
          usage: { prompt_tokens: 10 },
        }
      },
      getDocRev: () => rev,
      bus,
    })
    await service.init()
    await service.start()

    const done = await service.chat('你好')
    assert.equal(done.text, '答案')
    assert.equal(done.historyCount, 2)
    assert.deepEqual(store.history().map((x) => x.role), ['user', 'assistant'])
    assert.deepEqual(store.transcript().map((x) => x.text), ['你好', '答案'])
    assert.deepEqual(events, [['chunk', '答'], ['chunk', '案'], ['end', '答案']])

    // 模拟画布变更 / 重启：下一个 runtime 必须拿到 history.json 里的 messages。
    await service.stopRuntime()
    rev = 2
    await service.chat('第二句')
    assert.equal(runtimes.length, 2)
    assert.equal(runtimes[1].state.shared.get('history').length, 2)

    const st = await service.state()
    assert.equal(st.historyCount, 4)
    assert.equal(st.running, true)

    const cleared = await service.clear()
    assert.equal(cleared.ok, true)
    assert.deepEqual(store.history(), [])
    assert.deepEqual(store.transcript(), [])
    assert.equal(runtimes[1].stopped, true)

    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('主会话服务：chat 的 AbortSignal 会传给 runTurn', async () => {
  const dir = tmp()
  try {
    const store = new MainStore({ root: dir })
    const ctrl = new AbortController()
    let seen = null
    const service = new MainService({
      store,
      createRuntime: async () => fakeRuntime(),
      runTurn: async (_text, _push, opts) => {
        seen = opts.signal
        return { text: 'ok', dead: [], history: [], usage: null }
      },
      getDocRev: () => 1,
    })
    await service.init()
    await service.start()
    await service.chat('停一下', { signal: ctrl.signal })
    assert.equal(seen, ctrl.signal)
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('主会话服务：AgentRunner 工具事件走 main:event', async () => {
  const dir = tmp()
  try {
    const store = new MainStore({ root: dir })
    const bus = new EventBus()
    const events = []
    bus.on('main:event', (e) => events.push(e))
    const service = new MainService({
      store,
      createRuntime: async () => fakeRuntime(),
      runTurn: async (_text, push) => {
        push({ t: 'tool.start', callId: 'c1', name: 'web_search', args: { query: 'x' } })
        push({ t: 'tool.result', callId: 'c1', name: 'web_search', ok: true, preview: 'ok' })
        push({ t: 'chunk', delta: '答案' })
        return { text: '答案', dead: [], history: [], usage: null }
      },
      getDocRev: () => 1,
      bus,
    })
    await service.init()
    await service.start()
    await service.chat('查一下')
    assert.ok(events.some((e) => e.t === 'tool.start' && e.callId === 'c1'))
    assert.ok(events.some((e) => e.t === 'tool.result' && e.ok === true))
    assert.equal(events.some((e) => e.t === 'chunk'), false)
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('主会话服务：未 start 不能聊；busy 时拒绝并发', async () => {
  const dir = tmp()
  try {
    const store = new MainStore({ root: dir })
    let release
    const gate = new Promise((r) => { release = r })
    const service = new MainService({
      store,
      createRuntime: async () => fakeRuntime(),
      runTurn: async () => {
        await gate
        return { text: 'ok', dead: [], history: [], usage: null }
      },
      getDocRev: () => 1,
    })

    await assert.rejects(() => service.chat('x'), /未启动/)
    await service.init()
    await service.start()

    const first = service.chat('a')
    await assert.rejects(() => service.chat('b'), /正在回复/)
    release()
    await first
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('主会话事件：工具事件落盘，重启后能回放，清空会删掉', async () => {
  const dir = tmp()
  try {
    const store = new MainStore({ root: dir })
    const service = new MainService({
      store,
      createRuntime: async () => fakeRuntime(),
      runTurn: async (_text, push) => {
        push({ t: 'tool.start', callId: 'c1', name: 'read_file', args: { path: 'a.txt' } })
        push({ t: 'tool.result', callId: 'c1', name: 'read_file', ok: true, preview: 'ok' })
        push({ t: 'chunk', delta: 'done' })
        return { text: 'done', dead: [], history: [{ role: 'assistant', content: 'done' }], usage: null }
      },
      getDocRev: () => 1,
    })
    await service.init()
    await service.start()
    await service.chat('go')
    const st = await service.state()
    assert.ok(st.events.some((e) => e.type === 'run.start'))
    assert.ok(st.events.some((e) => e.type === 'tool.start' && e.name === 'read_file'))
    assert.ok(st.events.some((e) => e.type === 'tool.result' && e.preview === 'ok'))
    assert.ok(st.events.some((e) => e.type === 'run.done' && e.answer === 'done'))
    assert.ok(st.events.some((e) => e.type === 'text.chunk' && e.delta === 'done'))
    assert.equal(st.events.some((e) => e.type === 'text.delta'), false)

    await service.stop()
    await service.destroy()

    const again = new MainService({
      store: new MainStore({ root: dir }),
      createRuntime: async () => fakeRuntime(),
      runTurn: async () => ({ text: 'x', dead: [], history: [], usage: null }),
      getDocRev: () => 1,
    })
    await again.init()
    await again.start()
    const st2 = await again.state()
    assert.ok(st2.events.some((e) => e.type === 'tool.start'), '重启后事件还在')
    await again.clear()
    assert.equal((await again.state()).events.length, 0, '清空后事件归零')
    await again.stop()
    await again.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})