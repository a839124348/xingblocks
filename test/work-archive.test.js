import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WorkService } from '../src/work/service.js'
import { runProjectArchiveTool } from '../src/work/archive-tool.js'

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

test('项目档案：按节更新，保留保护头和其它节', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-archive-'))
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'A-1', title: '档案' })
    const r = runProjectArchiveTool({
      action: 'update_section',
      section: '九、当前状态',
      content: '- 引擎测试 36/36\n- 词表 91 条，其中单字 35 条',
    }, { service: svc, runId: 'run-archive' })
    assert.equal(r.data.ok, true)
    const md = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    assert.match(md, /^<!-- PROTECTED: project-archive/m)
    assert.match(md, /## 九、当前状态\n- 引擎测试 36\/36/)
    assert.match(md, /## 十、落地形态/)
    assert.ok(fs.existsSync(path.join(dir, '.session', 'backups', 'run-archive', 'project.md')))
  } finally { rmTree(root) }
})

test('项目档案：删除整节要 confirm，保护节不允许删', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-archive-del-'))
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'A-3', title: '删除节' })
    runProjectArchiveTool({
      action: 'add_section',
      section: '临时节',
      content: '这一段要删掉',
    }, { service: svc, runId: 'run-d1' })

    assert.throws(() => runProjectArchiveTool({
      action: 'delete_section',
      section: '临时节',
    }, { service: svc }), /confirm/)
    const listed = runProjectArchiveTool({ action: 'list_sections' }, { service: svc })
    assert.match(listed.text, /九、当前状态/)
    assert.match(listed.text, /临时节/)
    assert.throws(() => runProjectArchiveTool({
      action: 'delete_section',
      section: '九、当前状态',
      confirm: true,
    }, { service: svc }), /不允许删除/)

    const r = runProjectArchiveTool({
      action: 'delete_section',
      section: '临时节',
      confirm: true,
    }, { service: svc, runId: 'run-d2' })
    assert.match(r.text, /已删除项目档案节/)
    const md = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    assert.doesNotMatch(md, /## 临时节/)
    assert.doesNotMatch(md, /这一段要删掉/)
    assert.match(md, /## 九、当前状态/)
    assert.match(md, /^<!-- PROTECTED: project-archive/m)
  } finally { rmTree(root) }
})

test('项目档案：重复标题可合并成一条，update 不存在的节会报错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-archive-dedupe-'))
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'A-4', title: '合并重复' })
    runProjectArchiveTool({ action: 'add_section', section: '重复节', content: '旧内容' }, { service: svc, runId: 'run-dup1' })
    runProjectArchiveTool({ action: 'add_section', section: '重复节', content: '新内容' }, { service: svc, runId: 'run-dup2' })
    assert.throws(() => runProjectArchiveTool({
      action: 'update_section',
      section: '不存在的节',
      content: 'x',
    }, { service: svc }), /add_section/)
    assert.throws(() => runProjectArchiveTool({
      action: 'dedupe_sections',
      section: '重复节',
    }, { service: svc }), /confirm/)
    const r = runProjectArchiveTool({
      action: 'dedupe_sections',
      section: '重复节',
      keep: 'last',
      confirm: true,
    }, { service: svc, runId: 'run-dup3' })
    assert.match(r.text, /已合并重复项目档案节/)
    const md = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    assert.equal((md.match(/## 重复节/g) || []).length, 1)
    assert.match(md, /## 重复节\n新内容/)
    assert.doesNotMatch(md, /## 重复节\n旧内容/)
  } finally { rmTree(root) }
})

test('项目档案：同名不同编号的当前状态可合并，保留正文最多的一份', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-archive-status-'))
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'A-5', title: '状态合并' })
    runProjectArchiveTool({
      action: 'update_section',
      section: '九、当前状态',
      content: '正式状态，包含完整实测数据。',
    }, { service: svc, runId: 'run-s1' })
    runProjectArchiveTool({
      action: 'add_section',
      section: '八、当前状态',
      content: '历史占位，不承载数据。',
    }, { service: svc, runId: 'run-s2' })
    const r = runProjectArchiveTool({
      action: 'dedupe_sections',
      section: '当前状态',
      confirm: true,
    }, { service: svc, runId: 'run-s3' })
    assert.match(r.text, /已合并重复项目档案节/)
    const md = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    assert.equal((md.match(/^## .*当前状态$/gm) || []).length, 1)
    assert.match(md, /## 九、当前状态\n正式状态/)
    assert.doesNotMatch(md, /历史占位/)
  } finally { rmTree(root) }
})

test('项目档案：追加日志不覆盖旧日志', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-archive-log-'))
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'A-2', title: '日志' })
    runProjectArchiveTool({ action: 'append_log', text: '第一条' }, { service: svc, runId: 'run-l1' })
    runProjectArchiveTool({ action: 'append_log', text: '第二条' }, { service: svc, runId: 'run-l2' })
    const md = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    assert.match(md, /## 追加日志[\s\S]*第一条[\s\S]*第二条/)
    assert.equal((md.match(/## 追加日志/g) || []).length, 1)
  } finally { rmTree(root) }
})