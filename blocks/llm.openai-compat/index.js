// llm.openai-compat — messages → stream<chunk> + answer
//
// 真模型。key 从 ctx.config 指定的环境变量或 key 文件里取，不写进装配文档。
import { chatStream } from '../../src/openai.js'

export async function handler(messages, ctx) {
  let full = ''
  try {
    const r = await chatStream(ctx.config, {
      messages,
      onDelta: (delta) => ctx.emit('chunk', { delta }),
      signal: ctx.state.shared.get('abort.signal') || undefined,
    })
    full = r.text
    if (r.usage) {
      ctx.state.shared.set('last.usage', r.usage)
      const hit = r.usage.prompt_cache_hit_tokens ?? r.usage.cache_read_input_tokens ?? 0
      const miss = r.usage.prompt_cache_miss_tokens ?? r.usage.cache_creation_input_tokens ?? r.usage.prompt_tokens ?? 0
      const den = hit + miss
      ctx.log('缓存命中: ' + hit + '/' + den + '（' + (den ? Math.round(hit / den * 100) : 0) + '%）')
    }
  } catch (e) {
    ctx.fail(e)
    ctx.emit('chunk', { done: true })
    return
  }

  ctx.emit('answer', full)
  ctx.emit('chunk', { done: true })
  const hist = ctx.state.shared.get('history') ?? []
  ctx.state.shared.set('history', [...hist, { role: 'assistant', content: full }])
}