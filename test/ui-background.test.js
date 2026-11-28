import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BackgroundStore } from '../src/ui/background.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=',
  'base64',
)

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-bg-'))
}

test('背景图：保存、公开 URL、读文件、更新滑块', () => {
  const root = tmp()
  try {
    const store = new BackgroundStore({ root })
    assert.equal(store.public('default'), null)
    const bg = store.set('default', { filename: 'a.png', data: PNG, opacity: 0.3, dim: 0.5, blur: 2 })
    assert.match(bg.url, /\/api\/ui\/background\/file\?theme=default/)
    assert.equal(bg.opacity, 0.3)
    const file = store.filePath('default')
    assert.ok(fs.existsSync(file))
    const updated = store.update('default', { opacity: 0.6, blur: 8 })
    assert.equal(updated.opacity, 0.6)
    assert.equal(updated.blur, 8)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('背景图：移除会删文件', () => {
  const root = tmp()
  try {
    const store = new BackgroundStore({ root })
    store.set('ocean', { filename: 'a.png', data: PNG })
    const file = store.filePath('ocean')
    assert.ok(fs.existsSync(file))
    store.remove('ocean')
    assert.equal(store.public('ocean'), null)
    assert.equal(fs.existsSync(file), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('背景图：非图片/超大拒绝', () => {
  const root = tmp()
  try {
    const store = new BackgroundStore({ root })
    assert.throws(() => store.set('default', { filename: 'a.gif', data: PNG }), /只收/)
    assert.throws(() => store.set('default', { filename: 'a.png', data: Buffer.from('no') }), /不像/)
    assert.throws(() => store.set('default', {
      filename: 'a.png',
      data: Buffer.alloc(5 * 1024 * 1024 + 1),
    }), /5MB/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})