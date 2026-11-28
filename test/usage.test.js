import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UsageStore } from '../src/usage.js'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingblocks-usage-'))
}

test('按天累计对话和提炼，输入输出分开记', () => {
  const root = tempRoot()
  const store = new UsageStore({ root, now: () => new Date(2026, 10, 24, 12) })
  store.record('chat', { prompt_tokens: 1200, completion_tokens: 300 })
  store.record('chat', { input_tokens: 800, output_tokens: 200 })
  store.record('refine', { prompt_tokens: 500, completion_tokens: 100 })

  const today = store.today()
  assert.equal(today.date, '2026-11-24')
  assert.deepEqual(today.chat, { in: 2000, out: 500, calls: 2 })
  assert.deepEqual(today.refine, { in: 500, out: 100, calls: 1 })
  assert.deepEqual(today.total, { in: 2500, out: 600, calls: 3 })

  const file = path.join(root, 'data', 'usage', '2026-11-24.json')
  assert.ok(fs.existsSync(file))
})

test('历史按 14 天补零，形状给总览图表', () => {
  const root = tempRoot()
  const store = new UsageStore({ root, now: () => new Date(2026, 10, 24, 12) })
  store.record('chat', { prompt_tokens: 10, completion_tokens: 2 })

  const history = store.history(14)
  assert.equal(history.length, 14)
  assert.equal(history[13].day, '2026-11-24')
  assert.deepEqual(history[13].total, { in: 10, out: 2 })
  assert.deepEqual(history[12].total, { in: 0, out: 0 })
  assert.equal(store.state(14).days, 1)
})

test('没有 usage 或全为 0 的调用不记账', () => {
  const root = tempRoot()
  const store = new UsageStore({ root, now: () => new Date(2026, 10, 24, 12) })
  assert.equal(store.record('chat', null), null)
  assert.equal(store.record('chat', {}), null)
  assert.equal(store.record('chat', { prompt_tokens: 0, completion_tokens: 0 }), null)
  assert.equal(store.state().today.total.calls, 0)
})

test('新实例能读到旧账本', () => {
  const root = tempRoot()
  const now = () => new Date(2026, 10, 24, 12)
  new UsageStore({ root, now }).record('refine', { prompt_tokens: 9, completion_tokens: 3 })
  const again = new UsageStore({ root, now })
  assert.deepEqual(again.today().refine, { in: 9, out: 3, calls: 1 })
})