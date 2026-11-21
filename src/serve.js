// serve.js — 画布服务（本地）
//
//   node src/serve.js            → http://127.0.0.1:8770
//
// 只绑 127.0.0.1，没有鉴权。它是开发/自用的编辑面，不是公网服务。
// 职责：托管画布页面、读写装配文档、校验、按当前画布跑一轮。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { Registry } from './registry.js'
import { Runtime } from './runtime.js'
import { normalize, toCanvasDoc, order, idleNodes, layeredLayout } from './assembly.js'
import { createBlockScaffold, validateSpec } from './scaffold.js'
import { chat } from './openai.js'
import { describeCanvas } from './canvas-ops.js'
import { memoryOverview, memoryChain, memorySearch, memoryHeart, memoryHeartSetEnabled, memoryRaw } from './memory.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BLOCKS = path.join(ROOT, 'blocks')
const UI = path.join(ROOT, 'ui')
const DOC = path.join(ROOT, 'assembly.canvas.json')
const EXAMPLE = path.join(ROOT, 'assembly.example.json')
const PORT = Number(process.env.PORT || 8770)

let rt = null
let dirty = true
let lastTrace = null

// ── AI 代笔 ────────────────────────────────────────────

const MODEL = {
  baseURL: process.env.XINGBLOCKS_BASE_URL || 'https://api.deepseek.com/v1',
  model: process.env.XINGBLOCKS_MODEL || 'deepseek-chat',
  apiKeyEnv: process.env.XINGBLOCKS_KEY_ENV || 'DEEPSEEK_API_KEY',
}

const TOOL_SPECS = [
  { block: 'tool.list', name: 'list_dir', description: '列出一个目录里有什么',
    parameters: { type: 'object', properties: { dir: { type: 'string', description: '相对路径，默认 .' } } } },
  { block: 'tool.read', name: 'read_file', description: '读一个文本文件',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { block: 'tool.write', name: 'write_file', description: '写一个文本文件（会覆盖）',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { block: 'tool.node', name: 'run_node', description: '用 node 跑一个脚本，拿回 stdout/stderr/退出码',
    parameters: { type: 'object', properties: { script: { type: 'string' } }, required: ['script'] } },
]

const CANVAS_TOOLS = [
  { block: 'canvas.ops', op: 'describe', name: 'canvas_describe', description: '看当前画布的节点和连线',
    parameters: { type: 'object', properties: {} } },
  { block: 'canvas.ops', op: 'add_node', name: 'canvas_add_node', description: '加一个节点',
    parameters: { type: 'object', properties: { block: { type: 'string', description: '积木 id' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['block'] } },
  { block: 'canvas.ops', op: 'remove_node', name: 'canvas_remove_node', description: '删一个节点（连带删掉它的连线）',
    parameters: { type: 'object', properties: { alias: { type: 'string' } }, required: ['alias'] } },
  { block: 'canvas.ops', op: 'connect', name: 'canvas_connect', description: '连一条线：from="别名.输出端口"，to="别名.输入端口"',
    parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } },
  { block: 'canvas.ops', op: 'disconnect', name: 'canvas_disconnect', description: '断开一条线',
    parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } },
  { block: 'canvas.ops', op: 'set_config', name: 'canvas_set_config', description: '改节点的配置（合并进已有配置）',
    parameters: { type: 'object', properties: { alias: { type: 'string' }, config: { type: 'object' } }, required: ['alias', 'config'] } },
  { block: 'canvas.ops', op: 'check', name: 'canvas_check', description: '整份校验（类型闭合 / 环）',
    parameters: { type: 'object', properties: {} } },
]

function canvasPrompt(desc) {
  const catalog = blockList().map((b) => {
    const fmt = (ps) => (ps?.length ? ps.map((p) => p.name + ':' + p.type).join(',') : '无')
    return `- ${b.id}｜${b.title}｜入 ${fmt(b.ports.in)}｜出 ${fmt(b.ports.out)}`
  }).join('\n')

  return `你是「星枢」拼装画布的配线员。用户用一句话让你改画布：加积木、连线、断线、改配置。

当前画布：
${desc}

积木清单：
${catalog}

规则：
- 连线写成"别名.端口名"，例如 n1.input → n2.trigger。端口必须存在，类型必须相同。
- 能复用现有积木就别造新的；需要新积木时直说"需要先新建 X 积木"，不要假装做到。
- 改完调用 canvas_check，确认没有类型错误、没有环。
- 不要动用户没让你动的东西。
- 最后用一句中文说明你改了什么。`
}

function implementerPrompt(manifest, note) {
  return `你在给「星枢」积木平台写一块积木的实现。

目标目录：blocks/${manifest.id}/
接口契约（manifest.json，id 和端口不许改）：
${JSON.stringify(manifest, null, 2)}

规则：
1. 只许写 blocks/${manifest.id}/index.js 和 blocks/${manifest.id}/selftest.js。写别处会被工具拒绝。
2. index.js 必须 export async function handler(input, ctx)。
   可用：ctx.emit('端口名', 值)、ctx.fail(err)、ctx.config、ctx.state.shared.get/set。
3. 端口的 name 和 type 不许改；只能向已声明的输出端口 emit。
4. selftest.js 必须能跑通：node blocks/${manifest.id}/selftest.js
5. 写完必须自己跑一次 selftest；失败就改，直到通过。
6. 不要写占位实现，不要把异常吞掉。
7. 全部做完再用一句话说明：实现了什么、selftest 过没过。

参考实现可以读 blocks/context.assemble/index.js。${note ? '\n\n补充要求：' + note : ''}`
}

// ── 文档读写 ───────────────────────────────────────────

function seedDoc() {
  // 优先用带记忆的示例（主线完整）；没有就退回最小示例
  const memoryExample = path.join(ROOT, 'assembly.memory.example.json')
  const src = fs.existsSync(memoryExample) ? memoryExample : EXAMPLE
  const example = JSON.parse(fs.readFileSync(src, 'utf8'))
  const norm = normalize(example)
  // 只给没有坐标的节点补坐标；示例里摆好的位置别重排
  const missing = Object.fromEntries(Object.keys(norm.nodes).filter((a) => !norm.layout[a]).map((a) => [a, norm.nodes[a]]))
  if (Object.keys(missing).length) {
    const at = layeredLayout(missing, norm.links)
    for (const [alias, p] of Object.entries(at)) norm.layout[alias] = { x: p[0], y: p[1] }
  }
  const doc = toCanvasDoc(norm)
  fs.writeFileSync(DOC, JSON.stringify(doc, null, 2), 'utf8')
  return doc
}

function readDoc() {
  if (!fs.existsSync(DOC)) return seedDoc()
  try { return JSON.parse(fs.readFileSync(DOC, 'utf8')) }
  catch (e) { throw new Error('assembly.canvas.json 解析失败: ' + e.message) }
}

function writeDoc(doc) {
  if (!doc || typeof doc !== 'object' || !doc.nodes) throw new Error('装配文档缺 nodes')
  fs.writeFileSync(DOC, JSON.stringify(doc, null, 2), 'utf8')
  dirty = true
  return doc
}

// ── 积木清单 ──────────────────────────────────────────

function blockList() {
  const reg = new Registry()
  reg.scan(BLOCKS)
  return reg.entries().map((b) => ({
    id: b.id,
    title: b.manifest.title,
    description: b.manifest.description,
    brief: b.manifest.brief ?? '',
    capabilities: b.manifest.capabilities ?? [],
    role: b.manifest.role ?? '',
    tools: b.manifest.tools ?? [],
    builtin: b.manifest.builtin_source?.type ?? 'none',
    origin: b.manifest.origin ?? 'native',
    ports: {
      in: b.manifest.ports?.in ?? [],
      out: b.manifest.ports?.out ?? [],
      err: b.manifest.ports?.err ?? [],
    },
  }))
}

// ── 运行时 ────────────────────────────────────────────

async function ensureRuntime() {
  if (rt && !dirty) return rt
  if (rt) { await rt.stop(); rt = null }
  const doc = readDoc()
  // 跳过 trigger.*：它们的内置源会去抢 stdin；其余内置源（说明书）要照跑
  rt = new Runtime({
    blocksDir: BLOCKS,
    config: {},
    startBuiltins: true,
    builtinFilter: (id) => !id.startsWith('trigger.'),
    log: () => {},
  })
  await rt.start(doc)
  dirty = false
  return rt
}

function findTrigger(r) {
  for (const [alias, id] of Object.entries(r.assembly.nodes)) {
    if (!id.startsWith('trigger.')) continue
    const blk = r.registry.get(id)
    if ((blk.manifest.ports?.out ?? []).some((p) => p.name === 'input' && p.type === 'text')) return alias
  }
  return null
}

function findUi(r) {
  return Object.entries(r.assembly.nodes)
    .filter(([, id]) => id.startsWith('ui.'))
    .map(([alias]) => alias)
}

/** 给流式事件用的短预览（完整内容在 /api/trace 里） */
function previewValue(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v.length > 200 ? v.slice(0, 200) + `…（${v.length} 字）` : v
  if (Array.isArray(v)) {
    if (v.length && v[0] && typeof v[0] === 'object' && 'role' in v[0]) {
      return `${v.length} 条消息：` + v.map((m) => m.role).join(' / ')
    }
    return `数组 ${v.length} 项`
  }
  if (typeof v === 'object') {
    try { const s = JSON.stringify(v); return s.length > 200 ? s.slice(0, 200) + '…' : s } catch { return '[对象]' }
  }
  return String(v)
}

async function runTurn(text, push) {
  const r = await ensureRuntime()
  const out = []
  for (const alias of findUi(r)) {
    const node = r.started.get(alias)
    if (node) node.ctx.config.write = (s) => out.push(s)
  }
  const trig = findTrigger(r)
  if (!trig) throw new Error('当前画布没有触发器：需要一块 trigger.* 积木，且它有 text 类型的 input 输出端口')

  const steps = []
  const stepByAlias = new Map()
  const pendingIn = new Map()
  const started = new Set()
  const lastPush = new Map()   // alias → 上次推送时间（流式节点每个 chunk 都会结束一次，限流）

  r.onEvent = (e) => {
    if (e.type !== 'node') return
    if (e.phase === 'start') {
      pendingIn.set(e.alias, e.input)
      if (!started.has(e.alias)) {
        started.add(e.alias)
        push({ t: 'node', phase: 'start', alias: e.alias, block: e.block, input: previewValue(e.input) })
      }
    } else if (e.phase === 'end') {
      // 同一个节点可能被调用很多次（流式 chunk 每个字一次）：合成一步，只累加
      const prev = stepByAlias.get(e.alias)
      if (prev) {
        prev.ms += e.ms
        prev.calls += 1
        if (prev.outputs.length < 40) prev.outputs.push(...e.outputs.slice(0, 40 - prev.outputs.length))
        const now = Date.now()
        if (now - (lastPush.get(e.alias) ?? 0) > 120) {
          lastPush.set(e.alias, now)
          push({ t: 'node', phase: 'end', alias: e.alias, ms: prev.ms, calls: prev.calls })
        }
      } else {
        const step = { alias: e.alias, block: e.block, ms: e.ms, calls: 1, input: pendingIn.get(e.alias), outputs: e.outputs }
        stepByAlias.set(e.alias, step)
        steps.push(step)
        push({
          t: 'node', phase: 'end', alias: e.alias, block: e.block, ms: e.ms, calls: 1,
          outputs: e.outputs.map((o) => ({ port: o.port, preview: previewValue(o.value) })),
        })
      }
    } else {
      push({ t: 'node', phase: 'error', alias: e.alias, block: e.block, error: e.error })
    }
  }

  try {
    r.bus.emit(trig + '.input', text)
    await r.flush()
  } finally {
    r.onEvent = null
  }

  lastTrace = { at: Date.now(), steps }
  return { text: out.join(''), dead: r.deadLetter.splice(0) }
}

async function designBlock(want) {
  const blocks = blockList()
  const catalog = blocks.map((b) => {
    const fmt = (ps) => (ps?.length ? ps.map((p) => p.name + ':' + p.type).join(',') : '无')
    return `- ${b.id}｜${b.title}｜${b.brief || ''}｜入 ${fmt(b.ports.in)}｜出 ${fmt(b.ports.out)}`
  }).join('\n')

  const system = `你在给「星枢」积木平台当配线员。用户说要加一个功能，你先判断：

1) 现有积木已经能做到 → action=reuse
2) 现有积木做不到，需要新积木 → action=create，并给出接口

现有积木：
${catalog}

规则：
- 能复用就别造新的。
- 类型只能用：text messages json signal usage stream<chunk> image audio error
- 端口 name 用小写英文；给人看的 label 用中文。
- id 用小写字母/数字/点，例如 my.block。
- description 写给 AI 看（它会照着写实现）：说清收什么、做什么、出什么。
- brief 是给人看的一句话，不超过 18 个字。
- 只输出 JSON，不要 Markdown，不要解释。

格式一（复用）：{"action":"reuse","block":"ui.console","reason":"一句中文"}
格式二（新建）：{"action":"create","reason":"一句中文","manifest":{"id":"my.block","title":"中文名","brief":"一句话","description":"给 AI 的说明","ports":{"in":[{"name":"trigger","type":"text","label":"中文","required":true}],"out":[{"name":"result","type":"json","label":"中文"}]}}}`

  const { message: msg } = await chat(MODEL, {
    messages: [{ role: 'system', content: system }, { role: 'user', content: String(want ?? '') }],
  })
  const text = msg.content ?? ''

  let parsed
  try {
    const a = text.indexOf('{')
    const b = text.lastIndexOf('}')
    if (a < 0 || b <= a) throw new Error('没有 JSON')
    parsed = JSON.parse(text.slice(a, b + 1))
  } catch {
    return { ok: false, error: 'AI 返回的不是 JSON', raw: text.slice(0, 400) }
  }

  if (parsed.action === 'reuse') {
    const hit = blocks.find((x) => x.id === parsed.block)
    if (!hit) return { ok: false, error: 'AI 说复用 ' + parsed.block + '，但积木墙上没有这块' }
    return { ok: true, action: 'reuse', block: hit.id, reason: String(parsed.reason ?? '') }
  }

  if (parsed.action === 'create') {
    const v = validateSpec(parsed.manifest)
    if (!v.ok) return { ok: false, error: 'AI 给的接口不合法：' + v.errors.join('；'), manifest: parsed.manifest }
    return { ok: true, action: 'create', reason: String(parsed.reason ?? ''), manifest: parsed.manifest }
  }

  return { ok: false, error: 'AI 既没说复用也没说新建', raw: text.slice(0, 400) }
}

async function status() {
  const doc = readDoc()
  const reg = new Registry()
  reg.scan(BLOCKS)
  const blocks = Object.fromEntries(reg.entries().map((b) => [b.id, b.manifest]))
  const norm = normalize(doc)
  return {
    running: !!rt && !dirty,
    nodes: Object.keys(norm.nodes).length,
    links: norm.links.length,
    blocks: reg.size(),
    idle: idleNodes(blocks, norm.nodes, norm.links),
    view: norm.view,
  }
}

// ── HTTP ─────────────────────────────────────────────

function send(res, code, obj, type = 'application/json; charset=utf-8') {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj)
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 4 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy() }
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('JSON 解析失败')) }
    })
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname

    if (req.method === 'GET' && (p === '/' || p === '/canvas.html')) {
      const file = path.join(UI, 'canvas.html')
      return send(res, 200, fs.readFileSync(file, 'utf8'), 'text/html; charset=utf-8')
    }

    if (req.method === 'GET' && p === '/api/blocks') return send(res, 200, blockList())
    if (req.method === 'GET' && p === '/api/assembly') return send(res, 200, readDoc())
    if (req.method === 'GET' && p === '/api/status') return send(res, 200, await status())

    if (req.method === 'POST' && p === '/api/blocks') {
      const spec = await readBody(req)
      const r = createBlockScaffold(BLOCKS, spec)
      if (!r.ok) return send(res, 400, { ok: false, error: r.errors.join('；') })
      return send(res, 200, { ok: true, id: r.id })
    }

    if (req.method === 'POST' && p === '/api/assembly') {
      const doc = await readBody(req)
      return send(res, 200, { ok: true, saved: writeDoc(doc) })
    }

    if (req.method === 'POST' && p === '/api/validate') {
      const doc = await readBody(req)
      const reg = new Registry()
      const scanned = reg.scan(BLOCKS)
      if (!scanned.ok) return send(res, 200, { ok: false, errors: scanned.errors })
      const v = reg.validateAssembly(doc)
      const norm = normalize(doc)
      const seq = order(norm.nodes, norm.links, norm.layout)
      const errors = [...v.errors]
      if (seq.cycle) errors.push('连线成环：' + seq.order.join(' → ') + ' → …')
      return send(res, 200, { ok: errors.length === 0, errors, order: seq.order })
    }

    if (req.method === 'POST' && p === '/api/layout') {
      const doc = await readBody(req)
      const norm = normalize(doc)
      return send(res, 200, { ok: true, at: layeredLayout(norm.nodes, norm.links) })
    }

    if (req.method === 'POST' && p === '/api/run') {
      const { input } = await readBody(req)
      if (typeof input !== 'string') return send(res, 400, { ok: false, error: '需要 { "input": "..." }' })
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
      const push = (o) => { try { res.write(JSON.stringify(o) + '\n') } catch { /* 客户端断了 */ } }
      try {
        const result = await runTurn(input, push)
        push({ t: 'done', ...result })
      } catch (e) {
        push({ t: 'error', error: e.message })
      }
      res.end()
      return
    }

    if (req.method === 'GET' && p === '/api/trace') {
      return send(res, 200, lastTrace ?? { steps: [] })
    }

    if (req.method === 'GET' && p === '/api/last-usage') {
      return send(res, 200, rt?.state?.shared?.get('last.usage') ?? { empty: true })
    }

    if (req.method === 'GET' && p === '/api/last-assembly') {
      const snap = rt?.state?.shared?.get('last.assembly') ?? null
      return send(res, 200, snap ?? { empty: true })
    }

    // ── 记忆总览（只读开源核星的数据目录）──────────────
    if (req.method === 'POST' && p === '/api/memory/heart/enable') {
      try {
        const { enabled } = await readBody(req)
        return send(res, 200, memoryHeartSetEnabled({}, !!enabled, 'user'))
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }

    if (req.method === 'GET' && p.startsWith('/api/memory/')) {
      try {
        if (p === '/api/memory/overview') return send(res, 200, memoryOverview({}))
        if (p === '/api/memory/chain') return send(res, 200, memoryChain({}, url.searchParams.get('name') || ''))
        if (p === '/api/memory/search') {
          return send(res, 200, await memorySearch({}, url.searchParams.get('q') || '', {
            limit: url.searchParams.get('limit') || 10,
          }))
        }
        if (p === '/api/memory/heart') return send(res, 200, memoryHeart({}, { date: url.searchParams.get('date') || '' }))
        if (p === '/api/memory/raw') {
          return send(res, 200, memoryRaw({}, {
            t: url.searchParams.get('t') || '',
            q: url.searchParams.get('q') || '',
          }))
        }
      } catch (e) {
        // 内核不在、数据目录没建：给页面一句能看懂的话，不抛 500
        return send(res, 200, { ok: false, error: e.message })
      }
      return send(res, 404, { ok: false, error: '没有这个记忆接口: ' + p })
    }

    if (req.method === 'POST' && p === '/api/ai/design') {
      const { want } = await readBody(req)
      if (!String(want ?? '').trim()) return send(res, 400, { ok: false, error: '先说一句要加什么功能' })
      return send(res, 200, await designBlock(want))
    }

    if (req.method === 'POST' && p === '/api/ai/canvas') {
      const { want } = await readBody(req)
      if (!String(want ?? '').trim()) return send(res, 400, { ok: false, error: '先说一句要改什么' })
      const before = readDoc()
      const desc = describeCanvas(BLOCKS, before)
      if (!desc.ok) return send(res, 400, { ok: false, error: desc.error })
      try { fs.copyFileSync(DOC, DOC + '.bak') } catch { /* 第一次可能没有文件 */ }

      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
      const push = (o) => { try { res.write(JSON.stringify(o) + '\n') } catch { /* 客户端断了 */ } }

      const worker = new Runtime({ blocksDir: BLOCKS, config: {}, startBuiltins: false, log: () => {} })
      try {
        await worker.start({
          nodes: { c: { block: 'context.assemble', at: [0, 0] }, a: { block: 'agent.tool', at: [240, 0] } },
          links: [{ from: 'c.messages', to: 'a.messages' }],
          config: {
            c: { system_prompt: canvasPrompt(desc.text) },
            a: {
              ...MODEL,
              root: ROOT,
              maxRounds: 14,
              stallLimit: 4,
              tools: CANVAS_TOOLS,
              toolEnv: { canvasPath: DOC, blocksDir: BLOCKS },
            },
          },
        })
        const node = worker.started.get('a')
        node.ctx.config.onEvent = (e) => push({ t: 'evt', ...e })
        await worker.inject('c', 'trigger', String(want))
        await worker.flush()
        const hist = worker.state.shared.get('history') ?? []
        push({ t: 'done', answer: hist.at(-1)?.content ?? '', doc: readDoc() })
      } catch (e) {
        push({ t: 'error', error: e.message })
      } finally {
        try { await worker.stop() } catch { /* 忽略 */ }
        res.end()
      }
      return
    }

    if (req.method === 'POST' && p === '/api/canvas/undo') {
      if (!fs.existsSync(DOC + '.bak')) return send(res, 400, { ok: false, error: '没有可撤回的版本' })
      fs.copyFileSync(DOC + '.bak', DOC)
      dirty = true
      return send(res, 200, { ok: true, doc: readDoc() })
    }

    if (req.method === 'POST' && p === '/api/ai/implement') {
      const { id, note } = await readBody(req)
      const blockDir = path.join(BLOCKS, String(id ?? ''))
      const mf = path.join(blockDir, 'manifest.json')
      if (!id || !fs.existsSync(mf)) return send(res, 400, { ok: false, error: '没有这块积木：' + id })
      const manifest = JSON.parse(fs.readFileSync(mf, 'utf8'))

      // NDJSON 流：每行一个事件，画布边收边显示
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      })
      const push = (o) => { try { res.write(JSON.stringify(o) + '\n') } catch { /* 客户端断了 */ } }

      const worker = new Runtime({ blocksDir: BLOCKS, config: {}, startBuiltins: false, log: () => {} })
      try {
        await worker.start({
          nodes: { c: { block: 'context.assemble', at: [0, 0] }, a: { block: 'agent.tool', at: [240, 0] } },
          links: [{ from: 'c.messages', to: 'a.messages' }],
          config: {
            c: { system_prompt: implementerPrompt(manifest, note) },
            a: {
              ...MODEL,
              root: ROOT,
              toolOnly: 'blocks/' + id,
              maxRounds: 16,
              stallLimit: 4,
              tools: TOOL_SPECS,
            },
          },
        })
        const node = worker.started.get('a')
        node.ctx.config.onEvent = (e) => push({ t: 'evt', ...e })
        await worker.inject('c', 'trigger', '开始。')
        await worker.flush()
        const hist = worker.state.shared.get('history') ?? []
        push({ t: 'done', answer: hist.at(-1)?.content ?? '' })
      } catch (e) {
        push({ t: 'error', error: e.message })
      } finally {
        try { await worker.stop() } catch { /* 忽略 */ }
        res.end()
      }
      return
    }

    if (req.method === 'POST' && p === '/api/stop') {
      if (rt) { await rt.stop(); rt = null; dirty = true }
      return send(res, 200, { ok: true })
    }

    return send(res, 404, { ok: false, error: '没有这个路径: ' + p })
  } catch (e) {
    if (res.headersSent) { try { res.end() } catch { /* 已结束 */ } ; return }
    return send(res, 500, { ok: false, error: e.message })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`星枢画布  http://127.0.0.1:${PORT}`)
  console.log(`装配文档  ${DOC}`)
})