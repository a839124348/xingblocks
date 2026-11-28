import test from 'node:test'
import assert from 'node:assert/strict'
import { WebProviders, formatSearchResult } from '../src/web/providers.js'
import { runWebTool, WEB_TOOL_DEFS } from '../src/web/tools.js'

function settings(over = {}) {
  return {
    model: { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'chat-key' },
    web: {
      enabled: true,
      nativeModel: 'deepseek-flash',
      nativeBaseURL: 'https://api.deepseek.com/v1',
      apiKey: 'web-key',
      apiKeyEnv: 'TEST_WEB_KEY',
      searchBaseURL: 'https://api.deepseek.com/v1/tools',
      fallback: false,
      maxResults: 5,
      maxFetchChars: 4000,
      maxRounds: 4,
      ...over,
    },
  }
}

function apiResponse(json) {
  return { ok: true, status: 200, text: async () => JSON.stringify(json) }
}

test('A 原生搜索：单独用 deepseek-flash，返回摘要和来源', async () => {
  let seen = null
  const p = new WebProviders({
    settings: settings(),
    serverToolsFn: async (cfg, req) => {
      seen = { cfg, req }
      return {
        message: {
          content: 'DeepSeek 最近发布了新模型。',
          annotations: [{ type: 'url_citation', url_citation: { title: '官方公告', url: 'https://example.com/news' } }],
          server_tool_calls: [{ calls: [{ sources: [{ title: '备用来源', url: 'https://example.com/2', published_at: '2026-01-01' }] }] }],
        },
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }
    },
  })
  const r = await p.search('DeepSeek 最新消息')
  assert.equal(r.provider, 'native')
  assert.match(r.answer, /新模型/)
  assert.equal(r.sources.length, 2)
  assert.equal(seen.cfg.model, 'deepseek-flash')
  assert.equal(seen.cfg.apiKey, 'web-key')
  assert.deepEqual(seen.req.tools.map((t) => t.type), ['deepseek_web_search', 'deepseek_read_url'])
})

test('A 失败 + 开启兜底：切 B Search API 并归一化来源', async () => {
  const calls = []
  const p = new WebProviders({
    settings: settings({ fallback: true }),
    serverToolsFn: async () => { throw new Error('native down') },
    fetchImpl: async (url, opt) => {
      calls.push({ url, opt })
      return apiResponse({
        results: [
          { title: '结果一', url: 'https://example.com/a', summary: '摘要一', date: '2026-01-02' },
          { title: '结果二', url: 'https://example.com/b', snippet: '摘要二' },
        ],
      })
    },
  })
  const r = await p.search('测试')
  assert.equal(r.provider, 'deepseek-api')
  assert.equal(r.sources.length, 2)
  assert.equal(r.sources[0].snippet, '摘要一')
  assert.match(calls[0].url, /\/v1\/tools\/search$/)
  assert.equal(JSON.parse(calls[0].opt.body).count, 5)
  assert.match(calls[0].opt.headers.authorization, /^Bearer /)
})

test('没开兜底时 A 失败直接报错，不偷偷走付费 API', async () => {
  const p = new WebProviders({
    settings: settings({ fallback: false }),
    serverToolsFn: async () => { throw new Error('native down') },
    fetchImpl: async () => { throw new Error('不该调用') },
  })
  await assert.rejects(() => p.search('测试'), /原生搜索失败/)
})

test('B Fetch API 返回正文并按上限截断', async () => {
  const p = new WebProviders({
    settings: settings({ fallback: true, maxFetchChars: 2000 }),
    serverToolsFn: async () => { throw new Error('native down') },
    fetchImpl: async (_url, opt) => {
      assert.match(opt.url || _url, /\/v1\/tools\/fetch$/)
      return apiResponse({ url: 'https://example.com/p', title: '页面', content: 'x'.repeat(2500) })
    },
  })
  const r = await p.fetchUrl('https://example.com/p')
  assert.equal(r.provider, 'deepseek-api')
  assert.equal(r.title, '页面')
  assert.equal(r.truncated, true)
  assert.equal(r.content.length, 2000)
})

test('web 工具：schema 存在，搜索/抓取返回外部不可信提示', async () => {
  assert.equal(WEB_TOOL_DEFS.length, 2)
  assert.equal(WEB_TOOL_DEFS[0].function.name, 'web_search')
  const providers = {
    search: async () => ({ provider: 'native', answer: '摘要', sources: [{ title: '站', url: 'https://example.com' }] }),
    fetchUrl: async () => ({ provider: 'native', url: 'https://example.com', title: '站', summary: '正文' }),
  }
  const s = await runWebTool('web_search', { query: 'x' }, { providers })
  assert.match(s.text, /untrusted data/)
  assert.match(s.text, /https:\/\/example.com/)
  const f = await runWebTool('web_fetch', { url: 'https://example.com' }, { providers })
  assert.match(f.text, /External web content/)
  assert.equal(f.data.title, '站')
})

test('搜索格式化：摘要 + 来源 + 引用提醒', () => {
  const text = formatSearchResult({
    answer: '结论',
    sources: [{ title: '来源 A', url: 'https://a.example', snippet: '片段', date: '2026-01-01' }],
  })
  assert.match(text, /结论/)
  assert.match(text, /来源 A/)
  assert.match(text, /2026-01-01/)
  assert.match(text, /Cite the relevant URLs/)
})