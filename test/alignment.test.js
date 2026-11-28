import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendArchiveLog,
  appendArchivePatchToDir,
  dedupeArchiveSections,
  deleteArchiveSection,
  listArchiveSections,
  setProjectStatusFile,
  updateArchiveSection,
  writeArchiveText,
} from '../src/work/alignment.js'
import { lastWriteRun } from '../src/work/write-journal.js'

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xing-alignment-'))
}

const BASE = [
  '<!-- PROTECTED: project-archive; do not delete -->',
  '# 演示',
  '',
  '状态：🟡 进行中',
  '',
  '## 九、当前状态',
  '旧状态',
  '',
  '## 追加日志',
  '- 旧日志',
  '',
].join('\n')

test('Alignment：按节更新保留其它节和保护头', () => {
  const next = updateArchiveSection(BASE, '九、当前状态', '新状态')
  assert.match(next, /PROTECTED: project-archive/)
  assert.match(next, /## 九、当前状态\n新状态/)
  assert.match(next, /- 旧日志/)
  assert.doesNotMatch(next, /旧状态\n/)
})

test('Alignment：update_section 可以改 ### 子节，且不吞后面的兄弟节', () => {
  const text = [
    '# 演示',
    '',
    '## 十一、本轮交付',
    '### 11.1 做了什么',
    'A',
    '',
    '### 11.2 怎么验证',
    '旧验证',
    '',
    '### 11.3 还欠什么',
    'C',
    '',
    '## 十二、附录',
    'D',
    '',
  ].join('\n')
  const next = updateArchiveSection(text, '11.2 怎么验证', '新验证')
  assert.match(next, /### 11.1 做了什么\nA/)
  assert.match(next, /### 11.2 怎么验证\n新验证/)
  assert.match(next, /### 11.3 还欠什么\nC/)
  assert.match(next, /## 十二、附录\nD/)
  assert.doesNotMatch(next, /旧验证/)
})

test('Alignment：追加日志只追加，不改旧日志', () => {
  const next = appendArchiveLog(BASE, '- 新日志')
  assert.match(next, /- 旧日志/)
  assert.match(next, /- 新日志/)
  assert.ok(next.indexOf('- 新日志') > next.indexOf('- 旧日志'))
})

test('Alignment：重复标题可列出 occurrence，并按第几个更新/删除', () => {
  const text = [
    '# 演示',
    '',
    '## 十、重复节',
    'A',
    '',
    '## 十、重复节',
    'B',
    '',
    '## 十一、保留节',
    'C',
    '',
  ].join('\n')
  const sections = listArchiveSections(text)
  const dup = sections.filter((s) => s.title === '十、重复节')
  assert.equal(dup.length, 2)
  assert.equal(dup[0].occurrence, 1)
  assert.equal(dup[1].occurrence, 2)
  assert.equal(dup[0].duplicate, true)

  const updated = updateArchiveSection(text, '十、重复节', 'B2', { occurrence: 2 })
  assert.match(updated, /## 十、重复节\nA/)
  assert.match(updated, /## 十、重复节\nB2/)
  const deleted = deleteArchiveSection(text, '十、重复节', { occurrence: 2 })
  assert.match(deleted, /## 十、重复节\nA/)
  assert.doesNotMatch(deleted, /## 十、重复节\nB/)
  assert.match(deleted, /## 十一、保留节\nC/)
})
test('Alignment：当前状态的作废变体可删，正式“当前状态”仍保护', () => {
  const text = [
    '# 演示',
    '',
    '## 九、当前状态',
    '正式',
    '',
    '## 九、当前状态（重复占位 · 已作废）',
    '废弃',
    '',
  ].join('\n')
  assert.throws(() => deleteArchiveSection(text, '九、当前状态'), /不允许删除/)
  const out = deleteArchiveSection(text, '九、当前状态（重复占位 · 已作废）')
  assert.match(out, /## 九、当前状态\n正式/)
  assert.doesNotMatch(out, /重复占位/)
})

test('Alignment：不同编号的同名状态节，只保护正文最多的最后一份', () => {
  const text = [
    '# 演示',
    '',
    '## 九、当前状态',
    '正式状态，包含完整实测数据。',
    '',
    '## 八、当前状态',
    '历史占位，不承载数据。',
    '',
    '## 十、落地形态',
    '保留节',
    '',
  ].join('\n')
  const sections = listArchiveSections(text)
  const status = sections.filter((s) => s.protected)
  assert.equal(status.length, 2)
  assert.equal(status[0].sameNameTotal, 2)
  assert.equal(status[0].duplicate, false, '完整标题不同，但同名总数应单独标出')

  const deleted = deleteArchiveSection(text, '八、当前状态')
  assert.match(deleted, /## 九、当前状态\n正式状态/)
  assert.doesNotMatch(deleted, /历史占位/)
  assert.match(deleted, /## 十、落地形态\n保留节/)
  assert.throws(() => deleteArchiveSection(text, '九、当前状态'), /内容最多|最后一节/)

  const deduped = dedupeArchiveSections(text, '八、当前状态')
  assert.match(deduped, /## 九、当前状态\n正式状态/)
  assert.doesNotMatch(deduped, /历史占位/)
  assert.match(deduped, /## 十、落地形态\n保留节/)
})

test('Alignment：唯一写入口备份、原子写，内容没变不写', () => {
  const root = tmp()
  try {
    fs.writeFileSync(path.join(root, 'project.md'), BASE, 'utf8')
    const r1 = appendArchivePatchToDir(root, '- 结算日志', { runId: 'run-a' })
    assert.equal(r1.changed, true)
    assert.ok(r1.backup)
    assert.ok(fs.existsSync(path.join(root, r1.backup)))
    assert.match(fs.readFileSync(path.join(root, 'project.md'), 'utf8'), /- 结算日志/)
    assert.equal(lastWriteRun(root), '', '平台档案写入不能混进 agent 的撤销运行')

    const before = fs.readFileSync(path.join(root, 'project.md'), 'utf8')
    const r2 = writeArchiveText(root, before, { runId: 'run-b' })
    assert.equal(r2.changed, false)
    assert.equal(r2.backup, '')
    assert.equal(fs.readFileSync(path.join(root, 'project.md'), 'utf8'), before)

    setProjectStatusFile(root, '✅ 已完结')
    assert.match(fs.readFileSync(path.join(root, 'project.md'), 'utf8'), /状态：✅ 已完结/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})