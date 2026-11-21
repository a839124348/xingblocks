// assembly.js — 画布文档 ↔ 运行语义 的翻译层
//
// 画布是事实源（用户摆的那个样子），运行时要的是"别名 → 积木 id + 连线"。
// 这个文件负责两件事：
//   1. normalize：把画布文档（节点带坐标/配置）翻译成运行时能吃的形状
//   2. order：从连线推出执行顺序；同层并列时按画布位置（左→右、上→下）打破平手
//
// 为什么不是"位置直接决定顺序"：原始设想里没有显式连线，位置就是顺序。
// 现在有了端口类型，连线才是真实的语义，位置降级为阅读顺序和平手裁决。
// 两者同时存在时，一个说不清谁对谁错的画布比没有画布更糟。

/** 画布文档 → { nodes: {alias:id}, layout: {alias:{x,y}}, config, links, view } */
export function normalize(doc) {
  const raw = doc ?? {}
  const nodes = {}
  const layout = {}
  const config = {}

  for (const [alias, v] of Object.entries(raw.nodes ?? {})) {
    if (typeof v === 'string') {
      // 旧格式（v0 的 assembly.json）：nodes: { alias: 'block.id' }
      nodes[alias] = v
      continue
    }
    if (!v || typeof v !== 'object' || !v.block) continue
    nodes[alias] = v.block
    if (Array.isArray(v.at)) layout[alias] = { x: Number(v.at[0]) || 0, y: Number(v.at[1]) || 0 }
    if (v.config && typeof v.config === 'object') config[alias] = { ...v.config }
  }

  // 兼容独立的 config 映射（v0 形状）
  for (const [alias, c] of Object.entries(raw.config ?? {})) {
    config[alias] = { ...(config[alias] ?? {}), ...c }
  }

  return {
    version: raw.version ?? '0.2',
    nodes,
    layout,
    config,
    links: Array.isArray(raw.links) ? raw.links.map((l) => ({ from: l.from, to: l.to, ...(l.deferred ? { deferred: true } : {}), ...(l.pull ? { pull: true } : {}) })) : [],
    view: raw.view ?? { x: 0, y: 0, k: 1 },
  }
}

/** 运行时形状 → 画布文档（保存时用，保留坐标与配置） */
export function toCanvasDoc({ nodes, layout, config, links, view }) {
  const out = {}
  for (const [alias, id] of Object.entries(nodes)) {
    out[alias] = { block: id, at: [layout[alias]?.x ?? 0, layout[alias]?.y ?? 0] }
    if (config[alias] && Object.keys(config[alias]).length) out[alias].config = config[alias]
  }
  return { version: '0.2', nodes: out, links, view: view ?? { x: 0, y: 0, k: 1 } }
}

/**
 * 拓扑顺序。Kahn 算法，同层并列按位置排（x 小的先，其次 y 小的先）。
 * 有环时返回已排出的部分 + `cycle: true`，由调用方决定报错还是照跑。
 */
export function order(nodes, links, layout = {}) {
  const aliases = Object.keys(nodes)
  const indeg = new Map(aliases.map((a) => [a, 0]))
  const out = new Map(aliases.map((a) => [a, []]))
  const seen = new Set()

  for (const l of links) {
    if (l.deferred || l.pull) continue   // 跨轮边、取用边都不参与同轮排序
    const from = String(l.from).split('.')[0]
    const to = String(l.to).split('.')[0]
    if (!indeg.has(from) || !indeg.has(to)) continue
    const key = from + '→' + to
    if (seen.has(key)) continue
    seen.add(key)
    out.get(from).push(to)
    indeg.set(to, indeg.get(to) + 1)
  }

  const rank = (a) => {
    const p = layout[a]
    if (!p) return [Infinity, Infinity]
    return [p.x, p.y]
  }
  const cmp = (a, b) => {
    const [ax, ay] = rank(a)
    const [bx, by] = rank(b)
    return ax - bx || ay - by
  }

  const ready = aliases.filter((a) => indeg.get(a) === 0).sort(cmp)
  const sorted = []
  while (ready.length) {
    const a = ready.shift()
    sorted.push(a)
    for (const b of out.get(a)) {
      indeg.set(b, indeg.get(b) - 1)
      if (indeg.get(b) === 0) {
        ready.push(b)
        ready.sort(cmp)
      }
    }
  }

  return { order: sorted, cycle: sorted.length !== aliases.length }
}

/** 画布上的"待命"判定：没有任何 in 端口被连线，且没有内置源 */
export function idleNodes(blocks, nodes, links) {
  const wired = new Set(links.map((l) => String(l.to).split('.')[0]))
  const idle = []
  for (const [alias, id] of Object.entries(nodes)) {
    if (wired.has(alias)) continue
    const m = blocks?.[id]
    if (!m) continue
    if (m.builtin_source && m.builtin_source.type !== 'none') continue
    idle.push(alias)
  }
  return idle
}

/**
 * 分层排布：按数据流深度分列，同列上下堆叠。
 * 没有连线的节点（比如内省器）落在第 0 列，和触发器并排——
 * 它们本来就在同一条"起手"上。
 */
export function layeredLayout(nodes, links, { colGap = 200, rowGap = 140, left = 60, top = 120 } = {}) {
  const aliases = Object.keys(nodes)
  const depth = new Map(aliases.map((a) => [a, 0]))
  const edges = []
  for (const l of links) {
    if (l.deferred || l.pull) continue   // 跨轮边、取用边都不参与分层
    const f = String(l.from).split('.')[0]
    const t = String(l.to).split('.')[0]
    if (depth.has(f) && depth.has(t)) edges.push([f, t])
  }
  // 松弛到收敛（图小，最多 n 轮）
  for (let n = 0; n < aliases.length; n++) {
    let moved = false
    for (const [f, t] of edges) {
      if (depth.get(t) < depth.get(f) + 1) { depth.set(t, depth.get(f) + 1); moved = true }
    }
    if (!moved) break
  }

  const cols = new Map()
  for (const a of aliases) {
    const d = depth.get(a)
    if (!cols.has(d)) cols.set(d, [])
    cols.get(d).push(a)
  }
  const at = {}
  for (const [d, list] of [...cols.entries()].sort((x, y) => x[0] - y[0])) {
    list.sort()
    list.forEach((a, i) => { at[a] = [left + d * colGap, top + i * rowGap] })
  }
  return at
}