import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingblocks-settings-'))
const file = path.join(root, 'settings.json')
process.env.XINGBLOCKS_SETTINGS = file
process.env.APPDATA = root
delete process.env.DEEPSEEK_API_KEY
delete process.env.TEST_X_KEY

const mod = await import(pathToFileURL(path.resolve('src/settings.js')).href + '?t=' + Date.now())
const { loadSettings, saveModel, addModel, selectModel, deleteModel, saveWeb, saveSubagent, saveMain, publicModel, publicModels, publicWeb, publicSubagent, publicMain, resolveModelKey } = mod

test('模型设置：保存 key、只回显末四位、能解析到', () => {
  saveModel({
    baseURL: 'https://api.example.com/v1',
    model: 'example-chat',
    apiKey: 'sk-test-1234',
    timeoutMs: 30000,
  })
  const s = loadSettings()
  assert.equal(s.model.baseURL, 'https://api.example.com/v1')
  assert.equal(s.model.model, 'example-chat')
  const pub = publicModel(s)
  assert.equal(pub.configured, true)
  assert.equal(pub.hasKey, true)
  assert.equal(pub.keyHint, '••••1234')
  assert.equal('apiKey' in pub, false)
  assert.equal(resolveModelKey(s.model).key, 'sk-test-1234')
  assert.equal(resolveModelKey(s.model).source, 'settings')
})

test('模型设置：留空 key 不清旧 key，clearKey 才清', () => {
  saveModel({ model: 'example-chat-2' })
  assert.equal(resolveModelKey(loadSettings().model).key, 'sk-test-1234')
  saveModel({ clearKey: true })
  assert.equal(publicModel().hasKey, false)
  assert.equal(publicModel().configured, false)
})

test('模型设置：环境变量可作为 key 来源', () => {
  process.env.TEST_X_KEY = 'env-key-9999'
  saveModel({ apiKeyEnv: 'TEST_X_KEY' })
  const found = resolveModelKey(loadSettings().model)
  assert.equal(found.key, 'env-key-9999')
  assert.equal(found.source, 'env')
  assert.equal(publicModel().configured, true)
  delete process.env.TEST_X_KEY
})

test('模型设置：地址/模型名非法会被拒', () => {
  assert.throws(() => saveModel({ baseURL: 'ftp://nope' }), /http/)
  assert.throws(() => saveModel({ model: '   ' }), /模型名/)
})

test('多套模型配置：新增、切换、删除，公开状态带 active', () => {
  const before = loadSettings().models.length
  const added = addModel({
    name: 'Kimi',
    baseURL: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    apiKey: 'sk-kimi-5678',
  })
  assert.equal(added.models.length, before + 1)
  const id = added.activeModelId
  assert.equal(added.model.model, 'moonshot-v1-8k')
  const pub = publicModels(added)
  const active = pub.find((m) => m.id === id)
  assert.equal(active.active, true)
  assert.equal(active.keyHint, '••••5678')
  assert.equal('apiKey' in active, false)

  const defaultId = pub.find((m) => m.id !== id).id
  const switched = selectModel(defaultId)
  assert.equal(switched.activeModelId, defaultId)
  assert.equal(switched.model.id, defaultId)

  const removed = deleteModel(id)
  assert.equal(removed.models.length, before)
})

test('子代理设置：可指定已保存模型，也可跟随主模型', () => {
  const before = loadSettings()
  const fallbackId = before.activeModelId
  const added = addModel({
    name: 'SubModel',
    baseURL: 'https://api.example.com/v1',
    model: 'sub-chat',
    apiKey: 'sk-sub-9999',
  })
  const subId = added.activeModelId
  const saved = saveSubagent({ modelId: subId })
  assert.equal(saved.subagent.modelId, subId)
  const pub = publicSubagent(saved)
  assert.equal(pub.configured, true)
  assert.equal(pub.modelName, 'SubModel')
  assert.equal(pub.followMain, false)

  const reset = saveSubagent({ modelId: '' })
  assert.equal(reset.subagent.modelId, '')
  assert.equal(publicSubagent(reset).followMain, true)
  assert.throws(() => saveSubagent({ modelId: 'nope' }), /不存在/)
  selectModel(fallbackId)
})

test('主会话工作区：必须是已存在目录，留空关闭', () => {
  const saved = saveMain({ workspace: root })
  const pub = publicMain(saved)
  assert.equal(pub.enabled, true)
  assert.equal(pub.exists, true)
  assert.equal(pub.workspace, path.resolve(root))

  const closed = saveMain({ workspace: '' })
  assert.equal(publicMain(closed).enabled, false)
  assert.throws(() => saveMain({ workspace: path.join(root, 'no-such-dir') }), /不存在/)
})

test('联网设置：保存、公开状态、Key 脱敏', () => {
  saveModel({ baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'chat-key-1234' })
  saveWeb({
    enabled: true,
    fallback: true,
    nativeModel: 'deepseek-flash',
    apiKey: 'web-key-9999',
    maxResults: 6,
    maxFetchChars: 5000,
  })
  const s = loadSettings()
  assert.equal(s.web.enabled, true)
  assert.equal(s.web.nativeModel, 'deepseek-flash')
  assert.equal(s.web.maxResults, 6)
  const pub = publicWeb(s)
  assert.equal(pub.ready, true)
  assert.equal(pub.hasKey, true)
  assert.equal(pub.keyHint, '••••9999')
  assert.equal('apiKey' in pub, false)
})

test('联网设置：非法端点会被拒', () => {
  assert.throws(() => saveWeb({ nativeBaseURL: 'ftp://nope' }), /http/)
  assert.throws(() => saveWeb({ searchBaseURL: 'nope' }), /http/)
})

test('key.txt 只给 DeepSeek 兜底，不会发给别的模型端点', () => {
  const keyDir = path.join(root, 'xingblocks')
  fs.mkdirSync(keyDir, { recursive: true })
  fs.writeFileSync(path.join(keyDir, 'key.txt'), 'sk-file-deepseek', 'utf8')
  delete process.env.DEEPSEEK_API_KEY
  assert.equal(resolveModelKey({
    baseURL: 'https://api.moonshot.cn/v1', apiKey: '', apiKeyEnv: 'NO_SUCH_ENV',
  }).key, '')
  assert.equal(resolveModelKey({
    baseURL: 'https://api.deepseek.com/v1', apiKey: '', apiKeyEnv: 'NO_SUCH_ENV',
  }).key, 'sk-file-deepseek')
})