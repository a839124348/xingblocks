import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recall, handler } from '../blocks/memory.long/index.js'

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

function ctxOf(shared, cfg = {}) {
  const events = []
  return {
    events,
    config: { store: cfg.store, topK: 3, maxChars: 600, ...cfg },
    state: { shared: { get: (k) => shared.get(k), set: (k, v) => shared.set(k, v) } },
    emit: (port, v) => events.push({ port, v }),
    fail: (e) => { throw e },
  }
}

test('QQ 群：不读私聊记忆、不写私聊记忆', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-channel-'))
  const store = path.join(dir, 'mem.jsonl')
  try {
    const priv = new Map([['memory.pendingUser', '我喜欢蓝色']])
    const pc = ctxOf(priv, { store })
    await handler('记住了', pc)
    assert.match(await recall('我喜欢什么颜色', { store }, pc), /蓝色/)

    const group = new Map([['qq.channelType', 'group'], ['memory.pendingUser', '群里问颜色']])
    const gc = ctxOf(group, { store })
    assert.equal(await recall('我喜欢什么颜色', { store }, gc), '', '群里不该读到私聊记忆')
    await handler('群里的回答', gc)
    assert.ok(gc.events.some((e) => e.v?.skipped === 'group-private-memory'), '应该明确跳过写入')

    const lines = fs.readFileSync(store, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(lines.length, 1, '群里不该多写私聊记忆')
  } finally { rmTree(dir) }
})

test('QQ 群：显式 groupPrivateMemory=true 才共享私聊记忆', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-channel2-'))
  const store = path.join(dir, 'mem.jsonl')
  try {
    const priv = new Map([['memory.pendingUser', '我喜欢蓝色']])
    await handler('记住了', ctxOf(priv, { store }))

    const group = new Map([['qq.channelType', 'group']])
    const gc = ctxOf(group, { store, groupPrivateMemory: true })
    assert.match(await recall('我喜欢什么颜色', { store, groupPrivateMemory: true }, gc), /蓝色/)
  } finally { rmTree(dir) }
})