// context.assemble — trigger(+manual) → messages
//
// 六槽位的实现见 ../../src/assembler.js。这块积木只负责两件事：
//   1. 把配置/共享状态翻译成组装器的入参
//   2. 把本轮渲染出的 user 消息原样追加进历史（只追加，永不改写）
import { pathToFileURL } from 'node:url'
import { assemble } from '../../src/assembler.js'
import { trimForStorage } from '../../src/history-policy.mjs'
import { applyAttachments, textWithAttachments } from '../../src/attachments.js'

export async function handler(input, ctx) {
  const trigger = typeof input === 'string' ? input : input?.trigger
  const manual = typeof input === 'object' && input !== null ? input.manual : undefined
  const history = ctx.state.shared.get('history') ?? []

  // 索引：先看节点配置；记忆库能提供就换成它的链索引（和开源核星对齐）
  let index = Array.isArray(ctx.config.index) ? [...ctx.config.index] : []

  // 拼装主动向"记忆"取资料：连线表里 pull 的那条就是这个声明
  let material = ''
  const pull = (ctx.assembly?.links ?? []).find((l) => l.pull && String(l.to).startsWith(ctx.alias + '.'))
  if (pull) {
    const srcAlias = String(pull.from).split('.')[0]
    const srcId = ctx.assembly.nodes?.[srcAlias]
    const blk = srcId ? ctx.registry?.get(srcId) : null
    if (blk) {
      try {
        const mod = await import(pathToFileURL(blk.entry).href)
        const memCfg = ctx.assembly.config?.[srcAlias] ?? {}
        if (typeof mod.recall === 'function') {
          material = await mod.recall(String(trigger ?? ''), memCfg, ctx)
        }
        if (typeof mod.index === 'function') {
          const rows = await mod.index(memCfg, ctx)
          if (Array.isArray(rows) && rows.length) index = rows
        }
      } catch (e) {
        ctx.fail(e)   // 取不到就报错，但这一轮照常组装（material 为空）
      }
    }
  }

  const atts = ctx.state.shared.get('attachments') || []
  const inputText = textWithAttachments(String(trigger ?? ''), atts)
  const out = assemble({
    persona: ctx.config.system_prompt || '你是星枢拼出来的 AI。',
    manual: manual ?? '',
    index,
    history,
    // 选材：从记忆取到的资料；空字符串会被组装器过滤掉
    material: material ? [{ id: '记忆', text: String(material) }] : [],
    input: inputText,
  })
  out.messages = applyAttachments(out.messages, atts)

  // 存一份"这一轮到底装了什么"，供界面「看这轮发了什么」
  ctx.state.shared.set('last.assembly', {
    at: new Date().toISOString(),
    persona: String(ctx.config.system_prompt || ''),
    manual: String(manual ?? ''),
    index,
    material: String(material ?? ''),
    history,
    input: inputText,
    tokens: out.report.tokens,
    historyTurns: out.report.historyTurns,
    materialIds: out.report.materialIds,
    dropped: out.report.dropped,
    messages: out.messages,
  })

  ctx.emit('messages', out.messages)

  // 关键：存的是"渲染出来的那条消息"，不是原话。
  // 下一轮的请求必须逐字节以它开头，缓存才成立。
  {
    const next = [...history, out.messages.at(-1)]
    const trimmed = trimForStorage(next)
    if (trimmed.length !== next.length) {
      ctx.log('历史结算：' + next.length + ' → ' + trimmed.length + ' 条（下一次要等约 ' +
        Math.floor(trimmed.length) + ' 轮；这一轮缓存会重算一次）')
    }
    ctx.state.shared.set('history', trimmed)
  }
}