// registry.js — 法定器官：扫描 manifest、查重、校验连线类型
//
// 只做三件事，不调度、不理解、不解释：
//   1. scan(dir) 把每个含 manifest.json 的目录登记成积木
//   2. validateAssembly(assembly) 校验节点存在、端口存在、类型闭合、无环
//   3. 提供检索（按 id / capabilities / 端口类型）
import fs from 'node:fs'
import path from 'node:path'
import { normalize } from './assembly.js'

/** 基础类型（SPEC §3.1） */
const BASE_TYPES = new Set(['text', 'image', 'audio', 'json', 'signal', 'error', 'messages', 'usage'])
const STREAM_TYPE = /^stream<([a-z]+)>$/

/** 类型名是否合法 */
export function isValidType(t) {
  return BASE_TYPES.has(t) || STREAM_TYPE.test(t)
}

/** 拆别名.端口.子端口 */
function splitRef(ref) {
  const parts = String(ref).split('.')
  if (parts.length < 2) return null
  return { alias: parts[0], port: parts[1], sub: parts.slice(2).join('.') || null }
}

export class Registry {
  #blocks = new Map()

  /** 扫描积木目录。返回 { ok, errors } */
  scan(blocksDir) {
    const errors = []
    let names = []
    try { names = fs.readdirSync(blocksDir) } catch (e) {
      return { ok: false, errors: ['积木目录读不到: ' + blocksDir] }
    }

    for (const name of names) {
      const dir = path.join(blocksDir, name)
      const mf = path.join(dir, 'manifest.json')
      if (!fs.existsSync(mf)) continue

      let m
      try { m = JSON.parse(fs.readFileSync(mf, 'utf8')) }
      catch (e) { errors.push(`${name}/manifest.json 解析失败: ${e.message}`); continue }

      // 出生证必填项
      if (!m.id) { errors.push(`${name}: manifest 缺 id`); continue }
      if (!m.title) errors.push(`${name}: manifest 缺 title`)
      // description 是 AI 认识这块积木的唯一依据：没有它，积木在说明书里就是空白的
      if (!m.description) errors.push(`${name}: manifest 缺 description（AI 靠它认识这块积木）`)
      if (this.#blocks.has(m.id)) { errors.push(`id 重复: ${m.id}（${name} 与 ${this.#blocks.get(m.id).dir}）`); continue }

      // 端口类型必须合法
      for (const side of ['in', 'out', 'err']) {
        for (const p of m.ports?.[side] ?? []) {
          if (!isValidType(p.type)) errors.push(`${m.id}.${side}.${p.name}: 非法类型 ${p.type}`)
        }
      }

      this.#blocks.set(m.id, {
        id: m.id,
        manifest: m,
        dir,
        entry: path.join(dir, m.main || 'index.js'),
        selftest: m.selftest ? path.join(dir, m.selftest) : null,
      })
    }

    return { ok: errors.length === 0, errors }
  }

  get(id) { return this.#blocks.get(id) }
  size() { return this.#blocks.size }
  entries() { return [...this.#blocks.values()] }

  /** 按能力标签检索 */
  findByCapability(tag) {
    return this.entries().filter((b) => (b.manifest.capabilities ?? []).includes(tag))
  }

  /** 找某个端口定义 */
  findPort(blockId, side, portName) {
    const b = this.#blocks.get(blockId)
    if (!b) return null
    return (b.manifest.ports?.[side] ?? []).find((p) => p.name === portName) ?? null
  }

  /**
   * 校验拼装表。返回 { ok, errors }
   * 校验项：节点存在、端口存在、类型闭合、err 归宿、无环（signal 自环除外）
   */
  validateAssembly(assembly) {
    const errors = []
    // 画布文档（节点带坐标/配置）和旧形状（alias → id 字符串）都接受
    const norm = normalize(assembly)
    const nodes = norm.nodes
    const links = norm.links

    for (const [alias, id] of Object.entries(nodes)) {
      if (!this.#blocks.has(id)) errors.push(`节点 ${alias}: 积木 ${id} 未登记`)
    }

    const edges = []
    for (const link of links) {
      const from = splitRef(link.from)
      const to = splitRef(link.to)
      if (!from || !to) { errors.push(`连线格式错: ${link.from} → ${link.to}`); continue }

      const fromId = nodes[from.alias]
      const toId = nodes[to.alias]
      if (!fromId || !toId) { errors.push(`连线指向未声明节点: ${link.from} → ${link.to}`); continue }

      // pull = "拼装主动去取"，不是数据流：没有对应端口，也不参与环
      if (link.pull) continue

      const fp = this.findPort(fromId, 'out', from.port) || this.findPort(fromId, 'err', from.port)
      const tp = this.findPort(toId, 'in', to.port)
      if (!fp) errors.push(`${from.alias}.${from.port}: ${fromId} 没有这个输出端口`)
      if (!tp) errors.push(`${to.alias}.${to.port}: ${toId} 没有这个输入端口`)
      if (!fp || !tp) continue

      // 类型闭合：剥掉 stream<> 后逐字比较
      if (fp.type !== tp.type) {
        errors.push(`类型不闭合: ${link.from}(${fp.type}) → ${link.to}(${tp.type})`)
        continue
      }
      if (from.sub && !fp.sub?.[from.sub]) {
        errors.push(`子端口不存在: ${link.from}`)
        continue
      }
      // deferred = 跨轮回边（比如"回答"写回记忆）：它不参与同轮排序，也不算环
      if (!link.deferred) edges.push({ from: from.alias, to: to.alias, type: fp.type })
    }

    // 环检测（signal 自环允许）
    const cycle = findCycle(edges)
    if (cycle) errors.push('连线成环: ' + cycle.join(' → '))

    return { ok: errors.length === 0, errors }
  }
}

/** 简单 DFS 找环；signal 自环放行 */
function findCycle(edges) {
  const out = new Map()
  for (const e of edges) {
    if (e.from === e.to && e.type === 'signal') continue
    if (!out.has(e.from)) out.set(e.from, [])
    out.get(e.from).push(e.to)
  }
  const state = new Map() // 0=未访问 1=栈中 2=完成
  const stack = []

  function dfs(n) {
    if (state.get(n) === 1) {
      const i = stack.indexOf(n)
      return [...stack.slice(i), n]
    }
    if (state.get(n) === 2) return null
    state.set(n, 1)
    stack.push(n)
    for (const next of out.get(n) ?? []) {
      const c = dfs(next)
      if (c) return c
    }
    stack.pop()
    state.set(n, 2)
    return null
  }

  for (const n of out.keys()) {
    const c = dfs(n)
    if (c) return c
  }
  return null
}