import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildApprovalPreview } from '../src/agent/preview.js'

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-preview-'))
}

test('审批预览：edit_file 显示增减行', () => {
  const p = buildApprovalPreview('edit_file', {
    path: 'src/a.js',
    oldText: 'a\nb\nc',
    newText: 'a\nB\nc',
  })
  assert.match(p, /修改 src\/a\.js/)
  assert.match(p, /- b/)
  assert.match(p, /\+ B/)
})

test('审批预览：write_file 覆盖时对比旧内容，新建时标明', () => {
  const root = tmp()
  try {
    fs.mkdirSync(path.join(root, 'src'))
    fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'old line\n', 'utf8')
    const changed = buildApprovalPreview('write_file', { path: 'src/a.txt', content: 'new line\n' }, { root })
    assert.match(changed, /覆盖 src\/a\.txt/)
    assert.match(changed, /- old line/)
    assert.match(changed, /\+ new line/)

    const created = buildApprovalPreview('write_file', { path: 'src/b.txt', content: 'hello\n' }, { root })
    assert.match(created, /新建 src\/b\.txt/)
    assert.match(created, /\+ hello/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('审批预览：delete_file 显示大小和备份提示', () => {
  const root = tmp()
  try {
    fs.writeFileSync(path.join(root, 'x.txt'), '12345', 'utf8')
    const p = buildApprovalPreview('delete_file', { path: 'x.txt' }, { root })
    assert.match(p, /删除文件 x\.txt（5 字节）/)
    assert.match(p, /备份/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('审批预览：命令/脚本/MCP 显示要执行什么', () => {
  assert.match(buildApprovalPreview('run_command', { command: 'npm', args: ['test'] }), /npm test/)
  assert.match(buildApprovalPreview('run_node', { script: 'scripts/build.mjs' }), /scripts\/build\.mjs/)
  assert.match(buildApprovalPreview('mcp_call', { server: 'files', tool: 'read' }), /files \/ read/)
})

test('审批预览：不读项目外文件，超长会截断', () => {
  const root = tmp()
  const outside = tmp()
  try {
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET\n', 'utf8')
    const p = buildApprovalPreview('write_file', { path: '../' + path.basename(outside) + '/secret.txt', content: 'x' }, { root })
    assert.ok(!p.includes('TOP SECRET'))

    const long = Array.from({ length: 200 }, (_, i) => 'line ' + i).join('\n')
    const clipped = buildApprovalPreview('write_file', { path: 'long.txt', content: long }, { root })
    assert.ok(clipped.length <= 6200, String(clipped.length))
    assert.match(clipped, /省略|截断/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})