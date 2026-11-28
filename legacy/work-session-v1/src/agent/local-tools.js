// agent/local-tools.js — 把积木 manifest 里的 tools[] 接进 AgentRunner
//
// 旧的 agent.tool 自己维护一套非流式工具循环；这里只做适配：
//   manifest.tools[] → OpenAI tool defs
//   tool 名 → 积木 run(args, ctx)
// 权限边界沿用积木自己的 root / only：读在 root 内，写在 only 内。
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const RISK_BY_BLOCK = {
  'tool.write': 'write',
  'tool.node': 'exec',
}

const moduleCache = new Map()

export function localToolRisk(spec) {
  return spec?.risk || RISK_BY_BLOCK[spec?.block] || 'read'
}

/** 扫描 registry，收集所有可被 agent 调用的工具。 */
export function collectLocalTools(registry) {
  const out = []
  if (!registry || typeof registry.entries !== 'function') return out
  for (const block of registry.entries()) {
    // 只暴露明确标记为 agent 工具的积木。canvas.ops / memory.heart 也有 tools[]，
    // 但它们是画布/记忆的内部操作，不该被工作会话顺手调用。
    const allowed = String(block?.id || '').startsWith('tool.') || block?.manifest?.agentTools === true
    if (!allowed) continue
    const tools = block?.manifest?.tools
    if (!Array.isArray(tools)) continue
    for (const t of tools) {
      if (!t?.name) continue
      out.push({
        block: block.id,
        entry: block.entry,
        name: String(t.name),
        description: String(t.description || ''),
        parameters: t.parameters || { type: 'object', properties: {} },
        label: String(t.label || t.name),
        risk: localToolRisk({ ...t, block: block.id }),
        parallelSafe: !['write', 'exec'].includes(localToolRisk({ ...t, block: block.id })),
        timeoutMs: localToolRisk({ ...t, block: block.id }) === 'exec' ? 120000 : 30000,
        resultBudget: 12000,
      })
    }
  }
  return out
}

export function localToolDefs(specs = [], { onlyRead = false } = {}) {
  return specs
    .filter((s) => !onlyRead || s.risk === 'read')
    .map((s) => ({
      type: 'function',
      function: {
        name: s.name,
        description: s.description,
        parameters: s.parameters,
      },
    }))
}

export function localToolMeta(specs = {}) {
  const meta = {}
  for (const s of Array.isArray(specs) ? specs : Object.values(specs)) {
    meta[s.name] = {
      risk: s.risk,
      parallelSafe: s.parallelSafe,
      timeoutMs: s.timeoutMs,
      resultBudget: s.resultBudget,
    }
  }
  return meta
}

export async function runLocalTool(specs, name, args, { root, only, extraEnv = {}, signal, deny = [] } = {}) {
  const spec = (specs || []).find((s) => s.name === name)
  if (!spec) throw new Error('没有这个本地工具：' + name)
  if (signal?.aborted) throw new Error('已取消')
  const target = args?.[spec.name === 'list_dir' ? 'dir' : spec.name === 'run_node' ? 'script' : 'path']
  if (target != null && deny.length) {
    const rel = path.relative(root, path.resolve(root, String(target))).split(path.sep).join('/')
    for (const d of deny) {
      const p = String(d || '').replace(/\/+$/, '')
      if (p && (rel === p || rel.startsWith(p + '/'))) throw new Error('这个路径在禁止访问范围内：' + rel)
    }
  }
  let mod = moduleCache.get(spec.entry)
  if (!mod) {
    mod = await import(pathToFileURL(spec.entry).href)
    moduleCache.set(spec.entry, mod)
  }
  if (typeof mod.run !== 'function') throw new Error(spec.block + ' 没有导出 run(args)')
  const env = {
    root,
    only,
    ...extraEnv,
  }
  return await mod.run(args || {}, { config: env })
}