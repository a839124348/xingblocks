import test from 'node:test'
import assert from 'node:assert/strict'
import { parseFaces, toSegments, faceHint, FACES } from '../src/qq/faces.js'

test('QQ 表情：数字、名字都能解析，文本被清干净', () => {
  const a = parseFaces('你好[face:14]再见')
  assert.equal(a.text, '你好再见')
  assert.deepEqual(a.faces, [{ id: 14, label: '微笑' }])
  assert.deepEqual(a.warnings, [])

  const b = parseFaces('[face:偷笑]好耶')
  assert.equal(b.text, '好耶')
  assert.deepEqual(b.faces, [{ id: 20, label: '偷笑' }])
})

test('QQ 表情：未知名字留在原文并给 warning', () => {
  const r = parseFaces('前[face:不存在]后')
  assert.equal(r.text, '前[face:不存在]后')
  assert.equal(r.faces.length, 0)
  assert.match(r.warnings[0], /未知表情/)
})

test('QQ 表情：转 OneBot 段，Unicode 表情留在文本里', () => {
  const segs = toSegments('a[face:14]b😊')
  assert.deepEqual(segs, [
    { type: 'text', data: { text: 'a' } },
    { type: 'face', data: { id: '14' } },
    { type: 'text', data: { text: 'b😊' } },
  ])
})

test('QQ 表情：提示里带常用表情', () => {
  const h = faceHint()
  assert.match(h, /\[face:14\]微笑/)
  assert.ok(Object.keys(FACES).length >= 20)
})