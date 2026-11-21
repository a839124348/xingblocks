import assert from 'node:assert'
import fs from 'node:fs'

const m = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
const ins = Object.fromEntries(m.ports.in.map((p) => [p.name, p]))
assert.equal(ins.trigger.type, 'text')
assert.equal(ins.trigger.required, true, 'trigger 必须是驱动端口')
assert.equal(ins.manual.required, false, 'manual 可选——拔掉内省器也要能跑')
assert.equal(m.ports.out[0].type, 'messages')

const { handler } = await import('./index.js')

function makeCtx() {
  const shared = new Map()
  let out = null
  return {
    ctx: {
      config: { system_prompt: '你是星绪。', index: [{ id: 'a', title: '甲', state: '推进中' }] },
      state: { shared: { get: (k) => shared.get(k), set: (k, v) => shared.set(k, v) } },
      emit: (port, v) => { assert.equal(port, 'messages'); out = v },
    },
    shared,
    get out() { return out },
  }
}

// ── 只追加：说明书在两轮里必须一致（它来自内省器，启动时给一次） ──
const a = makeCtx()
await handler({ trigger: '第一句', manual: '说明书' }, a.ctx)
const first = a.out
assert.equal(first.at(-1).content, '第一句')
assert.equal(first[0].role, 'system')

await handler({ trigger: '第二句', manual: '说明书' }, a.ctx)
assert.deepEqual(a.out.slice(0, first.length), first, '上一轮的整条请求必须是这一轮的前缀')
assert.equal(a.shared.get('history').length, 2)

// ── 拔掉内省器也要能跑（manual 可选） ──
const b = makeCtx()
await handler({ trigger: '没说明书' }, b.ctx)
assert.equal(b.out.filter((msg) => msg.role === 'system').length, 2, '没有人说明书时只有人格 + 索引两段 system')
assert.equal(b.out.at(-1).content, '没说明书')

console.log('context.assemble selftest ✅')