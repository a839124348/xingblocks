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
import { ZWorkService } from './work/zcode/service.js'
import { pickFolder } from './folder-picker.js'
import { loadLibrary, saveLibrary, addSticker, removeSticker } from './qq/stickers.js'
import { MainStore } from './main/store.js'
import { MainService } from './main/service.js'
import { createMainRuntime } from './main/runtime.js'
import { handleMainHttp } from './main/http.js'
import { RefineStore } from './refine/store.js'
import { RefineService, REFINE_MODEL } from './refine/service.js'
import { RefineQueue } from './refine/queue.js'
import { AutoRefine } from './refine/auto.js'
import { handleRefineHttp } from './refine/http.js'
import { QqService } from './qq/service.js'
import { BackgroundStore, mimeOf } from './ui/background.js'
import { UsageStore } from './usage.js'
import { BackfillService } from './backfill.js'
import { WakeService } from './wake.js'
import { loadSettings, saveModel, addModel, selectModel, deleteModel, saveWeb, saveSubagent, saveMain, publicModel, publicModels, publicWeb, publicSubagent, publicMain, settingsFile } from './settings.js'
import { WebProviders } from './web/providers.js'
import { EventBus } from './shared/event-bus.js'
import { ModuleRegistry } from './shared/registry.js'
import { UpdateService } from './update.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BLOCKS = path.join(ROOT, 'blocks')
const UI = path.join(ROOT, 'ui')
const THEMES = path.join(UI, 'themes')
const UI_LAYOUT = path.join(UI, 'layout.json')
const DOC = path.join(ROOT, 'assembly.canvas.json')
const EXAMPLE = path.join(ROOT, 'assembly.example.json')
const PORT = Number(process.env.PORT || 8770)
const PROJECTS_ROOT = process.env.XINGSHU_PROJECTS_ROOT || path.join(ROOT, 'projects')
const work = new ZWorkService({ root: PROJECTS_ROOT, blocksDir: path.join(ROOT, 'blocks'), mcpConfig: path.join(ROOT, 'data', 'mcp.json') })
process.on('exit', () => { try { work.mcp.stopAll() } catch { /* ignore */ } })
const PKG_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0' } catch { return '0.0.0' } })()
const updater = new UpdateService({
  root: ROOT,
  repo: process.env.XINGBLOCKS_UPDATE_REPO || 'a839124348/xingblocks',
  branch: process.env.XINGBLOCKS_UPDATE_BRANCH || 'main',
  token: process.env.XINGBLOCKS_UPDATE_TOKEN || process.env.GITHUB_TOKEN || '',
  currentVersion: PKG_VERSION,
  log: (m) => console.log(m),
})
const WORK_ACTIVE = path.join(ROOT, 'data', 'work-active.json')
const backgrounds = new BackgroundStore({ root: ROOT })

function rememberWorkDir(dir) {
  try {
    fs.mkdirSync(path.dirname(WORK_ACTIVE), { recursive: true })
    fs.writeFileSync(WORK_ACTIVE, JSON.stringify({ dir: path.resolve(dir), at: new Date().toISOString() }, null, 1), 'utf8')
  } catch { /* 记不住不影响打开 */ }
}

function forgetWorkDir() {
  try { fs.rmSync(WORK_ACTIVE, { force: true }) } catch { /* ignore */ }
}

function restoreWorkDir() {
  try {
    const j = JSON.parse(fs.readFileSync(WORK_ACTIVE, 'utf8'))
    const dir = String(j?.dir || '')
    if (dir && fs.existsSync(path.join(dir, 'project.md'))) work.open(dir, { forceSwitch: true })
  } catch { /* 没记录 / 项目不在了就空着 */ }
}
restoreWorkDir()
const QQ_DATA = path.join(ROOT, 'data', 'qq')
const STICKERS_DIR = path.join(QQ_DATA, 'stickers')
const STICKERS_FILE = path.join(QQ_DATA, 'stickers.json')
const QQ_CONFIG = process.env.QQ_CONFIG || path.join(ROOT, 'data', 'qq.json')

let rt = null
let docRev = 0
let rtRev = -1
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
  try {
    const doc = JSON.parse(fs.readFileSync(DOC, 'utf8'))
    // 旧模板的 llm.echo 自动升级成「模型（自动）」：设置里配好 key 就用真模型。
    let changed = false
    for (const n of Object.values(doc.nodes || {})) {
      if (n && n.block === 'llm.echo') { n.block = 'llm.router'; changed = true }
    }
    if (changed) {
      fs.writeFileSync(DOC, JSON.stringify(doc, null, 2), 'utf8')
      docRev += 1
    }
    return doc
  } catch (e) { throw new Error('assembly.canvas.json 解析失败: ' + e.message) }
}

function writeDoc(doc) {
  if (!doc || typeof doc !== 'object' || !doc.nodes) throw new Error('装配文档缺 nodes')
  fs.writeFileSync(DOC, JSON.stringify(doc, null, 2), 'utf8')
  docRev += 1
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
  if (rt && rtRev === docRev) return rt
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
  rtRev = docRev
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

async function runTurn(text, push, opts = {}) {
  const r = opts.runtime ? await opts.runtime() : await ensureRuntime()
  // 主会话可以传 AbortSignal：客户端点「停止」时，模型流也跟着断。
  r.state.shared.set('abort.signal', opts.signal || null)
  r.state.shared.set('attachments', Array.isArray(opts.attachments) ? opts.attachments : [])
  // 每轮先清空最终回答；流式 chunk 只负责显示，最终落盘以模型积木发出的完整 answer 为准。
  r.state.shared.set('last.answer', '')
  // AgentRunner 的结构事件：tool.start / tool.result / compression 等。
  r.state.shared.set('agent.progress', (event) => {
    if (!event || !event.type) return
    push({ t: event.type, ...event })
  })
  // 主会话可以通过 work_session 工具创建/打开工作会话。
  r.state.shared.set('platform.work', work)
  r.state.shared.set('agent.approve', opts.approvals
    ? (req) => opts.approvals.ask({
      ...req,
      signal: opts.signal,
      onEvent: (event) => push({ t: event.type, ...event }),
    })
    : null)
  const out = []
  for (const alias of findUi(r)) {
    const node = r.started.get(alias)
    if (node) {
      node.ctx.config.write = (s) => {
        out.push(s)
        // 主会话要逐字显示；画布试跑仍只看最后结果。
        if (opts.stream) push({ t: 'chunk', delta: s })
      }
    }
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
    r.state.shared.delete('attachments')
  }
  if (opts.signal?.aborted) {
    const e = new Error('这一轮已经停止')
    e.name = 'AbortError'
    throw e
  }

  lastTrace = { at: Date.now(), steps }
  const finalAnswer = r.state.shared.get('last.answer')
  return {
    // 流式显示走 chunk；落盘用模型积木的完整 answer，避免只拿到第一段 chunk。
    text: typeof finalAnswer === 'string' && finalAnswer ? finalAnswer : out.join(''),
    dead: r.deadLetter.splice(0),
    history: r.state.shared.get('history') ?? [],
    usage: r.state.shared.get('last.usage') ?? null,
  }
}

// ── 轴程模块：主会话 ──────────────────────────────────
const platformBus = new EventBus()
const mainStore = new MainStore({ root: ROOT })
const usageStore = new UsageStore({ root: ROOT })
const backfillService = new BackfillService({ log: console })
const mainService = new MainService({
  store: mainStore,
  createRuntime: () => createMainRuntime({ blocksDir: BLOCKS, doc: readDoc(), log: () => {} }),
  runTurn,
  getDocRev: () => docRev,
  bus: platformBus,
  onUsage: (kind, usage) => usageStore.record(kind, usage),
  log: (m) => console.log(m),
})
const refiner = new RefineService({
  store: new RefineStore({ root: ROOT }),
  chatFn: chat,
  bus: platformBus,
  model: REFINE_MODEL,
  stub: process.env.XINGBLOCKS_STUB === '1',
  onUsage: (kind, usage) => usageStore.record(kind, usage),
  log: (m) => console.log(m),
})
const autoRefine = new AutoRefine({
  queue: new RefineQueue({ root: ROOT }),
  refiner,
  loadTurns: (ids) => mainStore.byIds(ids),
  bus: platformBus,
  log: (m) => console.log(m),
})
const qqService = new QqService({
  root: ROOT,
  mainService,
  getDoc: readDoc,
  getDocRev: () => docRev,
  blocksDir: BLOCKS,
  bus: platformBus,
  onUsage: (kind, usage) => usageStore.record(kind, usage),
  log: (m) => console.log(m),
})
const wakeService = new WakeService({
  root: ROOT,
  mainService,
  qqService,
  bus: platformBus,
  log: (m) => console.log(m),
})
work.bus = platformBus
const modules = new ModuleRegistry()
modules.register(mainService)
modules.register(refiner)
modules.register(autoRefine)
modules.register(qqService)
modules.register(wakeService)
for (const name of ['main-session', 'refiner', 'auto-refine', 'qq-bridge', 'wake']) {
  const inited = await modules.init(name)
  if (!inited.ok) throw new Error(name + ' init 失败: ' + inited.reason)
  const started = await modules.start(name)
  if (!started.ok) throw new Error(name + ' start 失败: ' + started.reason)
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

function localDate(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

function qqGroupStats() {
  const root = path.join(ROOT, 'data', 'qq', 'groups')
  if (!fs.existsSync(root)) return { groups: 0, messages: 0 }
  let groups = 0
  let messages = 0
  for (const g of fs.readdirSync(root)) {
    const dir = path.join(root, g)
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue
    let active = false
    const members = path.join(dir, 'members')
    if (fs.existsSync(members)) {
      for (const f of fs.readdirSync(members)) {
        if (!f.endsWith('.jsonl')) continue
        active = true
        try { messages += fs.readFileSync(path.join(members, f), 'utf8').split(/\r?\n/).filter(Boolean).length } catch { /* ignore */ }
      }
    }
    if (active) groups += 1
  }
  return { groups, messages }
}

/** 核星总览页要的 /api/stats：从星枢现有的记忆/提炼/QQ 数据拼。 */
async function memoryStats() {
  try {
    const ov = memoryOverview({})
    const st = ov.store || {}
    const chains = Array.isArray(ov.chains) ? ov.chains : []
    const nodes = chains.reduce((n, c) => n + (Number(c.nodes) || 0), 0)
    const needHeader = chains.filter((c) => c.needHeader || c.needRefresh).length
    const idx = ov.index || {}
    const inbox = refiner.state().inbox || {}
    const auto = autoRefine.state()
    const usage = usageStore.state(14)
    const today = localDate()
    const firstDay = String(st.firstDay || '')
    let companionDays = 0
    if (firstDay) {
      const a = new Date(firstDay + 'T00:00:00')
      const b = new Date(today + 'T00:00:00')
      companionDays = Math.max(1, Math.round((b - a) / 86400000) + 1)
    }
    const qq = qqGroupStats()

    // 草稿、创意池直接来自 memoryOverview；旧历史补链状态来自核星 Backfill。
    let backfill = { status: 'none', processedRecords: 0, totalRecords: 0, batches: 0, addedNodes: 0 }
    try {
      const bf = backfillService.status()
      if (bf.ok !== false) {
        backfill = {
          ...backfill,
          ...bf,
          totalRecords: Number(bf.estimate?.records) || Number(bf.totalRecords) || 0,
        }
      }
    } catch { /* 补链状态读不到就当没开始 */ }

    // 音乐陪听是核星仓库 sidecar 写的统计，不在 data 里。
    let music = { count: 0, last_song: '', last_artist: '', last_at: '' }
    try {
      const musicFile = path.join(path.dirname(ov.source.core), 'music', 'listen-stats.json')
      music = { ...music, ...JSON.parse(fs.readFileSync(musicFile, 'utf8')) }
    } catch { /* 没装陪听就是空 */ }

    return {
      ok: true,
      version: '0.1.0',
      today,
      generatedAt: new Date().toISOString(),
      memory: {
        total: Number(st.records) || 0,
        today: Number(st.today) || 0,
        days: Number(st.days) || 0,
        firstDay,
        lastDay: String(st.lastDay || ''),
      },
      companion: { days: companionDays, firstDay },
      music,
      tokens: {
        today: usage.today,
        history: usage.history,
      },
      draft: ov.draft || { pending: 0, oldest: null, newest: null },
      vectors: { indexed: Number(idx.indexed) || 0, model: String(idx.model || ''), dim: Number(idx.dim) || 0 },
      chains: { chains: chains.length, branches: chains.length, nodes, needHeader },
      backfill,
      qqGroups: qq,
      topics: ov.topics || { open: 0, promoted: 0, total: 0 },
      refine: {
        runs: Number(auto.queue?.callsToday) || 0,
        lastRunAt: auto.lastRunAt || ov.refine?.lastRunAt || '',
        llmPending: Number(inbox.pending) || 0,
        deadLetters: 0,
        lastError: auto.lastError || ov.refine?.lastError || '',
        lastLlmError: '',
      },
      service: {
        health: { ok: true, model: String(idx.model || '本地') },
        status: { stopped: false },
      },
      onboarding: {},
    }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

async function status() {
  const doc = readDoc()
  const reg = new Registry()
  reg.scan(BLOCKS)
  const blocks = Object.fromEntries(reg.entries().map((b) => [b.id, b.manifest]))
  const norm = normalize(doc)
  return {
    running: !!rt && rtRev === docRev,
    mainRunning: mainService.running,
    mainBusy: mainService.busy,
    mainModule: modules.status()['main-session']?.state ?? 'unknown',
    refineRunning: refiner.running,
    refineBusy: refiner.busy,
    refineInbox: refiner.state().inbox,
    refineModule: modules.status().refiner?.state ?? 'unknown',
    autoRefine: autoRefine.state(),
    autoModule: modules.status()['auto-refine']?.state ?? 'unknown',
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

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > limit) { reject(new Error('请求体过大')); req.destroy() }
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('JSON 解析失败')) }
    })
    req.on('error', reject)
  })
}

function isLocalRequest(req) {
  const a = String(req.socket?.remoteAddress || '')
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname

    if (req.method === 'GET' && (p === '/' || p === '/canvas.html')) {
      const file = path.join(UI, 'canvas.html')
      return send(res, 200, fs.readFileSync(file, 'utf8'), 'text/html; charset=utf-8')
    }
    if (req.method === 'GET' && (p === '/memory' || p === '/memory.html')) {
      const file = path.join(UI, 'memory.html')
      if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: 'memory.html 缺失' })
      return send(res, 200, fs.readFileSync(file, 'utf8'), 'text/html; charset=utf-8')
    }
    if (req.method === 'GET' && (p === '/qq' || p === '/qq.html')) {
      const file = path.join(UI, 'qq.html')
      if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: 'qq.html 缺失' })
      return send(res, 200, fs.readFileSync(file, 'utf8'), 'text/html; charset=utf-8')
    }

    // ── 轴程前端模块：只允许 ui/ 下的 js/css，防目录穿越 ──
    if (req.method === 'GET' && p.startsWith('/ui/')) {
      const file = path.resolve(UI, p.slice('/ui/'.length))
      const inside = file === UI || file.startsWith(UI + path.sep)
      const ext = path.extname(file).toLowerCase()
      if (!inside || !['.js', '.css'].includes(ext) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return send(res, 404, { ok: false, error: 'not found' })
      }
      return send(res, 200, fs.readFileSync(file, 'utf8'), ext === '.js'
        ? 'text/javascript; charset=utf-8'
        : 'text/css; charset=utf-8')
    }

    // ── UI 改装：主题 / 布局（都是 JSON，改了不用重编译）──
    if (req.method === 'GET' && p === '/api/ui/themes') {
      const themes = []
      if (fs.existsSync(THEMES)) {
        for (const f of fs.readdirSync(THEMES)) {
          if (!f.endsWith('.json')) continue
          try {
            const j = JSON.parse(fs.readFileSync(path.join(THEMES, f), 'utf8'))
            themes.push({ id: j.id || f.replace(/\.json$/, ''), label: j.label || j.id || f })
          } catch { /* 坏主题跳过 */ }
        }
      }
      return send(res, 200, { ok: true, themes })
    }
    if (req.method === 'GET' && p === '/api/ui/theme') {
      const name = String(url.searchParams.get('name') || 'default').replace(/[^a-zA-Z0-9_-]/g, '')
      const file = path.join(THEMES, name + '.json')
      if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: '没有这个主题: ' + name })
      try {
        const theme = JSON.parse(fs.readFileSync(file, 'utf8'))
        theme.background = backgrounds.public(name)
        return send(res, 200, { ok: true, ...theme })
      } catch (e) { return send(res, 200, { ok: false, error: '主题 JSON 坏了：' + e.message }) }
    }
    if (req.method === 'GET' && p === '/api/ui/background') {
      const theme = String(url.searchParams.get('theme') || 'default')
      return send(res, 200, { ok: true, background: backgrounds.public(theme) })
    }
    if (req.method === 'GET' && p === '/api/ui/background/file') {
      const theme = String(url.searchParams.get('theme') || 'default')
      const file = backgrounds.filePath(theme)
      if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found') }
      res.writeHead(200, {
        'content-type': mimeOf(file),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      return res.end(fs.readFileSync(file))
    }
    if (req.method === 'POST' && p === '/api/ui/background') {
      try {
        const body = await readBody(req, 12 * 1024 * 1024)
        const theme = String(body?.theme || 'default')
        const background = backgrounds.set(theme, {
          filename: body?.filename,
          data: body?.data,
          opacity: body?.opacity,
          dim: body?.dim,
          blur: body?.blur,
        })
        return send(res, 200, { ok: true, background })
      } catch (e) {
        return send(res, 400, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/ui/background/settings') {
      try {
        const body = await readBody(req)
        const theme = String(body?.theme || 'default')
        const background = backgrounds.update(theme, {
          opacity: body?.opacity,
          dim: body?.dim,
          blur: body?.blur,
        })
        return send(res, 200, { ok: true, background })
      } catch (e) {
        return send(res, 400, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/ui/background/remove') {
      try {
        const body = await readBody(req)
        backgrounds.remove(String(body?.theme || 'default'))
        return send(res, 200, { ok: true })
      } catch (e) {
        return send(res, 400, { ok: false, error: e.message })
      }
    }
    if (req.method === 'GET' && p === '/api/ui/layout') {
      const def = { palette: true, inspector: true, paletteWidth: 236, inspectorWidth: 292 }
      if (!fs.existsSync(UI_LAYOUT)) return send(res, 200, { ok: true, ...def, defaults: true })
      try {
        const j = JSON.parse(fs.readFileSync(UI_LAYOUT, 'utf8'))
        return send(res, 200, { ok: true, ...def, ...j })
      } catch (e) {
        return send(res, 200, { ok: false, error: '布局 JSON 坏了：' + e.message })
      }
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

    // ── 主会话：HTTP 适配器在 src/main/http.js ─────────────
    if (p.startsWith('/api/main/')) {
      await handleMainHttp({
        req,
        res,
        url,
        service: mainService,
        bus: platformBus,
        send,
        readBody,
      })
      return
    }

    // ── 主动唤醒（默认关；手动触发不受开关限制）──────────
    if (p === '/api/wake' || p === '/api/wake/config') {
      if (req.method === 'GET') return send(res, 200, wakeService.state())
      if (req.method === 'POST') {
        try {
          const body = await readBody(req)
          if (p === '/api/wake/config') return send(res, 200, wakeService.updateConfig(body || {}))
          return send(res, 200, wakeService.setEnabled(!!body?.enabled))
        } catch (e) {
          return send(res, 200, { ok: false, error: e.message })
        }
      }
      return send(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (req.method === 'POST' && p === '/api/wake/trigger') {
      try {
        const r = await wakeService.trigger({ manual: true })
        return send(res, 200, r)
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }

    // ── 通用提炼 LLM：平台级，不属于任何一个会话 ─────────
    if (p.startsWith('/api/refine/')) {
      await handleRefineHttp({
        req,
        res,
        url,
        service: refiner,
        autoService: autoRefine,
        send,
        readBody,
        mainTurns: (limit) => mainStore.transcript(limit),
      })
      return
    }

    if (req.method === 'GET' && p === '/api/last-usage') {
      const usage = mainService.lastUsage() || rt?.state?.shared?.get('last.usage')
      return send(res, 200, usage ?? { empty: true })
    }

    if (req.method === 'GET' && p === '/api/last-assembly') {
      const snap = mainService.lastAssembly() || rt?.state?.shared?.get('last.assembly') || null
      return send(res, 200, snap ?? { empty: true })
    }

    // ── 记忆总览（只读开源核星的数据目录）──────────────
    if (req.method === 'GET' && p === '/api/stats') {
      return send(res, 200, await memoryStats())
    }

    // ── 平台设置：模型地址 / key / 路径 ─────────────────
    if (p === '/api/update/state') {
      if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method not allowed' })
      return send(res, 200, { ok: true, ...updater.state() })
    }
    if (p === '/api/update/check') {
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
      const r = await updater.check({ force: true })
      return send(res, 200, { ok: true, ...r })
    }
    if (p === '/api/update/apply') {
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const r = await updater.apply()
        send(res, 200, { ok: true, ...r })
        setTimeout(() => updater.restart(), 800)
        return
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (p === '/api/update/rollback') {
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const r = await updater.rollback()
        send(res, 200, { ok: true, ...r })
        setTimeout(() => updater.restart(), 800)
        return
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (p === '/api/settings') {
      if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method not allowed' })
      const settings = loadSettings()
      return send(res, 200, {
        ok: true,
        version: '0.1.0',
        model: publicModel(settings),
        models: publicModels(settings),
        activeModelId: settings.activeModelId,
        web: publicWeb(settings),
        subagent: publicSubagent(settings),
        main: publicMain(settings),
        paths: { settings: settingsFile(), data: path.join(ROOT, 'data') },
      })
    }
    if (req.method === 'POST' && p === '/api/settings/model') {
      try {
        const body = await readBody(req)
        const saved = saveModel(body || {})
        return send(res, 200, { ok: true, model: publicModel(saved), models: publicModels(saved), activeModelId: saved.activeModelId })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/settings/models') {
      try {
        const body = await readBody(req)
        const action = String(body?.action || '')
        let saved
        if (action === 'add') saved = addModel(body.profile || body || {})
        else if (action === 'select') saved = selectModel(body.id)
        else if (action === 'delete') saved = deleteModel(body.id)
        else if (action === 'update') saved = saveModel({ ...(body.profile || {}), id: body.id || body.profile?.id })
        else throw new Error('action 只能是 add / select / delete / update')
        return send(res, 200, {
          ok: true,
          model: publicModel(saved),
          models: publicModels(saved),
          activeModelId: saved.activeModelId,
        })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/settings/test') {
      try {
        const body = await readBody(req)
        const model = {
          ...loadSettings().model,
          ...(body?.baseURL ? { baseURL: String(body.baseURL).trim() } : {}),
          ...(body?.model ? { model: String(body.model).trim() } : {}),
          ...(body?.apiKey ? { apiKey: String(body.apiKey).trim() } : {}),
          ...(body?.apiKeyEnv ? { apiKeyEnv: String(body.apiKeyEnv).trim() } : {}),
          ...(body?.timeoutMs ? { timeoutMs: Number(body.timeoutMs) } : {}),
        }
        const started = Date.now()
        const r = await chat({ ...model, maxTokens: 8, temperature: 0 }, {
          messages: [{ role: 'user', content: '只回复 OK' }],
        })
        return send(res, 200, {
          ok: true,
          ms: Date.now() - started,
          reply: String(r.message?.content || '').slice(0, 80),
          model: model.model,
        })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/settings/web') {
      try {
        const body = await readBody(req)
        const saved = saveWeb(body || {})
        return send(res, 200, { ok: true, web: publicWeb(saved) })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/settings/subagent') {
      try {
        const body = await readBody(req)
        const saved = saveSubagent(body || {})
        return send(res, 200, { ok: true, subagent: publicSubagent(saved) })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/settings/main') {
      try {
        const body = await readBody(req)
        const saved = saveMain(body || {})
        return send(res, 200, { ok: true, main: publicMain(saved) })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/web/search') {
      try {
        const body = await readBody(req)
        const query = String(body?.query || '').trim()
        if (!query) return send(res, 200, { ok: false, error: '需要 query' })
        const providers = new WebProviders({ settings: loadSettings() })
        const r = await providers.search(query)
        return send(res, 200, { ok: true, provider: r.provider, answer: r.answer || '', sources: r.sources || [] })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/web/fetch') {
      try {
        const body = await readBody(req)
        const url = String(body?.url || '').trim()
        if (!url) return send(res, 200, { ok: false, error: '需要 url' })
        const providers = new WebProviders({ settings: loadSettings() })
        const r = await providers.fetchUrl(url)
        return send(res, 200, {
          ok: true,
          provider: r.provider,
          url: r.url,
          title: r.title,
          summary: r.summary || '',
          content: r.content || '',
          truncated: !!r.truncated,
          sources: r.sources || [],
        })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }

    // ── 旧历史补链（核星 Backfill）────────────────────
    if (p === '/api/backfill') {
      if (req.method === 'GET') return send(res, 200, backfillService.status())
      return send(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (req.method === 'POST' && p === '/api/backfill/start') {
      try {
        const body = await readBody(req)
        return send(res, 200, await backfillService.start({ maxBatches: body?.maxBatches }))
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/backfill/pause') {
      try {
        return send(res, 200, backfillService.pause())
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/backfill/preview') {
      try {
        const body = await readBody(req)
        return send(res, 200, await backfillService.preview({ batches: body?.batches }))
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }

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
        if (p === '/api/memory/chain') {
          const full = url.searchParams.get('full') !== '0' && url.searchParams.get('digest') !== '1'
          const offsetRaw = url.searchParams.get('offset')
          const limitRaw = url.searchParams.get('limit')
          return send(res, 200, memoryChain({}, url.searchParams.get('name') || '', {
            full,
            offset: offsetRaw === null ? null : Number(offsetRaw) || 0,
            limit: Number(limitRaw) || 500,
          }))
        }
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
        if (p === '/api/memory/raw-refs') {
          const dir = url.searchParams.get('dir') || ''
          const refs = url.searchParams.get('refs') || ''
          if (!dir && /(?:^|,)main:/.test(refs)) {
            return send(res, 200, mainService.rawByRefs(refs))
          }
          return send(res, 200, work.rawByRefs(dir, refs))
        }
      } catch (e) {
        // 内核不在、数据目录没建：给页面一句能看懂的话，不抛 500
        return send(res, 200, { ok: false, error: e.message })
      }
      return send(res, 404, { ok: false, error: '没有这个记忆接口: ' + p })
    }

    // ── 工作会话（项目文件夹 / 目标 / 规则 / 流水 / 检查点）──
    if (p === '/api/agent/approve') {
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
      const body = await readBody(req)
      try {
        const ok = work.approve(body.approvalId || body.id, body.decision) ||
        mainService.approve(body.approvalId || body.id, body.decision)
        return send(res, 200, { ok, error: ok ? '' : '审批单不存在或已过期' })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
    }
    if (req.method === 'POST' && p === '/api/fs/pick-folder') {
      if (!isLocalRequest(req)) return send(res, 403, { ok: false, error: '只允许本机打开选择窗口' })
      try {
        const body = await readBody(req)
        const r = await pickFolder({ initial: body.initial, title: '选择项目文件夹' })
        return send(res, 200, { ok: true, ...r })
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message || String(e) })
      }
    }
    if (p.startsWith('/api/work/')) {
      try {
        if (req.method === 'POST' && p === '/api/work/open') {
          const { dir, forceSwitch } = await readBody(req)
          if (!dir) return send(res, 200, { ok: false, error: '需要 dir：项目文件夹路径' })
          try {
            const r = work.open(dir, { forceSwitch: !!forceSwitch })
            rememberWorkDir(dir)
            return send(res, 200, r)
          } catch (e) {
            return send(res, 200, { ok: false, error: e.message || String(e) })
          }
        }
        if (req.method === 'POST' && p === '/api/work/create') {
          const { dir, id, title, forceSwitch, templateId } = await readBody(req)
          if (!dir) return send(res, 200, { ok: false, error: '需要 dir：项目文件夹路径' })
          try {
            const r = work.create(dir, { id, title, forceSwitch: !!forceSwitch, templateId })
            rememberWorkDir(dir)
            return send(res, 200, r)
          } catch (e) {
            return send(res, 200, { ok: false, error: e.message || String(e) })
          }
        }
        if (req.method === 'GET' && p === '/api/work/templates') return send(res, 200, work.templates())
        if (req.method === 'GET' && p === '/api/work/artifact') {
          try {
            const abs = work.artifactPath(url.searchParams.get('path') || '')
            res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
            return res.end(fs.readFileSync(abs))
          } catch (e) {
            return send(res, 200, { ok: false, error: e.message })
          }
        }
        if (req.method === 'GET' && p === '/api/work/state') return send(res, 200, work.state())
        if (req.method === 'GET' && p === '/api/work/snapshot') {
          return send(res, 200, work.snapshot({
            turns: Number(url.searchParams.get('turns')) || 60,
            events: Number(url.searchParams.get('events')) || 400,
          }))
        }
        if (req.method === 'GET' && p === '/api/work/scan') {
          return send(res, 200, { ok: true, root: PROJECTS_ROOT, projects: work.scan() })
        }
        if (req.method === 'GET' && p === '/api/work/find') {
          return send(res, 200, {
            ok: true,
            query: url.searchParams.get('q') || '',
            matches: work.find(url.searchParams.get('q') || ''),
          })
        }
        if (req.method === 'POST' && p === '/api/work/goal') {
          const body = await readBody(req)
          return send(res, 200, work.goal(body.action, body))
        }
        if (req.method === 'POST' && p === '/api/work/permission-mode') {
          const body = await readBody(req)
          return send(res, 200, work.setPermissionMode(body.mode))
        }
        if (req.method === 'POST' && p === '/api/work/rules') {
          const body = await readBody(req)
          return send(res, 200, work.rules(body.action, body))
        }
        if (req.method === 'POST' && p === '/api/work/decision') {
          const body = await readBody(req)
          return send(res, 200, work.decision(body))
        }
        if (req.method === 'POST' && p === '/api/work/turn') {
          const body = await readBody(req)
          return send(res, 200, { ok: true, turn: work.appendTurn(body) })
        }
        if (req.method === 'POST' && p === '/api/work/abort') {
          return send(res, 200, work.abortRun())
        }
        if (req.method === 'POST' && p === '/api/work/chat/stream') {
          const body = await readBody(req)
          if (!String(body.text || '').trim() && !(Array.isArray(body.attachments) && body.attachments.length)) return send(res, 200, { ok: false, error: '先说一句' })
          res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
          const ctrl = new AbortController()
          res.on('close', () => { if (!res.writableEnded) ctrl.abort() })
          const push = (o) => { try { res.write(JSON.stringify(o) + '\n') } catch { /* 客户端断了 */ } }
          try {
            const r = await work.chatStream(body.text, {
              signal: ctrl.signal,
              model: body.model,
              attachments: body.attachments,
              onEvent: (e) => push({ t: e.type, ...e }),
            })
            push({ t: 'done', ...r })
          } catch (e) {
            push({ t: 'error', error: e.message })
          } finally {
            try { res.end() } catch { /* 已断开 */ }
          }
          return
        }
        if (req.method === 'POST' && p === '/api/work/resume') {
          const body = await readBody(req)
          res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
          const ctrl = new AbortController()
          res.on('close', () => { if (!res.writableEnded) ctrl.abort() })
          const push = (o) => { try { res.write(JSON.stringify(o) + '\n') } catch { /* 客户端断了 */ } }
          try {
            const r = await work.resumeStream({
              mode: body.mode || 'continue',
              model: body.model,
              signal: ctrl.signal,
              onEvent: (e) => push({ t: e.type, ...e }),
            })
            push({ t: 'done', ...r })
          } catch (e) {
            push({ t: 'error', error: e.message })
          } finally {
            try { res.end() } catch { /* 已断开 */ }
          }
          return
        }
        if (req.method === 'POST' && p === '/api/work/chat') {
          const body = await readBody(req)
          if (!String(body.text || '').trim() && !(Array.isArray(body.attachments) && body.attachments.length)) return send(res, 200, { ok: false, error: '先说一句' })
          return send(res, 200, await work.chat(body.text, { model: body.model, attachments: body.attachments }))
        }
        if (req.method === 'GET' && p === '/api/work/turns') {
          return send(res, 200, { ok: true, ...work.readTurns({ tail: Number(url.searchParams.get('tail')) || 0 }) })
        }
        if (req.method === 'GET' && p === '/api/work/tasks') {
          return send(res, 200, { ok: true, ...work.tasks() })
        }
        if (req.method === 'POST' && p === '/api/work/task') {
          const body = await readBody(req)
          return send(res, 200, work.task(body.action, body))
        }
        if (req.method === 'POST' && p === '/api/work/segment') {
          const body = await readBody(req)
          return send(res, 200, work.compressSegment(body))
        }
        if (req.method === 'POST' && p === '/api/work/rollback') {
          const body = await readBody(req)
          return send(res, 200, work.rollbackLastRun(body))
        }
        if (req.method === 'GET' && p === '/api/work/events') {
          return send(res, 200, work.events({ tail: Number(url.searchParams.get('tail')) || 400 }))
        }
        if (req.method === 'POST' && p === '/api/work/checkpoint') {
          const body = await readBody(req)
          return send(res, 200, work.checkpoint(body))
        }
        if (req.method === 'POST' && p === '/api/work/settle') {
          const body = await readBody(req)
          return send(res, 200, work.settleRun(body))
        }
        if (req.method === 'POST' && p === '/api/work/finish') {
          const body = await readBody(req)
          return send(res, 200, work.finish(body))
        }
        if (req.method === 'POST' && p === '/api/work/close') {
          const r = work.close()
          forgetWorkDir()
          return send(res, 200, r)
        }
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
      return send(res, 404, { ok: false, error: '没有这个工作接口: ' + p })
    }

    // ── QQ：接入状态 + 图片表情库 ───────────────────────
    if (p === '/api/qq-transport') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      const st = qqService.state()
      let cfg = {}
      try { cfg = JSON.parse(fs.readFileSync(QQ_CONFIG, 'utf8')) } catch { /* 没配置就是默认 OneBot */ }
      const officialConfigured = !!(
        (cfg.official?.appId && cfg.official?.clientSecret)
        || (process.env.QQ_APP_ID && process.env.QQ_CLIENT_SECRET)
      )
      if (req.method === 'GET') {
        return send(res, 200, {
          ok: true,
          override: null,
          status: {
            selected: cfg.transport === 'official' ? 'official' : 'onebot',
            onebotConfigured: true,
            officialConfigured,
            ownerConfigured: !!st.ownerId,
            connected: !!st.connected,
            enabled: !!st.enabled,
            running: !!st.running,
            transport: st.transport,
          },
        })
      }
      if (req.method === 'POST') {
        try {
          const body = await readBody(req)
          const transport = String(body?.transport || '').toLowerCase()
          if (transport !== 'onebot' && transport !== 'official') {
            return send(res, 400, { ok: false, error: 'transport 只能是 onebot / official' })
          }
          if (transport === 'official' && !officialConfigured) {
            return send(res, 400, { ok: false, error: '官方 transport 还没配 appId / clientSecret' })
          }
          cfg.transport = transport
          fs.mkdirSync(path.dirname(QQ_CONFIG), { recursive: true })
          const tmp = QQ_CONFIG + '.' + process.pid + '.tmp'
          fs.writeFileSync(tmp, JSON.stringify(cfg, null, 1) + '\n', 'utf8')
          fs.renameSync(tmp, QQ_CONFIG)
          return send(res, 200, { ok: true, transport, restartRequired: true })
        } catch (e) {
          return send(res, 400, { ok: false, error: e.message })
        }
      }
      return send(res, 405, { ok: false, error: 'method not allowed' })
    }

    if (p.startsWith('/api/qq/')) {
      try {
        if (req.method === 'GET' && p === '/api/qq/status') {
          let cfg = {}
          try { cfg = JSON.parse(fs.readFileSync(QQ_CONFIG, 'utf8')) } catch { /* 没配置就是干跑默认 */ }
          const lib = loadLibrary(STICKERS_FILE)
          const live = qqService.state()
          return send(res, 200, {
            ok: true,
            config: {
              url: String(cfg.onebot?.url || 'ws://127.0.0.1:3001'),
              ownerId: String(cfg.ownerId || ''),
              groups: Array.isArray(cfg.groups) ? cfg.groups.map(String) : [],
              dryRun: cfg.dryRun !== false,
            },
            stickers: (lib.items || []).length,
            enabled: live.enabled,
            running: live.running,
            connected: live.connected,
            selfId: live.selfId,
            groupRuntimes: live.groupRuntimes,
          })
        }
        if (req.method === 'GET' && p === '/api/qq/stickers') {
          const lib = loadLibrary(STICKERS_FILE)
          return send(res, 200, { ok: true, items: lib.items || [] })
        }
        if (req.method === 'GET' && p === '/api/qq/stickers/file') {
          const lib = loadLibrary(STICKERS_FILE)
          const item = (lib.items || []).find((x) => x.id === url.searchParams.get('id'))
          if (!item) { res.writeHead(404); return res.end('not found') }
          const file = path.join(STICKERS_DIR, item.file)
          if (!fs.existsSync(file)) { res.writeHead(404); return res.end('missing') }
          const ext = path.extname(file).toLowerCase()
          const mime = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
          res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' })
          return res.end(fs.readFileSync(file))
        }
        if (req.method === 'POST' && p === '/api/qq/stickers/add') {
          const body = await readBody(req)
          const lib = loadLibrary(STICKERS_FILE)
          addSticker(lib, {
            dir: STICKERS_DIR,
            filename: body.filename,
            data: body.data,
            name: body.name,
            tags: body.tags,
            desc: body.desc,
          })
          saveLibrary(STICKERS_FILE, lib)
          return send(res, 200, { ok: true, items: lib.items })
        }
        if (req.method === 'POST' && p === '/api/qq/stickers/remove') {
          const body = await readBody(req)
          const lib = loadLibrary(STICKERS_FILE)
          removeSticker(lib, String(body.id || ''), { dir: STICKERS_DIR })
          saveLibrary(STICKERS_FILE, lib)
          return send(res, 200, { ok: true, items: lib.items })
        }
        if (req.method === 'POST' && p === '/api/qq/stickers/toggle') {
          const body = await readBody(req)
          const lib = loadLibrary(STICKERS_FILE)
          const item = (lib.items || []).find((x) => x.id === body.id)
          if (!item) return send(res, 200, { ok: false, error: '没有这个表情' })
          item.enabled = !!body.enabled
          item.updatedAt = new Date().toISOString()
          saveLibrary(STICKERS_FILE, lib)
          return send(res, 200, { ok: true, items: lib.items })
        }
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message })
      }
      return send(res, 404, { ok: false, error: '没有这个 QQ 接口: ' + p })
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
      docRev += 1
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
      if (rt) { await rt.stop(); rt = null; rtRev = -1 }
      await mainService.stopRuntime()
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
  console.log(`轴程模块  ${JSON.stringify(modules.status())}`)
  updater.start()
})

// 轴程生命周期：先停运行时，再停模块，最后销毁。
let closing = false
async function shutdown(signal) {
  if (closing) return
  closing = true
  console.log(`\n[星枢] ${signal}，正在收尾…`)
  updater.stop()
  try {
    if (rt) { await rt.stop(); rt = null; rtRev = -1 }
    for (const name of Object.keys(modules.status())) {
      await modules.stop(name)
      await modules.destroy(name)
    }
  } catch (e) {
    console.error('[星枢] 收尾失败: ' + e.message)
  } finally {
    server.close(() => process.exit(0))
    const t = setTimeout(() => process.exit(0), 1500)
    t.unref?.()
  }
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))