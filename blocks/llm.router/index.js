// llm.router — messages → stream<chunk> + answer
//
// 自动路由：
//   - 设置里启用了真模型，并且找得到 key → OpenAI 兼容流式；
//   - 否则 → 复用 llm.echo，先让整条链路能跑。
// 这样用户不需要去画布换积木；设置页保存后下一轮就生效。
import { chatStream } from '../../src/openai.js'
import { loadSettings, resolveModelKey, publicWeb } from '../../src/settings.js'
import { WebProviders } from '../../src/web/providers.js'
import { WEB_TOOL_DEFS, runWebTool } from '../../src/web/tools.js'
import { collectLocalTools, localToolDefs, localToolMeta, runLocalTool } from '../../src/agent/local-tools.js'
import { WORKSPACE_TOOL_DEFS, WORKSPACE_TOOL_META, WORKSPACE_READ_NAMES, runWorkspaceTool } from '../../src/agent/workspace-tools.js'
import { SUBAGENT_TOOL, SUBAGENT_MANY_TOOL, runSubagent, runSubagentMany } from '../../src/agent/subagent.js'
import { WORK_SESSION_TOOL, runWorkSessionTool } from '../../src/agent/work-session-tool.js'
import { CHAIN_SEARCH_TOOL, runChainSearch } from '../../src/agent/memory-tools.js'
import { AgentRunner } from '../../src/agent/runner.js'
import { resolveStepLimit } from '../../src/agent/limits.js'
import { handler as echo } from '../llm.echo/index.js'

const MAIN_READ_DENY = ['data', '.git', 'node_modules', 'projects']

function wantsReal(ctx) {
  if (ctx?.config?.forceMock === true) return false
  const m = loadSettings().model
  if (m.enabled === false) return false
  return !!resolveModelKey(m).key
}

async function runPlain(messages, ctx) {
  const r = await chatStream(ctx.config, {
    messages,
    onDelta: (delta) => ctx.emit('chunk', { delta }),
    signal: ctx.state.shared.get('abort.signal') || undefined,
  })
  return { text: r.text, usage: r.usage || null }
}

function mainLocal(ctx, settings) {
  const root = String(settings.main?.workspace || '')
  if (!root) return { root: '', specs: [], readSpecs: [], workspaceDefs: [], workspaceMeta: {} }
  const all = collectLocalTools(ctx.registry)
  const readSpecs = all.filter((t) => t.risk === 'read')
  // 主会话只读；写入/执行交给工作会话。
  const workspaceDefs = WORKSPACE_TOOL_DEFS.filter((d) => WORKSPACE_READ_NAMES.has(d.function.name))
  const workspaceMeta = Object.fromEntries(Object.entries(WORKSPACE_TOOL_META).filter(([k]) => WORKSPACE_READ_NAMES.has(k)))
  return { root, specs: readSpecs, readSpecs, workspaceDefs, workspaceMeta }
}

/** 把工作会话现状挂到本轮最后一条 user 上；不改存档，只影响这一次模型输入。 */
function withWorkDigest(messages = [], ctx) {
  const work = ctx.state.shared.get('platform.work')
  if (!work || typeof work.digest !== 'function') return messages
  let digest
  try { digest = work.digest() } catch { return messages }
  if (!digest?.active || !digest.text) return messages
  const list = Array.isArray(messages) ? messages.slice() : []
  let idx = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'user') { idx = i; break }
  }
  if (idx < 0) return [...list, { role: 'system', content: digest.text }]
  const m = list[idx]
  if (Array.isArray(m.content)) {
    list[idx] = { ...m, content: [...m.content, { type: 'text', text: digest.text }] }
  } else {
    list[idx] = { ...m, content: String(m.content || '') + '\n\n' + digest.text }
  }
  return list
}

async function runWithTools(messages, ctx, settings, { local, webReady }) {
  const web = settings.web || {}
  const signal = ctx.state.shared.get('abort.signal') || undefined
  const providers = webReady ? new WebProviders({ settings, log: ctx.log }) : null
  const runner = new AgentRunner({
    maxSteps: resolveStepLimit(process.env.XINGBLOCKS_MAX_STEPS),
    log: ctx.log,
  }).withConfig(ctx.config || {})
  const progress = (event) => {
    if (typeof ctx.progress === 'function') ctx.progress(event)
    else {
      const fn = ctx.state.shared.get('agent.progress')
      if (typeof fn === 'function') fn(event)
    }
  }
  const tools = [
    ...localToolDefs(local.specs),
    ...(local.workspaceDefs || []),
    SUBAGENT_TOOL,
    SUBAGENT_MANY_TOOL,
    WORK_SESSION_TOOL,
    CHAIN_SEARCH_TOOL,
    ...(webReady ? WEB_TOOL_DEFS : []),
  ]
  const toolMeta = {
    ...localToolMeta(local.specs),
    ...(local.workspaceMeta || {}),
    subagent: { risk: 'read', parallelSafe: true, timeoutMs: 300000, resultBudget: 24000 },
    subagent_many: { risk: 'read', parallelSafe: true, timeoutMs: 300000, resultBudget: 30000 },
    work_session: { risk: 'write', parallelSafe: false, timeoutMs: 30000, resultBudget: 8000, approval: false },
    chain_search: { risk: 'read', parallelSafe: true, timeoutMs: 30000, resultBudget: 12000 },
    web_search: { risk: 'network', parallelSafe: true, timeoutMs: 120000, resultBudget: 20000 },
    web_fetch: { risk: 'network', parallelSafe: true, timeoutMs: 120000, resultBudget: 20000 },
  }
  const runTool = (name, args, opts) => {
    if ((local.workspaceDefs || []).some((d) => d.function.name === name)) {
      return runWorkspaceTool(name, args, { root: local.root, signal: opts.signal, deny: MAIN_READ_DENY })
    }
    if (local.specs.some((t) => t.name === name)) {
      return runLocalTool(local.specs, name, args, {
        root: local.root,
        only: '',
        deny: MAIN_READ_DENY,
        signal: opts.signal,
      })
    }
    if (name === 'work_session') {
      return runWorkSessionTool(args, { work: ctx.state.shared.get('platform.work') })
    }
    if (name === 'chain_search') return runChainSearch(args)
    if (name === 'subagent' || name === 'subagent_many') {
      const shared = {
        settings,
        model: ctx.config || {},
        tools: [...localToolDefs(local.readSpecs || []), ...(local.workspaceDefs || []), ...(webReady ? WEB_TOOL_DEFS : [])],
        toolMeta: { ...localToolMeta(local.readSpecs || []), ...(local.workspaceMeta || {}), web_search: toolMeta.web_search, web_fetch: toolMeta.web_fetch },
        runTool: (n, a, o) => {
          if ((local.workspaceDefs || []).some((d) => d.function.name === n)) {
            return runWorkspaceTool(n, a, { root: local.root, signal: o.signal, deny: MAIN_READ_DENY })
          }
          if (local.readSpecs?.some((t) => t.name === n)) {
            return runLocalTool(local.readSpecs, n, a, { root: local.root, only: '', deny: MAIN_READ_DENY, signal: o.signal })
          }
          return runWebTool(n, a, { settings, signal: o.signal, providers })
        },
        signal: opts.signal,
        onEvent: progress,
      }
      return name === 'subagent_many'
        ? runSubagentMany(args, { ...shared, maxSteps: 3 })
        : runSubagent(args, { ...shared, maxSteps: 4 })
    }
    return runWebTool(name, args, {
      settings,
      signal: opts.signal,
      providers,
    })
  }
  const result = await runner.run({
    messages: withWorkDigest(messages, ctx),
    tools,
    toolMeta,
    signal,
    runTool,
    approve: ctx.state.shared.get('agent.approve') || undefined,
    onEvent: (e) => {
      if (e.type === 'text.delta') ctx.emit('chunk', { delta: e.delta })
      else progress(e)
    },
  })
  return { text: result.text, usage: result.usage }
}

export async function handler(messages, ctx) {
  if (!wantsReal(ctx)) return echo(messages, ctx)

  const settings = loadSettings()
  const webReady = publicWeb(settings).ready
  if (settings.web?.enabled === true && !webReady) {
    ctx.fail(new Error('联网搜索已开启，但缺少联网搜索 Key；去「设置 → 联网搜索」补上，或关掉联网'))
    ctx.emit('chunk', { done: true })
    return
  }

  let full = ''
  try {
    const local = mainLocal(ctx, settings)
    // 主会话即使没开工作区/联网，也保留 work_session 这个派活入口。
    const useTools = true
    const r = useTools
      ? await runWithTools(messages, ctx, settings, { local, webReady })
      : await runPlain(messages, ctx)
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
  ctx.state.shared.set('last.answer', full)
  ctx.emit('chunk', { done: true })
  const hist = ctx.state.shared.get('history') ?? []
  ctx.state.shared.set('history', [...hist, { role: 'assistant', content: full }])
}