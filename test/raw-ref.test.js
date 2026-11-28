import test from 'node:test'
import assert from 'node:assert/strict'
import { formatRawRef, makeRawRef, normalizeRawRefs, parseRawRef } from '../src/work/raw-ref.js'

test('RawRef：work/main 往返，项目 ID 会编码', () => {
  const work = makeRawRef({ source: 'work', id: 't-1', projectId: '星枢 项目', at: '2026-11-27T01:00:00Z' })
  const text = formatRawRef(work)
  assert.equal(text, 'work:%E6%98%9F%E6%9E%A2%20%E9%A1%B9%E7%9B%AE:t-1')
  const back = parseRawRef(text)
  assert.equal(back.source, 'work')
  assert.equal(back.projectId, '星枢 项目')
  assert.equal(back.id, 't-1')

  const main = formatRawRef(makeRawRef({ source: 'main', id: 'm-9' }))
  assert.equal(main, 'main::m-9')
  assert.equal(parseRawRef(main).source, 'main')
  assert.equal(parseRawRef(main).id, 'm-9')
})

test('RawRef：旧裸 id 按 work 兼容，normalize 去重并补项目', () => {
  const refs = normalizeRawRefs(['t-1', 't-1', 'work:P-1:t-2', { source: 'main', id: 'm-1' }], {
    source: 'work',
    projectId: 'P-1',
  })
  assert.equal(refs.length, 3)
  assert.equal(refs[0].projectId, 'P-1')
  assert.equal(refs[1].id, 't-2')
  assert.equal(refs[2].source, 'main')
})