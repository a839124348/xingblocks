// llm.echo — messages → stream<chunk> + answer
// 与真模型积木端口等价：流式发 chunk，最后发 answer，并把助手回复写进共享历史。
/** 去掉拼装贴进来的【背景资料】块，只留人说的那句话 */
function stripMaterial(text) {
  const s = String(text)
  const head = s.indexOf('【背景资料】')
  const end = s.indexOf('【背景资料结束】')
  if (head >= 0 && end > head) return s.slice(end + '【背景资料结束】'.length).trim()
  return s
}

export async function handler(messages, ctx) {
  const last = [...messages].reverse().find((m) => m.role === 'user')
  const turns = messages.filter((m) => m.role === 'user').length
  const text = '[echo] ' + stripMaterial(last?.content ?? '') + `（第${turns}轮）`

  let full = ''
  for (const ch of text) {
    full += ch
    ctx.emit('chunk', { delta: ch })
  }
  ctx.emit('answer', full)
  ctx.state.shared.set('last.answer', full)
  ctx.emit('chunk', { done: true })

  const hist = ctx.state.shared.get('history') ?? []
  ctx.state.shared.set('history', [...hist, { role: 'assistant', content: full }])
}