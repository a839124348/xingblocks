import test from 'node:test'
import assert from 'node:assert/strict'
import { HISTORY_LIMIT, trimForStorage } from '../src/history-policy.mjs'

test('历史：不超上限时原样返回', () => {
  const list = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]
  assert.equal(trimForStorage(list), list, '没超上限应返回同一个数组（不复制）')
})

test('历史：超上限整段裁到一半，不是滑一格', () => {
  const n = HISTORY_LIMIT + 1
  const list = Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: String(i) }))
  const out = trimForStorage(list)
  assert.equal(out.length, Math.floor(HISTORY_LIMIT * 0.5))
  // 保留的是最后几条（最新）
  assert.equal(out.at(-1).content, String(n - 1))
})

test('历史：裁完再攒够上限才会再裁一次', () => {
  const list = Array.from({ length: HistoryLimit() }, (_, i) => ({ role: 'user', content: String(i) }))
  assert.equal(trimForStorage(list).length, list.length, '刚好等于上限不该裁')
})

function HistoryLimit() {
  return HISTORY_LIMIT
}