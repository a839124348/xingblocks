// blocks 目录写入：先有出生证，后有实现
//
// 新建积木只生成三个文件：manifest.json（接口）、index.js（会抛"还没实现"）、
// selftest.js（故意失败，直到真的实现）。这样"骨架"和"能跑"在自测里分得清。
import fs from 'node:fs'
import path from 'node:path'
import { isValidType } from './registry.js'

const ID_RE = /^[a-z][a-z0-9]*(\.[a-z0-9-]+)*$/
const PORT_RE = /^[a-z][a-zA-Z0-9_]*$/

const STUB_INDEX = `// 出生证已立，实现还没写。
// 这块积木现在只有接口：拖进画布、连上线，运行会落进死信。
// 下一步：让 AI 按 manifest 的端口写实现，或者自己写。
export async function handler(input, ctx) {
  throw new Error('还没实现：' + (ctx?.id ?? 'this block'))
}
`

const STUB_SELFTEST = `import assert from 'node:assert'
import fs from 'node:fs'

const m = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
assert.ok(m.ports, 'manifest 缺 ports')
assert.ok(m.description, 'manifest 缺 description（AI 靠它认识这块积木）')

const { handler } = await import('./index.js')
let notImplemented = false
try {
  await handler({}, { id: m.id, config: {}, emit() {}, state: { shared: new Map() } })
} catch (e) {
  notImplemented = /还没实现/.test(e.message)
}
assert.equal(notImplemented, false, '这块积木还没实现：接口定了，index.js 还是空壳')

console.log(m.id + ' selftest ✅')
`

/**
 * 只校验、不落盘。AI 设计接口时先用它把形状过一遍。
 * @returns {{ok:true, spec:object} | {ok:false, errors:string[]}}
 */
export function validateSpec(spec) {
  const errors = []
  const id = String(spec?.id ?? '').trim()
  const title = String(spec?.title ?? '').trim()
  const description = String(spec?.description ?? '').trim()

  if (!ID_RE.test(id)) errors.push('id 只能是小写字母/数字/点（点分段，如 my.block）')
  if (!title) errors.push('缺标题')
  if (!description) errors.push('缺说明（AI 靠它认识这块积木）')

  const ports = { in: [], out: [], err: [{ name: 'error', type: 'error', label: '错误' }] }
  for (const side of ['in', 'out']) {
    const seen = new Set()
    for (const p of spec?.ports?.[side] ?? []) {
      const name = String(p?.name ?? '').trim()
      if (!PORT_RE.test(name)) { errors.push(`${side} 端口名不合法：${name || '(空)'}`); continue }
      if (seen.has(name)) { errors.push(`${side} 端口重名：${name}`); continue }
      seen.add(name)
      if (!isValidType(p?.type)) { errors.push(`${side}.${name} 类型不合法：${p?.type}`); continue }
      const port = { name, type: p.type }
      if (p.label) port.label = String(p.label).trim()
      if (side === 'in') port.required = p.required !== false
      ports[side].push(port)
    }
  }
  if (ports.out.length === 0) errors.push('至少要有 1 个出口（没有出口的积木只能当终点，先把类型想清楚）')

  if (errors.length) return { ok: false, errors }
  return {
    ok: true,
    spec: {
      id,
      title,
      description,
      brief: String(spec?.brief ?? '').trim() || undefined,
      role: String(spec?.role ?? '').trim() || undefined,
      ports,
      capabilities: Array.isArray(spec?.capabilities) ? spec.capabilities : [],
    },
  }
}

/**
 * 校验并落盘一块新积木的骨架。
 * @returns {{ok:true, id:string} | {ok:false, errors:string[]}}
 */
export function createBlockScaffold(blocksDir, spec) {
  const v = validateSpec(spec)
  const errors = v.ok ? [] : [...v.errors]
  const s = v.ok ? v.spec : null

  if (s) {
    const dir = path.join(blocksDir, s.id)
    if (fs.existsSync(dir)) errors.push('同名积木已存在：' + s.id)
  }
  if (errors.length || !s) return { ok: false, errors }

  const dir = path.join(blocksDir, s.id)
  fs.mkdirSync(dir, { recursive: true })
  const manifest = {
    id: s.id,
    version: '0.1.0',
    title: s.title,
    description: s.description,
    ...(s.brief ? { brief: s.brief } : {}),
    ...(s.role ? { role: s.role } : {}),
    ports: s.ports,
    capabilities: s.capabilities,
    selftest: 'selftest.js',
    builtin_source: { type: 'none' },
    deps: { config: [] },
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  fs.writeFileSync(path.join(dir, 'index.js'), STUB_INDEX, 'utf8')
  fs.writeFileSync(path.join(dir, 'selftest.js'), STUB_SELFTEST, 'utf8')
  return { ok: true, id: s.id }
}