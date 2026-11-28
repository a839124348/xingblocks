// openai.js — OpenAI 兼容协议的客户端（流式 + 非流式 + 工具）
//
// 一块地方管三件事：key 从哪来、请求怎么发、SSE 怎么拆。
// llm.openai-compat 和 agent.tool 共用它，避免两份协议代码走偏。
import path from 'node:path'
import { loadSettings, resolveModelKey } from './settings.js'

export const DEFAULTS = {
  baseURL: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  timeoutMs: 120000,
}

/** 不同兼容端点把思考放在 reasoning_content / reasoning / reasoning.content 里。 */
function reasoningDelta(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map((x) => {
      if (typeof x === 'string') return x
      if (typeof x?.text === 'string') return x.text
      if (typeof x?.content === 'string') return x.content
      return ''
    }).join('')
  }
  if (value && typeof value.content === 'string') return value.content
  if (value && Array.isArray(value.content)) return reasoningDelta(value.content)
  return ''
}

/** 把设置页里的模型配置合并进来：节点配置优先，其次是 settings，再是默认值。 */
export function effectiveConfig(cfg = {}) {
  const m = loadSettings().model || {}
  return {
    ...DEFAULTS,
    ...m,
    ...cfg,
    apiKey: cfg.apiKey || m.apiKey || '',
    apiKeyEnv: cfg.apiKeyEnv || m.apiKeyEnv || DEFAULTS.apiKeyEnv,
    baseURL: cfg.baseURL || m.baseURL || DEFAULTS.baseURL,
    model: cfg.model || m.model || DEFAULTS.model,
  }
}

/** key 的来源：设置页 → 环境变量 → key 文件。都没有就明确报错，不静默降级。 */
export function resolveKey(cfg = {}) {
  const c = effectiveConfig(cfg)
  const found = resolveModelKey(c)
  if (found.key) return found.key
  const name = c.apiKeyEnv || DEFAULTS.apiKeyEnv
  const file = c.keyFile || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'xingblocks', 'key.txt')
  throw new Error(`没有 API key：在星枢「设置」里填，或设置环境变量 ${name}，或把 key 写进 ${file}`)
}

function endpoint(cfg) {
  return String(cfg.baseURL || DEFAULTS.baseURL).replace(/\/+$/, '') + '/chat/completions'
}

function baseBody(cfg, messages, stream) {
  const body = {
    model: cfg.model || DEFAULTS.model,
    messages,
    stream,
  }
  if (stream) body.stream_options = { include_usage: true }   // 要 usage 才有缓存命中数
  if (cfg.temperature != null) body.temperature = Number(cfg.temperature)
  if (cfg.maxTokens) body.max_tokens = Number(cfg.maxTokens)
  return body
}

async function post(cfg, body, signal) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('请求超时')), Number(cfg.timeoutMs) || DEFAULTS.timeoutMs)
  const onAbort = () => ctrl.abort(signal.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(endpoint(cfg), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + resolveKey(cfg),
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`模型返回 ${res.status}：${text.slice(0, 400)}`)
    }
    return res
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 非流式一次调用，声明的是“服务端工具”（DeepSeek 联网工具等），不设 tool_choice。 */
export async function chatWithServerTools(cfg, { messages, tools, signal }) {
  const c = effectiveConfig(cfg)
  const body = baseBody(c, messages, false)
  if (Array.isArray(tools) && tools.length) body.tools = tools
  const res = await post(c, body, signal)
  const j = await res.json()
  const msg = j?.choices?.[0]?.message
  if (!msg) throw new Error('模型返回里没有 choices[0].message')
  return { message: msg, usage: j?.usage ?? null, raw: j }
}

/** 非流式一次调用。返回 choices[0].message（可能带 tool_calls）。 */
export async function chat(cfg, { messages, tools, signal }) {
  const c = effectiveConfig(cfg)
  const body = baseBody(c, messages, false)
  if (tools?.length) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  const res = await post(c, body, signal)
  const j = await res.json()
  const msg = j?.choices?.[0]?.message
  if (!msg) throw new Error('模型返回里没有 choices[0].message')
  return { message: msg, usage: j?.usage ?? null }
}

/**
 * 流式调用：逐段回调 onDelta(text)，最后返回完整文本。
 * SSE 按行拆，只认 data: 开头的行，[DONE] 收尾。
 */
/**
 * 流式调用并暴露结构事件：
 *   { type:'text', delta }       文本增量
 *   { type:'tool_call', index, id, name, argumentsDelta } 工具调用增量
 *   { type:'usage', usage }
 * 结束后返回 { text, toolCalls, usage, finishReason }。
 * 这是 AgentRunner 的模型入口；普通聊天仍可用 chatStream。
 */
export async function chatStreamEvents(cfg, { messages, tools, onEvent, signal } = {}) {
  const c = effectiveConfig(cfg)
  const body = baseBody(c, messages, true)
  if (Array.isArray(tools) && tools.length) body.tools = tools
  const res = await post(c, body, signal)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let full = ''
  let usage = null
  let finishReason = ''
  const calls = []

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      let j
      try { j = JSON.parse(payload) } catch { continue }
      if (j?.usage) {
        usage = j.usage
        onEvent?.({ type: 'usage', usage })
      }
      const choice = j?.choices?.[0]
      if (choice?.finish_reason) finishReason = choice.finish_reason
      const delta = choice?.delta || {}
      const reasoning = reasoningDelta(delta.reasoning_content || delta.reasoning)
      if (reasoning) {
        onEvent?.({ type: 'reasoning', delta: reasoning })
      }
      if (typeof delta.content === 'string' && delta.content) {
        full += delta.content
        onEvent?.({ type: 'text', delta: delta.content })
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number.isInteger(tc.index) ? tc.index : calls.length
          if (!calls[idx]) calls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } }
          const item = calls[idx]
          if (tc.id) item.id = String(tc.id)
          if (tc.function?.name) item.function.name += String(tc.function.name)
          if (tc.function?.arguments) item.function.arguments += String(tc.function.arguments)
          onEvent?.({
            type: 'tool_call',
            index: idx,
            id: tc.id || item.id,
            name: item.function.name,
            argumentsDelta: tc.function?.arguments || '',
          })
        }
      }
    }
  }
  return {
    text: full,
    toolCalls: calls.filter((c) => c && c.function && (c.function.name || c.function.arguments)),
    usage,
    finishReason,
  }
}

export async function chatStream(cfg, { messages, onDelta, signal }) {
  const c = effectiveConfig(cfg)
  const res = await post(c, baseBody(c, messages, true), signal)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let full = ''
  let usage = null

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      let j
      try { j = JSON.parse(payload) } catch { continue }
      if (j?.usage) usage = j.usage
      const delta = j?.choices?.[0]?.delta?.content
      if (typeof delta === 'string' && delta) {
        full += delta
        onDelta?.(delta)
      }
    }
  }
  return { text: full, usage }
}