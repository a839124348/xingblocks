import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { emptyLibrary, addSticker, removeSticker, findSticker, saveLibrary, loadLibrary, stickerHint, buildOutgoing } from '../src/qq/stickers.js'

// 1x1 透明 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64')

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

test('表情库：导入、命名、查找、提示', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickers-'))
  const file = path.join(dir, 'stickers.json')
  try {
    let lib = emptyLibrary()
    lib = addSticker(lib, { dir, filename: 'cat.png', data: PNG, name: '猫猫大笑', tags: ['开心', '大笑'], desc: '猫张嘴笑' }).lib
    lib = addSticker(lib, { dir, filename: 'ok.png', data: PNG, name: '收到', tags: ['OK'] }).lib
    saveLibrary(file, lib)

    const again = loadLibrary(file)
    assert.equal(again.items.length, 2)
    assert.ok(findSticker(again, '猫猫大笑'))
    assert.ok(findSticker(again, '收到'))
    assert.equal(findSticker(again, '不存在'), null)

    const hint = stickerHint(again)
    assert.match(hint, /\[sticker:猫猫大笑\]/)
    assert.match(hint, /开心\/大笑/)
  } finally { rmTree(dir) }
})

test('表情库：重名、非图片、超限都拒', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickers2-'))
  try {
    let lib = emptyLibrary()
    lib = addSticker(lib, { dir, filename: 'a.png', data: PNG, name: '同一个' }).lib
    assert.throws(() => addSticker(lib, { dir, filename: 'b.png', data: PNG, name: '同一个' }), /已存在/)
    assert.throws(() => addSticker(lib, { dir, filename: 'x.txt', data: Buffer.from('hello'), name: '文本' }), /只收/)
    assert.throws(() => addSticker(lib, { dir, filename: 'x.png', data: Buffer.from('not a png'), name: '假图' }), /不像/)
    assert.throws(() => addSticker(lib, { dir, filename: 'big.png', data: Buffer.alloc(2 * 1024 * 1024 + 1), name: '大图' }), /2MB/)
  } finally { rmTree(dir) }
})

test('表情库：删掉表情连带删文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickers3-'))
  try {
    let lib = emptyLibrary()
    const r = addSticker(lib, { dir, filename: 'a.png', data: PNG, name: '临时' })
    lib = r.lib
    const file = path.join(dir, r.item.file)
    assert.ok(fs.existsSync(file))
    lib = removeSticker(lib, r.item.id, { dir }).lib
    assert.equal(lib.items.length, 0)
    assert.ok(!fs.existsSync(file))
  } finally { rmTree(dir) }
})

test('表情库：回复拆段，文本/原生表情/图片表情混排', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickers4-'))
  try {
    let lib = emptyLibrary()
    lib = addSticker(lib, { dir, filename: 'cat.png', data: PNG, name: '猫猫大笑' }).lib
    const r = buildOutgoing('你好[face:14][sticker:猫猫大笑]', { lib, dir })
    assert.equal(r.warnings.length, 0)
    assert.deepEqual(r.segments, [
      { type: 'text', data: { text: '你好' } },
      { type: 'face', data: { id: '14' } },
      { type: 'image', data: { file: 'file:///' + path.join(dir, lib.items[0].file).replace(/\\/g, '/') } },
    ])
  } finally { rmTree(dir) }
})

test('表情库：未知图片表情留在原文并 warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickers5-'))
  try {
    const r = buildOutgoing('前[sticker:没有]后', { lib: emptyLibrary(), dir })
    assert.equal(r.segments.length, 1)
    assert.equal(r.segments[0].data.text, '前[sticker:没有]后')
    assert.match(r.warnings[0], /未知图片表情/)
  } finally { rmTree(dir) }
})