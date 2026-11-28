// settings.js — 本机平台设置（data/settings.json）
//
// 只存本机：模型地址、模型名、API Key。data/ 已在 .gitignore 里，不进仓库。
// 页面读取时 key 只回显末四位，不把明文发回浏览器。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FILE = process.env.XINGBLOCKS_SETTINGS || path.join(ROOT, 'data', 'settings.json')

export const MODEL_DEFAULTS = {
  enabled: true,
  name: '默认模型',
  baseURL: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: '',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  timeoutMs: 120000,
}

export const WEB_DEFAULTS = {
  enabled: false,
  nativeModel: 'deepseek-flash',
  nativeBaseURL: 'https://api.deepseek.com/v1',
  apiKey: '',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  searchBaseURL: 'https://api.deepseek.com/v1/tools',
  fallback: false,
  maxResults: 8,
  maxFetchChars: 12000,
  maxRounds: 20,
}

/** 子代理默认跟随主模型；填 modelId 就换一套已保存的配置。 */
export const SUBAGENT_DEFAULTS = {
  modelId: '',
}

/** 主会话只读工作区；留空 = 关闭本地只读工具。 */
export const MAIN_DEFAULTS = {
  workspace: '',
}

export function settingsFile() { return FILE }

function defaultKeyFile() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'xingblocks', 'key.txt')
}

function readRaw() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {} } catch { return {} }
}

function writeRaw(raw) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  const tmp = FILE + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 1) + '\n', 'utf8')
  try { fs.chmodSync(tmp, 0o600) } catch { /* Windows 上忽略 */ }
  fs.renameSync(tmp, FILE)
}

function newId(prefix = 'm') {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
}

function normalizeProfile(raw = {}, fallbackId = 'default') {
  const p = { ...MODEL_DEFAULTS, ...(raw || {}) }
  p.id = String(p.id || fallbackId)
  p.name = String(p.name || p.model || '模型')
  p.baseURL = String(p.baseURL || MODEL_DEFAULTS.baseURL).trim()
  p.model = String(p.model || MODEL_DEFAULTS.model).trim()
  p.apiKeyEnv = String(p.apiKeyEnv || MODEL_DEFAULTS.apiKeyEnv).trim()
  p.timeoutMs = Math.max(3000, Math.min(600000, Number(p.timeoutMs) || MODEL_DEFAULTS.timeoutMs))
  p.enabled = p.enabled !== false
  return p
}

function readModels(raw) {
  let models = Array.isArray(raw.models)
    ? raw.models.map((p, i) => normalizeProfile(p, 'm-' + i))
    : []
  if (!models.length) models = [normalizeProfile({ ...(raw.model || {}), id: 'default', name: raw.model?.name || '默认模型' })]
  const seen = new Set()
  for (const m of models) {
    while (seen.has(m.id)) m.id = newId()
    seen.add(m.id)
  }
  return models
}

export function loadSettings() {
  const raw = readRaw()
  const models = readModels(raw)
  const activeId = String(raw.activeModelId || '')
  const active = models.find((m) => m.id === activeId) || models[0]
  return {
    model: { ...active },
    models,
    activeModelId: active.id,
    web: { ...WEB_DEFAULTS, ...(raw.web || {}) },
    subagent: { ...SUBAGENT_DEFAULTS, ...(raw.subagent || {}) },
    main: { ...MAIN_DEFAULTS, ...(raw.main || {}) },
  }
}

/** 更新/新增一套模型配置；不传 id 时更新当前激活的配置。 */
export function saveModel(patch = {}) {
  const raw = readRaw()
  const models = readModels(raw)
  const activeId = String(raw.activeModelId || models[0].id)
  const id = String(patch.id || activeId)
  let idx = models.findIndex((m) => m.id === id)
  const creating = idx < 0
  if (creating) {
    models.push(normalizeProfile({ id, name: patch.name || patch.model || '新模型' }))
    idx = models.length - 1
  }
  const next = { ...models[idx] }
  if (patch.name != null) next.name = String(patch.name).trim() || next.model
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (patch.baseURL != null) next.baseURL = String(patch.baseURL).trim()
  if (patch.model != null) next.model = String(patch.model).trim()
  if (patch.apiKeyEnv != null) next.apiKeyEnv = String(patch.apiKeyEnv).trim() || MODEL_DEFAULTS.apiKeyEnv
  if (patch.timeoutMs != null) next.timeoutMs = Number(patch.timeoutMs) || MODEL_DEFAULTS.timeoutMs
  if (patch.clearKey === true) next.apiKey = ''
  else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim()
  if (!next.name) next.name = next.model

  if (!/^https?:\/\/\S+/i.test(next.baseURL)) throw new Error('接口地址要以 http:// 或 https:// 开头')
  if (!next.model) throw new Error('模型名不能为空')
  next.timeoutMs = Math.max(3000, Math.min(600000, Number(next.timeoutMs) || MODEL_DEFAULTS.timeoutMs))
  models[idx] = next

  raw.models = models
  raw.activeModelId = next.id
  raw.model = next // 兼容旧的单模型读取
  writeRaw(raw)
  return loadSettings()
}

/** 新建一套配置；不激活。 */
export function addModel(patch = {}) {
  const raw = readRaw()
  const models = readModels(raw)
  const id = newId()
  const next = normalizeProfile({ ...patch, id, name: patch.name || patch.model || '新模型' })
  if (!/^https?:\/\/\S+/i.test(next.baseURL)) throw new Error('接口地址要以 http:// 或 https:// 开头')
  if (!next.model) throw new Error('模型名不能为空')
  models.push(next)
  raw.models = models
  raw.activeModelId = next.id
  raw.model = next
  writeRaw(raw)
  return loadSettings()
}

export function selectModel(id) {
  const raw = readRaw()
  const models = readModels(raw)
  const hit = models.find((m) => m.id === String(id || ''))
  if (!hit) throw new Error('没有这个模型配置')
  raw.models = models
  raw.activeModelId = hit.id
  raw.model = hit
  writeRaw(raw)
  return loadSettings()
}

export function deleteModel(id) {
  const raw = readRaw()
  const models = readModels(raw)
  if (models.length <= 1) throw new Error('至少要保留一套模型配置')
  const next = models.filter((m) => m.id !== String(id || ''))
  if (next.length === models.length) throw new Error('没有这个模型配置')
  raw.models = next
  if (raw.activeModelId === String(id || '')) raw.activeModelId = next[0].id
  raw.model = next.find((m) => m.id === raw.activeModelId) || next[0]
  writeRaw(raw)
  return loadSettings()
}

/** 只写联网段。 */
export function saveWeb(patch = {}) {
  const raw = readRaw()
  const old = { ...WEB_DEFAULTS, ...(raw.web || {}) }
  const next = { ...old }
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.fallback === 'boolean') next.fallback = patch.fallback
  if (patch.nativeModel != null) next.nativeModel = String(patch.nativeModel).trim()
  if (patch.nativeBaseURL != null) next.nativeBaseURL = String(patch.nativeBaseURL).trim()
  if (patch.searchBaseURL != null) next.searchBaseURL = String(patch.searchBaseURL).trim()
  if (patch.apiKeyEnv != null) next.apiKeyEnv = String(patch.apiKeyEnv).trim() || WEB_DEFAULTS.apiKeyEnv
  if (patch.maxResults != null) next.maxResults = Math.max(1, Math.min(20, Number(patch.maxResults) || WEB_DEFAULTS.maxResults))
  if (patch.maxFetchChars != null) next.maxFetchChars = Math.max(2000, Math.min(50000, Number(patch.maxFetchChars) || WEB_DEFAULTS.maxFetchChars))
  if (patch.maxRounds != null) next.maxRounds = Math.max(1, Math.min(50, Number(patch.maxRounds) || WEB_DEFAULTS.maxRounds))
  if (patch.clearKey === true) next.apiKey = ''
  else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim()

  if (!next.nativeModel) throw new Error('联网搜索模型名不能为空')
  if (!/^https?:\/\/\S+/i.test(next.nativeBaseURL)) throw new Error('联网搜索地址要以 http:// 或 https:// 开头')
  if (!/^https?:\/\/\S+/i.test(next.searchBaseURL)) throw new Error('Search API 地址要以 http:// 或 https:// 开头')

  raw.web = next
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  const tmp = FILE + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 1) + '\n', 'utf8')
  try { fs.chmodSync(tmp, 0o600) } catch { /* Windows 上忽略 */ }
  fs.renameSync(tmp, FILE)
  return loadSettings()
}

/** 只写子代理段；modelId 为空表示跟随主模型。 */
export function saveSubagent(patch = {}) {
  const raw = readRaw()
  const models = readModels(raw)
  const modelId = String(patch.modelId ?? raw.subagent?.modelId ?? '').trim()
  if (modelId && !models.some((m) => m.id === modelId)) throw new Error('子代理模型配置不存在：' + modelId)
  raw.subagent = { ...(raw.subagent || {}), modelId }
  writeRaw(raw)
  return loadSettings()
}

/** 只写主会话工作区；路径必须已经存在，留空关闭。 */
export function saveMain(patch = {}) {
  const raw = readRaw()
  const input = String(patch.workspace ?? raw.main?.workspace ?? '').trim()
  let workspace = ''
  if (input) {
    workspace = path.resolve(input)
    let st
    try { st = fs.statSync(workspace) } catch { throw new Error('工作区目录不存在：' + workspace) }
    if (!st.isDirectory()) throw new Error('工作区不是目录：' + workspace)
  }
  raw.main = { ...(raw.main || {}), workspace }
  writeRaw(raw)
  return loadSettings()
}

/** 找 key：设置页存的 → 环境变量 → key 文件。 */
export function resolveModelKey(model = {}) {
  const m = { ...MODEL_DEFAULTS, ...model }
  if (m.apiKey) return { key: String(m.apiKey), source: 'settings' }
  const name = m.apiKeyEnv || MODEL_DEFAULTS.apiKeyEnv
  if (process.env[name]) return { key: String(process.env[name]), source: 'env' }
  // key.txt 是 DeepSeek 的兜底；别把 DeepSeek 的 key 自动发给 Kimi/OpenAI/自定义端点。
  const canUseKeyFile = !!m.keyFile || /deepseek/i.test(String(m.baseURL || ''))
  if (canUseKeyFile) {
    try {
      const k = fs.readFileSync(m.keyFile || defaultKeyFile(), 'utf8').trim()
      if (k) return { key: k, source: 'file' }
    } catch { /* 没有 key 文件是正常情况 */ }
  }
  return { key: '', source: '' }
}

/** 给页面看的模型状态：不返回明文 key。 */
export function publicModel(settings = loadSettings()) {
  const m = { ...MODEL_DEFAULTS, ...(settings.model || {}) }
  const found = resolveModelKey(m)
  const hasKey = !!found.key
  const key = m.apiKey || ''
  return {
    id: m.id,
    name: m.name,
    enabled: m.enabled !== false,
    baseURL: m.baseURL,
    model: m.model,
    timeoutMs: m.timeoutMs,
    hasKey,
    keyHint: key ? '••••' + key.slice(-4) : (hasKey ? (found.source === 'env' ? '已在环境变量里' : '已在 key 文件里') : ''),
    keySource: found.source,
    configured: m.enabled !== false && hasKey,
  }
}

export function publicModels(settings = loadSettings()) {
  return (settings.models || []).map((m) => {
    const found = resolveModelKey(m)
    const key = m.apiKey || ''
    const hasKey = !!found.key
    return {
      id: m.id,
      name: m.name,
      enabled: m.enabled !== false,
      baseURL: m.baseURL,
      model: m.model,
      timeoutMs: m.timeoutMs,
      hasKey,
      keyHint: key ? '••••' + key.slice(-4) : (hasKey ? (found.source === 'env' ? '已在环境变量里' : '已在 key 文件里') : ''),
      keySource: found.source,
      configured: m.enabled !== false && hasKey,
      active: m.id === settings.activeModelId,
    }
  })
}

export function publicSubagent(settings = loadSettings()) {
  const s = { ...SUBAGENT_DEFAULTS, ...(settings.subagent || {}) }
  const model = (settings.models || []).find((m) => m.id === s.modelId) || null
  return {
    modelId: model ? model.id : '',
    modelName: model ? model.name : '',
    configured: !!model,
    followMain: !model,
  }
}

export function publicMain(settings = loadSettings()) {
  const m = { ...MAIN_DEFAULTS, ...(settings.main || {}) }
  const workspace = String(m.workspace || '')
  let exists = false
  if (workspace) {
    try { exists = fs.statSync(workspace).isDirectory() } catch { exists = false }
  }
  return {
    workspace,
    enabled: !!workspace,
    exists,
  }
}

/** 联网 key：优先联网段自己的，其次 DeepSeek 环境变量，最后复用 DeepSeek 聊天模型的 key。 */
export function resolveWebKey(web = {}, model = {}) {
  const w = { ...WEB_DEFAULTS, ...web }
  const own = resolveModelKey({ apiKey: w.apiKey, apiKeyEnv: w.apiKeyEnv, keyFile: w.keyFile })
  if (own.key) return own
  const m = { ...MODEL_DEFAULTS, ...model }
  if (/deepseek/i.test(String(m.baseURL || ''))) return resolveModelKey(m)
  return { key: '', source: '' }
}

export function publicWeb(settings = loadSettings()) {
  const w = { ...WEB_DEFAULTS, ...(settings.web || {}) }
  const m = { ...MODEL_DEFAULTS, ...(settings.model || {}) }
  const found = resolveWebKey(w, m)
  const hasKey = !!found.key
  const key = w.apiKey || ''
  return {
    enabled: w.enabled === true,
    nativeModel: w.nativeModel,
    nativeBaseURL: w.nativeBaseURL,
    searchBaseURL: w.searchBaseURL,
    fallback: w.fallback === true,
    maxResults: w.maxResults,
    maxFetchChars: w.maxFetchChars,
    maxRounds: w.maxRounds,
    hasKey,
    keyHint: key ? '••••' + key.slice(-4) : (hasKey ? (found.source === 'env' ? '已在环境变量里' : found.source === 'file' ? '已在 key 文件里' : '复用模型 Key') : ''),
    keySource: found.source,
    ready: w.enabled === true && hasKey,
  }
}