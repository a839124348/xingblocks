import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { applyCandidate } from '../src/refine/library.js'
import { WorkService } from '../src/work/service.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE = path.resolve(ROOT, '..', 'AI-SF-14-开源记忆系统-MVP', 'src')
const hasCore = fs.existsSync(path.join(CORE, 'chain.js'))
const require = createRequire(import.meta.url)

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-lib-'))
}

function fakeChainStore() {
  const chains = new Map()
  return {
    chains,
    get(name) { return chains.get(name) || null },
    create(name, parent) {
      const c = { name, parent, nodes: [] }
      chains.set(name, c)
      return { ok: true, existed: false, chain: c }
    },
    append(name, node) {
      const c = chains.get(name)
      if (!c) return { ok: false, error: 'no chain' }
      c.nodes.push(node)
      return { ok: true, added: 1, total: c.nodes.length }
    },
  }
}

test('图书管理员：accepted 链节点写进默认根，重名跳过', () => {
  const item = {
    id: 'r-1',
    status: 'accepted',
    payload: {
      chainNodes: [{
        chain: '项目链',
        title: '主会话接入',
        state: '已完成',
        outcome: 'done',
        decisions: [{ d: '用轴程', why: '边界清楚', rejected: ['塞 serve.js'] }],
        rawIds: ['t-1'],
      }],
    },
  }
  const store = fakeChainStore()
  const r = applyCandidate(item, { chainStore: store })
  assert.equal(r.ok, true)
  assert.equal(r.writtenNodes, 1)
  assert.ok(store.chains.get('项目'))
  const node = store.chains.get('项目').nodes[0]
  assert.match(node.text, /主会话接入/)
  assert.match(node.text, /原因：边界清楚/)
  assert.match(node.text, /否掉：塞 serve\.js/)

  const again = applyCandidate(item, { chainStore: store })
  assert.equal(again.writtenNodes, 0)
  assert.equal(again.skippedNodes, 1)
  assert.match(again.warnings.join('；'), /同名节点/)
})

test('图书管理员：项目链挂到「项目」根，不造新根', () => {
  const item = {
    id: 'r-project-chain',
    status: 'accepted',
    payload: {
      chainNodes: [{
        chain: '项目链-P-1',
        title: '完成输入法第一版',
        state: '已完成',
        outcome: 'done',
        decisions: [],
        rawIds: ['t-1'],
      }],
    },
  }
  const store = fakeChainStore()
  const r = applyCandidate(item, { chainStore: store })
  assert.equal(r.ok, true)
  assert.equal(r.writtenNodes, 1)
  const chain = store.chains.get('项目链-P-1')
  assert.ok(chain)
  assert.equal(chain.parent, '项目')
  assert.equal(chain.nodes[0].refs[0], 't-1')
})

test('图书管理员：RawRef 落成带来源的 refs，旧裸 id 仍然兼容', () => {
  const item = {
    id: 'r-rawref',
    status: 'accepted',
    payload: {
      chainNodes: [{
        chain: '项目链-P-1',
        title: '带来源的引用',
        state: '已完成',
        outcome: 'done',
        decisions: [],
        rawIds: ['t-1'],
        rawRefs: [{ source: 'work', id: 't-1', projectId: 'P-1', at: '2026-11-27T01:00:00Z' }],
      }],
    },
  }
  const store = fakeChainStore()
  const r = applyCandidate(item, { chainStore: store })
  assert.equal(r.ok, true)
  const node = store.chains.get('项目链-P-1').nodes[0]
  assert.deepEqual(node.refs, ['work:P-1:t-1'])
})

test('图书管理员：链节点带 refs 和 projectDir，能回原文', () => {
  const item = {
    id: 'r-refs',
    status: 'accepted',
    payload: {
      chainNodes: [{
        chain: '项目',
        title: '段压缩',
        state: '进行中',
        goalId: 'G-1',
        goal: '段压缩',
        outcome: 'active',
        decisions: [],
        artifacts: [],
        rawIds: ['t-1', 't-2'],
      }],
    },
  }
  const store = fakeChainStore()
  const r = applyCandidate(item, { chainStore: store, projectDir: 'D:/项目/示例' })
  assert.equal(r.ok, true)
  const node = store.chains.get('项目').nodes[0]
  assert.deepEqual(node.refs, ['t-1', 't-2'])
  assert.equal(node.projectDir, path.resolve('D:/项目/示例'))
})

test('图书管理员：规则进项目规则卡，档案补丁进 project.md', () => {
  const root = tmp()
  try {
    const work = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    work.create(dir, { id: 'P-1', title: '演示' })
    const item = {
      id: 'r-2',
      status: 'accepted',
      payload: {
        chainNodes: [],
        rulesDelta: { add: [{ level: 'must', when: '改主会话', do: '走 MainService' }], replace: [], retire: [] },
        archivePatch: '### 通用提炼\n- 写库测试',
      },
    }
    const r = applyCandidate(item, { projectDir: dir })
    assert.equal(r.ok, true)
    assert.equal(r.writtenRules, 1)
    assert.equal(r.archiveUpdated, true)

    const rules = JSON.parse(fs.readFileSync(path.join(dir, 'project.rules.json'), 'utf8'))
    assert.equal(rules.rules.length, 1)
    assert.equal(rules.rules[0].level, 'must')
    assert.equal(rules.rules[0].status, 'pending')
    assert.equal(rules.rules[0].source, 'refine:r-2')

    const md = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    assert.match(md, /通用提炼/)
    assert.match(md, /写库测试/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('图书管理员：没 accepted 不能写；规则没 projectDir 只跳过不炸', () => {
  assert.throws(() => applyCandidate({ id: 'x', status: 'pending', payload: {} }), /accepted/)
  const r = applyCandidate({
    id: 'r-3',
    status: 'accepted',
    payload: { chainNodes: [], rules: [{ level: 'must', when: 'x', do: 'y' }] },
  }, { chainStore: fakeChainStore() })
  assert.equal(r.ok, true)
  assert.equal(r.writtenRules, 0)
  assert.equal(r.skippedRules, 1)
  assert.match(r.warnings.join('；'), /需要项目规则卡/)
})

test('图书管理员：节点够 5 节时带回 headerChains', () => {
  const store = fakeChainStore()
  store.create('学习', '核星')
  for (let i = 1; i <= 4; i++) store.chains.get('学习').nodes.push({ t: '2026-11-20 10:0' + i, text: '第' + i + '节' })
  const append = store.append
  store.append = (name, node) => {
    const r = append(name, node)
    return { ...r, needHeader: r.total >= 5 }
  }
  const r = applyCandidate({
    id: 'r-6',
    status: 'accepted',
    payload: { chainNodes: [{ chain: '学习', title: '第五节' }] },
  }, { chainStore: store })
  assert.equal(r.writtenNodes, 1)
  assert.deepEqual(r.headerChains, ['学习'])
})

test('图书管理员：项目链一天一节点，同一天多目标合并', { skip: !hasCore }, () => {
  const data = tmp()
  try {
    const { ChainStore } = require(path.join(CORE, 'chain.js'))
    const store = new ChainStore(data)
    store.create('学习', '核星')
    store.create('项目链-P-1', '项目')
    const item = (id, title) => ({
      id,
      status: 'accepted',
      payload: { chainNodes: [{ chain: '项目链-P-1', title, state: '完成', outcome: 'done' }] },
    })
    const r1 = applyCandidate(item('r-p1', '目标一'), { chainStore: store })
    assert.equal(r1.writtenNodes, 1)
    const r2 = applyCandidate(item('r-p2', '目标二'), { chainStore: store })
    assert.equal(r2.writtenNodes, 0)
    assert.equal(r2.mergedNodes, 1)
    const nodes = store.get('项目链-P-1').nodes
    assert.equal(nodes.length, 1)
    assert.match(nodes[0].text, /目标一/)
    assert.match(nodes[0].text, /目标二/)
    assert.equal(nodes[0].mergeCount, 2)
  } finally {
    fs.rmSync(data, { recursive: true, force: true })
  }
})

test('图书管理员：日常同一天只留一条，合并来源并先备份', { skip: !hasCore }, () => {
  const data = tmp()
  try {
    const { ChainStore } = require(path.join(CORE, 'chain.js'))
    const store = new ChainStore(data)
    store.create('日常', '核星')
    const backupDir = path.join(data, '_backup', 'links')
    const countBackups = () => fs.existsSync(backupDir) ? fs.readdirSync(backupDir).length : 0

    const r1 = applyCandidate({
      id: 'r-4',
      status: 'accepted',
      payload: { chainNodes: [{ chain: '日常', title: '上午写代码', state: '完成', rawIds: ['raw-1'] }] },
    }, { chainStore: store })
    assert.equal(r1.writtenNodes, 1)
    assert.equal(store.get('日常').nodes.length, 1)
    const before = countBackups()

    const r2 = applyCandidate({
      id: 'r-5',
      status: 'accepted',
      payload: { chainNodes: [{ chain: '日常', title: '下午调索引', state: '完成', rawIds: ['raw-2'] }] },
    }, { chainStore: store })
    const nodes = store.get('日常').nodes
    assert.equal(r2.writtenNodes, 0)
    assert.equal(r2.mergedNodes, 1)
    assert.equal(r2.applied, 1)
    assert.equal(nodes.length, 1)
    assert.match(nodes[0].text, /上午写代码/)
    assert.match(nodes[0].text, /下午调索引/)
    assert.deepEqual(nodes[0].refs, ['raw-1', 'raw-2'])
    assert.equal(nodes[0].mergeCount, 2)
    assert.equal(countBackups(), before + 1)
  } finally {
    fs.rmSync(data, { recursive: true, force: true })
  }
})

test('图书管理员：非日常/非项目链不按天合并', { skip: !hasCore }, () => {
  const data = tmp()
  try {
    const { ChainStore } = require(path.join(CORE, 'chain.js'))
    const store = new ChainStore(data)
    store.create('学习', '核星')
    const item = (id, title) => ({
      id,
      status: 'accepted',
      payload: { chainNodes: [{ chain: '学习', title, state: '完成' }] },
    })
    applyCandidate(item('r-6', '上午写代码'), { chainStore: store })
    const r = applyCandidate(item('r-7', '下午调索引'), { chainStore: store })
    assert.equal(r.writtenNodes, 1)
    assert.equal(r.mergedNodes, 0)
    assert.equal(store.get('学习').nodes.length, 2)
  } finally {
    fs.rmSync(data, { recursive: true, force: true })
  }
})