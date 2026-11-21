// openai.js — OpenAI 兼容协议的客户端（流式 + 非流式 + 工具）
//
// 一块地方管三件事：key 从哪来、请求怎么发、SSE 怎么拆。
// llm.openai-compat 和 agent.tool 共用它，避免两份协议代码走偏。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const DEFAULTS = {
  baseURL: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  timeoutMs: 120000,
}

/** key 的来源：环境变量 → key 文件。两条都没有就明确报错，不静默降级。 */
export function resolveKey(cfg = {}) {
  const name = cfg.apiKeyEnv || DEFAULTS.apiKeyEnv
  if (process.env[name]) return process.env[name]
  const file = cfg.keyFile || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'xingblocks', 'key.txt')
  try {
    const k = fs.readFileSync(file, 'utf8').trim()
    if (k) return k
  } catch { /* 没这个文件是正常情况 */ }
  throw new Error(`没有 API key：设置环境变量 ${name}，或把 key 写进 ${file}`)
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

/** 非流式一次调用。返回 choices[0].message（可能带 tool_calls）。 */
export async function chat(cfg, { messages, tools, signal }) {
  const body = baseBody(cfg, messages, false)
  if (tools?.length) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  const res = await post(cfg, body, signal)
  const j = await res.json()
  const msg = j?.choices?.[0]?.message
  if (!msg) throw new Error('模型返回里没有 choices[0].message')
  return { message: msg, usage: j?.usage ?? null }
}

/**
 * 流式调用：逐段回调 onDelta(text)，最后返回完整文本。
 * SSE 按行拆，只认 data: 开头的行，[DONE] 收尾。
 */
export async function chatStream(cfg, { messages, onDelta, signal }) {
  const res = await post(cfg, baseBody(cfg, messages, true), signal)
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