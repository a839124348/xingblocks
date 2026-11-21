// canvas-ops.js — 让 AI 能改画布：看、加、删、连、断、改配置
//
// 所有改动都走同一条路：读文档 → 改 → 整份重新校验 → 通过才落盘。
// 校验不通过就整份回滚，不留"改了一半"的画布。
import { normalize, toCanvasDoc, idleNodes } from './assembly.js'
import { Registry } from './registry.js'

function splitRef(ref) {
  const s = String(ref ?? '')
  const i = s.lastIndexOf('.')
  if (i <= 0) return [null, null]
  return [s.slice(0, i), s.slice(i + 1)]
}

function fmtPorts(ps) {
  if (!ps?.length) return '无'
  return ps.map((p) => `${p.name}${p.label ? '(' + p.label + ')' : ''}:${p.type}${p.required ? '*' : ''}`).join(', ')
}

/** 画布的人话描述：给 AI 看，也给用户看 */
export function describeCanvas(blocksDir, rawDoc) {
  const reg = new Registry()
  const scan = reg.scan(blocksDir)
  if (!scan.ok) return { ok: false, error: scan.errors.join('；') }

  const norm = normalize(rawDoc)
  const byId = Object.fromEntries(reg.entries().map((b) => [b.id, b.manifest]))
  const lines = ['节点：']

  for (const [alias, id] of Object.entries(norm.nodes)) {
    const m = byId[id]
    lines.push(`- ${alias} = ${id}（${m?.title ?? '未登记'}）入 ${fmtPorts(m?.ports?.in)}｜出 ${fmtPorts(m?.ports?.out)}`)
  }
  if (!Object.keys(norm.nodes).length) lines.push('（空）')

  lines.push('连线：')
  const dataLinks = norm.links.filter((l) => !l.pull)
  if (!dataLinks.length) lines.push('（无）')
  for (const l of dataLinks) lines.push(`- ${l.from} → ${l.to}${l.deferred ? '（跨轮）' : ''}`)

  const pulls = norm.links.filter((l) => l.pull)
  if (pulls.length) {
    lines.push('取用（拼装主动去取，不是数据流）：')
    for (const l of pulls) lines.push(`- ${l.from} ← ${l.to}`)
  }

  const v = reg.validateAssembly(rawDoc)
  lines.push('状态：' + (v.ok ? '校验通过' : '有错：' + v.errors.join('；')))

  const idle = idleNodes(byId, norm.nodes, norm.links)
  if (idle.length) lines.push('待命（没连线也没触发源）：' + idle.join(', '))

  return { ok: true, text: lines.join('\n'), valid: v.ok, errors: v.errors }
}

/**
 * 执行一次画布操作。
 * @returns {{ result: object, doc?: object }} doc 存在表示需要落盘
 */
export function applyOp(blocksDir, rawDoc, op, args = {}) {
  const reg = new Registry()
  const scan = reg.scan(blocksDir)
  if (!scan.ok) return { result: { ok: false, error: scan.errors.join('；') } }

  const norm = normalize(rawDoc)
  const byId = Object.fromEntries(reg.entries().map((b) => [b.id, b.manifest]))
  const okk = (message, extra = {}) => ({ result: { ok: true, message, ...extra } })
  const fail = (error) => ({ result: { ok: false, error } })
  const commit = (message, extra = {}) => {
    const doc = toCanvasDoc(norm)
    const v = reg.validateAssembly(doc)
    if (!v.ok) return { result: { ok: false, error: '改完校验不过，已回滚：' + v.errors.join('；') } }
    return { result: { ok: true, message, ...extra }, doc }
  }

  switch (op) {
    case 'describe': {
      const d = describeCanvas(blocksDir, rawDoc)
      return d.ok ? okk(d.text) : fail(d.error)
    }

    case 'add_node': {
      const id = String(args.block ?? '')
      if (!byId[id]) return fail('积木墙上没有 ' + id + '。可用的有：' + Object.keys(byId).join(', '))
      let n = 1
      while (norm.nodes['n' + n]) n++
      const alias = 'n' + n
      const xs = Object.values(norm.layout).map((p) => p?.x ?? 0)
      const x = Number.isFinite(args.x) ? Number(args.x) : (xs.length ? Math.max(...xs) + 220 : 120)
      const y = Number.isFinite(args.y) ? Number(args.y) : 140
      norm.nodes[alias] = id
      norm.layout[alias] = { x, y }
      return commit(`已加节点 ${alias} = ${id}`, { alias })
    }

    case 'remove_node': {
      const alias = String(args.alias ?? '')
      if (!norm.nodes[alias]) return fail('没有这个节点：' + alias)
      delete norm.nodes[alias]
      delete norm.layout[alias]
      delete norm.config[alias]
      norm.links = norm.links.filter((l) => splitRef(l.from)[0] !== alias && splitRef(l.to)[0] !== alias)
      return commit('已删节点 ' + alias)
    }

    case 'connect': {
      const { from, to } = args
      // kind=pull：声明"拼装去取记忆"，不检查端口类型
      if (args.kind === 'pull') {
        const [fa] = splitRef(from)
        const [ta] = splitRef(to)
        if (!norm.nodes[fa] || !norm.nodes[ta]) return fail('节点不存在：' + (!norm.nodes[fa] ? fa : ta))
        if (norm.links.some((l) => l.pull && l.from === from && l.to === to)) return fail('这条取用关系已经有了')
        norm.links.push({ from, to, pull: true })
        return commit(`已声明取用 ${from} ← ${to}`)
      }
      const [fa, fp] = splitRef(from)
      const [ta, tp] = splitRef(to)
      if (!fa || !ta) return fail('连线要写成 "别名.端口名"，例如 n1.input → n2.trigger')
      if (fa === ta) return fail('不能连到自己')
      const fm = byId[norm.nodes[fa]]
      const tm = byId[norm.nodes[ta]]
      if (!fm || !tm) return fail('节点不存在：' + (!fm ? fa : ta))
      const fport = [...(fm.ports?.out ?? []), ...(fm.ports?.err ?? [])].find((p) => p.name === fp)
      const tport = (tm.ports?.in ?? []).find((p) => p.name === tp)
      if (!fport) return fail(`${fa}.${fp} 不是 ${fm.id} 的输出端口`)
      if (!tport) return fail(`${ta}.${tp} 不是 ${tm.id} 的输入端口`)
      if (fport.type !== tport.type) return fail(`类型不闭合：${fport.type} → ${tport.type}，中间需要一块转换积木`)
      if (norm.links.some((l) => l.from === from && l.to === to)) return fail('这条线已经连过了')
      norm.links.push({ from, to })
      return commit(`已连 ${from} → ${to}`)
    }

    case 'disconnect': {
      const { from, to } = args
      const before = norm.links.length
      norm.links = norm.links.filter((l) => !(l.from === from && l.to === to))
      if (norm.links.length === before) return fail('没有这条线：' + from + ' → ' + to)
      return commit(`已断开 ${from} → ${to}`)
    }

    case 'set_config': {
      const alias = String(args.alias ?? '')
      if (!norm.nodes[alias]) return fail('没有这个节点：' + alias)
      let cfg
      try {
        cfg = typeof args.config === 'string' ? JSON.parse(args.config) : args.config
      } catch {
        return fail('config 不是合法 JSON')
      }
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return fail('config 必须是对象')
      norm.config[alias] = { ...(norm.config[alias] ?? {}), ...cfg }
      return commit(`已更新 ${alias} 的配置`)
    }

    case 'check': {
      const v = reg.validateAssembly(rawDoc)
      return okk(v.ok ? '校验通过' : '有错：' + v.errors.join('；'))
    }

    default:
      return fail('不认识的操作：' + op)
  }
}