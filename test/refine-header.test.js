import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RefineStore } from '../src/refine/store.js'
import { RefineService } from '../src/refine/service.js'
import { HEADER_PROMPT_VERSION } from '../src/refine/header.js'

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-header-'))
}

function fakeChainStore(chain) {
  const written = []
  return {
    written,
    get(name) { return name === chain.name ? chain : null },
    setHeader(name, header, meta) {
      written.push({ name, header, meta })
      return { ok: true, name, header, headerBy: meta.by, headerNodeCount: meta.nodeCount }
    },
  }
}

test('链头维护：根据节点生成并写回，带 nodeCount/llm 标记', async () => {
  const dir = tmp()
  try {
    const chain = {
      name: '项目',
      header: '旧链头',
      nodes: [
        { t: '2026-11-24 10:00', text: '完成主会话轴程化' },
        { t: '2026-11-24 11:00', text: '通用提炼接入' },
      ],
    }
    const store = fakeChainStore(chain)
    const service = new RefineService({
      store: new RefineStore({ root: dir }),
      chatFn: async () => ({ message: { content: '{"header":"项目已接入主会话与通用提炼"}' }, usage: { prompt_tokens: 10 } }),
      chainStoreFactory: () => store,
    })
    await service.init()
    await service.start()
    const r = await service.chainHeader('项目')
    assert.equal(r.ok, true)
    assert.equal(r.header, '项目已接入主会话与通用提炼')
    assert.equal(r.promptVersion, HEADER_PROMPT_VERSION)
    assert.equal(store.written.length, 1)
    assert.equal(store.written[0].meta.by, 'llm')
    assert.equal(store.written[0].meta.nodeCount, 2)
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('链头维护：空链/不存在的链拒绝；空链头拒绝', async () => {
  const dir = tmp()
  try {
    const store = fakeChainStore({ name: '项目', header: '', nodes: [] })
    const service = new RefineService({
      store: new RefineStore({ root: dir }),
      chatFn: async () => ({ message: { content: '{"header":""}' }, usage: null }),
      chainStoreFactory: () => store,
    })
    await service.init()
    await service.start()
    await assert.rejects(() => service.chainHeader('项目'), /空/)
    await assert.rejects(() => service.chainHeader('不存在'), /没有这条链/)
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('通用提炼：写库只返回待刷新链头，不自动调模型', async () => {
  const dir = tmp()
  try {
    const chain = {
      name: '学习',
      header: '',
      headerNodeCount: 0,
      headerBy: '',
      nodes: [1, 2, 3, 4].map((i) => ({ t: '2026-11-20 10:0' + i, text: '第' + i + '节' })),
    }
    const headers = []
    let chatCalls = 0
    const store = {
      get(name) { return name === '学习' ? chain : null },
      create() { return { ok: true } },
      append(name, node) {
        chain.nodes.push(node)
        return { ok: true, added: 1, total: chain.nodes.length, needHeader: chain.nodes.length >= 5 && !chain.header }
      },
      setHeader(name, header, meta) {
        headers.push({ name, header, meta })
        chain.header = header
        chain.headerBy = meta.by
        chain.headerNodeCount = meta.nodeCount
        return { ok: true }
      },
      _backup() { return '' },
      _write() {},
    }
    const refineStore = new RefineStore({ root: dir })
    const item = refineStore.append({
      mode: 'chat',
      payload: { chainNodes: [{ chain: '学习', title: '第五节', state: '完成' }] },
    })
    refineStore.updateStatus(item.id, 'accepted')

    const service = new RefineService({
      store: refineStore,
      chatFn: async () => {
        chatCalls += 1
        return { message: { content: '{"header":"学习链头"}' }, usage: null }
      },
      chainStoreFactory: () => store,
      headerAuto: false,
    })
    await service.init()
    await service.start()
    const r = await service.apply(item.id)
    assert.equal(r.ok, true)
    assert.deepEqual(r.result.headerChains, ['学习'])
    assert.equal(r.result.headersUpdated, undefined)
    assert.equal(chatCalls, 0)
    assert.equal(headers.length, 0)
    assert.equal(chain.header, '')
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('通用提炼：写库后链头进后台队列，flush 后自动刷新', async () => {
  const dir = tmp()
  try {
    const chain = {
      name: '学习',
      header: '',
      headerNodeCount: 0,
      headerBy: '',
      nodes: [1, 2, 3, 4].map((i) => ({ t: '2026-11-20 10:0' + i, text: '第' + i + '节' })),
    }
    const headers = []
    let chatCalls = 0
    const store = {
      get(name) { return name === '学习' ? chain : null },
      create() { return { ok: true } },
      append(name, node) {
        chain.nodes.push(node)
        return { ok: true, added: 1, total: chain.nodes.length, needHeader: chain.nodes.length >= 5 && !chain.header }
      },
      setHeader(name, header, meta) {
        headers.push({ name, header, meta })
        chain.header = header
        chain.headerBy = meta.by
        chain.headerNodeCount = meta.nodeCount
        return { ok: true }
      },
      _backup() { return '' },
      _write() {},
    }
    const refineStore = new RefineStore({ root: dir })
    const item = refineStore.append({
      mode: 'chat',
      payload: { chainNodes: [{ chain: '学习', title: '第五节', state: '完成' }] },
    })
    refineStore.updateStatus(item.id, 'accepted')

    const service = new RefineService({
      store: refineStore,
      chatFn: async () => {
        chatCalls += 1
        return { message: { content: '{"header":"学习链头"}' }, usage: null }
      },
      chainStoreFactory: () => store,
    })
    await service.init()
    await service.start()
    const r = await service.apply(item.id)
    assert.equal(r.ok, true)
    assert.deepEqual(r.result.headerChains, ['学习'])
    assert.deepEqual(r.result.headersQueued, ['学习'])
    assert.equal(service.state().header.queued, 1)
    await service.flushHeaders()
    assert.equal(chatCalls, 1)
    assert.equal(headers.length, 1)
    assert.equal(chain.header, '学习链头')
    assert.equal(service.state().header.queued, 0)
    await service.stop()
    await service.destroy()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})