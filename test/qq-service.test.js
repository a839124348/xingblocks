import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { QqService } from '../src/qq/service.js'

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-qqsvc-'))
  fs.mkdirSync(path.join(root, 'data', 'qq'), { recursive: true })
  fs.writeFileSync(path.join(root, 'data', 'qq.json'), JSON.stringify({
    enabled: false,
    ownerId: '123',
    groups: ['777'],
    dryRun: false,
  }), 'utf8')
  return root
}

const doc = {
  nodes: {
    t: { block: 'trigger.cli', config: {} },
    c: { block: 'context.assemble', config: { system_prompt: '主会话人格' } },
    u: { block: 'ui.console', config: {} },
  },
  links: [],
}

function fakeRuntimeFactory() {
  const rt = {
    assembly: doc,
    registry: {
      get(id) {
        return { manifest: { ports: { out: id === 'trigger.cli' ? [{ name: 'input', type: 'text' }] : [] } } }
      },
    },
    state: { shared: new Map() },
    started: new Map(),
    prompts: [],
    async start(d) {
      this.doc = d
      this.assembly = {
        nodes: Object.fromEntries(Object.entries(d.nodes || {}).map(([a, n]) => [a, n.block])),
        links: d.links || [],
      }
      this.started.set('u', { ctx: { config: { write: () => {} } } })
    },
    async flush() {},
    async stop() { this.stopped = true },
  }
  rt.bus = {
    emit(event, value) {
      rt.lastEvent = event
      rt.lastInput = value
      const u = rt.started.get('u')
      if (u) u.ctx.config.write('群回答：' + value)
    },
  }
  return rt
}

test('QQ 运行时：owner 私聊进主会话', async () => {
  const root = tmp()
  try {
    const seen = []
    const qq = new QqService({
      root,
      blocksDir: 'blocks',
      getDoc: () => doc,
      getDocRev: () => 1,
      mainService: { async chat(text) { seen.push(text); return { text: '私聊回答' } } },
      runtimeFactory: fakeRuntimeFactory,
    })
    qq.init()
    const r = await qq.onMessage({ channel: { channelType: 'private', userId: '123' }, text: '在吗' })
    assert.equal(r, '私聊回答')
    assert.deepEqual(seen, ['在吗'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('QQ 运行时：群聊每群独立 Runtime，公开人格，不碰私聊主会话', async () => {
  const root = tmp()
  try {
    const qq = new QqService({
      root,
      blocksDir: 'blocks',
      getDoc: () => doc,
      getDocRev: () => 1,
      mainService: { async chat() { throw new Error('不该走主会话') } },
      runtimeFactory: fakeRuntimeFactory,
    })
    qq.init()
    const r = await qq.onMessage({
      channel: { channelType: 'group', groupId: '777', channelKey: 'qq:group:777' },
      text: '甲(123)：你好',
    })
    assert.match(r, /群回答：甲\(123\)：你好/)
    const g = qq.groups.get('777')
    assert.ok(g)
    assert.equal(g.rt.state.shared.get('qq.channelType'), 'group')
    assert.equal(g.rt.lastEvent, 't.input')
    assert.match(g.rt.doc.nodes.c.config.system_prompt, /群聊里的公开助手/)
    assert.match(g.rt.doc.nodes.c.config.system_prompt, /不要提私聊/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('QQ 运行时：主会话忙时私聊不抛给桥', async () => {
  const root = tmp()
  try {
    const qq = new QqService({
      root,
      blocksDir: 'blocks',
      getDoc: () => doc,
      getDocRev: () => 1,
      mainService: {
        async chat() {
          const e = new Error('busy')
          e.code = 'MAIN_BUSY'
          throw e
        },
      },
      runtimeFactory: fakeRuntimeFactory,
    })
    qq.init()
    const r = await qq.onMessage({ channel: { channelType: 'private', userId: '123' }, text: '在吗' })
    assert.match(r, /还在回上一轮/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('QQ 运行时：群聊不允许 agent.tool', async () => {
  const root = tmp()
  try {
    const qq = new QqService({
      root,
      blocksDir: 'blocks',
      getDoc: () => ({
        nodes: { ...doc.nodes, a: { block: 'agent.tool', config: {} } },
        links: [],
      }),
      getDocRev: () => 1,
      mainService: { async chat() { return { text: '' } } },
      runtimeFactory: fakeRuntimeFactory,
    })
    qq.init()
    await assert.rejects(
      () => qq.onMessage({ channel: { channelType: 'group', groupId: '777' }, text: 'x' }),
      /群聊不跑 agent\.tool/,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})