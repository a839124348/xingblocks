import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProject, openProject, pathsOf, scanProjects, findProject, saveRules, saveCurrent, MD_PROTECTED, currentDoc } from '../src/work/project.js'
import { emptyRules, addRule } from '../src/work/rules.js'
import { newGoal, startGoal } from '../src/work/goals.js'

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingwork-'))
}

test('项目文件夹：新建后三样齐全，档案带保护头', () => {
  const root = tmpRoot()
  const dir = path.join(root, 'DemoProject')
  try {
    const r = createProject(dir, { id: 'P-1', title: '演示项目' })
    assert.equal(r.ok, true)
    assert.ok(fs.existsSync(r.paths.archive))
    assert.ok(fs.existsSync(r.paths.rules))
    assert.ok(fs.existsSync(r.paths.current))
    assert.ok(fs.existsSync(r.paths.transcript))
    assert.ok(fs.existsSync(r.paths.checkpoints))
    const md = fs.readFileSync(r.paths.archive, 'utf8')
    assert.ok(md.startsWith(MD_PROTECTED))
    assert.match(md, /# 演示项目/)
    assert.match(md, /项目编号：P-1/)
    const rules = JSON.parse(fs.readFileSync(r.paths.rules, 'utf8'))
    assert.equal(rules._protected, true)
    assert.deepEqual(rules.rules, [])
    const cur = JSON.parse(fs.readFileSync(r.paths.current, 'utf8'))
    assert.equal(cur.projectId, 'P-1')
    assert.equal(cur.current, null)
  } finally { rmTree(root) }
})

test('项目文件夹：重开能读回规则和目标，坏 JSON 被拦住', () => {
  const root = tmpRoot()
  const dir = path.join(root, 'DemoProject')
  try {
    const r = createProject(dir, { id: 'P-1', title: '演示项目' })
    let rules = addRule(emptyRules(), { id: 'R-001', level: 'never', when: '任何时候', do: '不要删项目档案' })
    saveRules(dir, rules)

    let cur = currentDoc({ projectId: 'P-1', sessionId: 's-1' })
    cur = startGoal(cur, newGoal({ id: 'G-1', title: '做第一版' }))
    saveCurrent(dir, cur)

    const again = openProject(dir)
    assert.equal(again.rules.rules.length, 1)
    assert.equal(again.current.current.id, 'G-1')
    assert.equal(again.rules.rules[0].level, 'never')

    fs.writeFileSync(pathsOf(dir).rules, '{坏的', 'utf8')
    assert.throws(() => openProject(dir), /规则卡不是合法 JSON/)
  } finally { rmTree(root) }
})

test('项目目录：按需扫描和查找，不常驻', () => {
  const root = tmpRoot()
  try {
    createProject(path.join(root, 'AlphaProj'), { id: 'A-1', title: '阿尔法项目' })
    createProject(path.join(root, 'BetaProj'), { id: 'B-1', title: '贝塔项目' })
    const all = scanProjects(root)
    assert.equal(all.length, 2)
    assert.ok(all.some((p) => p.id === 'A-1' && p.title === '阿尔法项目'))

    const hit = findProject(root, '阿尔法')
    assert.equal(hit.length, 1)
    assert.equal(hit[0].id, 'A-1')

    assert.deepEqual(findProject(root, '不存在的项目'), [])
  } finally { rmTree(root) }
})