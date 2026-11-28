import test from 'node:test'
import assert from 'node:assert/strict'
import { emptyRules, addRule, replaceRule, retireRule, renderRules, ruleBudget, validateRules } from '../src/work/rules.js'

test('规则卡：加规则自动编号，默认待审', () => {
  let d = emptyRules()
  d = addRule(d, { level: 'never', when: '任何时候', do: '不要删除项目档案' })
  assert.equal(d.rules.length, 1)
  assert.equal(d.rules[0].id, 'R-001')
  assert.equal(d.rules[0].status, 'pending')
  assert.equal(validateRules(d).ok, true)
  assert.match(renderRules(d), /待审 · 禁止/)
})

test('规则卡：重复内容、非法级别会被拒', () => {
  let d = emptyRules()
  d = addRule(d, { id: 'R-001', level: 'must', when: '改完', do: '跑测试', status: 'active' })
  assert.throws(() => addRule(d, { level: 'must', when: '改完', do: '跑测试' }), /已有同样内容/)
  assert.throws(() => addRule(d, { level: 'maybe', when: 'x', do: 'y' }), /level/)

  const bad = { ...d, rules: [{ ...d.rules[0], when: '' }] }
  assert.equal(validateRules(bad).ok, false)
})

test('规则卡：替换、退休、渲染顺序', () => {
  let d = emptyRules()
  d = addRule(d, { id: 'R-001', level: 'should', when: '写文档', do: '用主动语态', status: 'active' })
  d = addRule(d, { id: 'R-002', level: 'must', when: '改完', do: '跑测试', status: 'active' })
  d = addRule(d, { id: 'R-003', level: 'never', when: 'Windows cmd 传参', do: '不要经过 cmd 引号，用 spawn 参数数组', status: 'active' })

  d = replaceRule(d, 'R-001', { do: '用短句' })
  assert.equal(d.rules.find((r) => r.id === 'R-001').do, '用短句')

  d = retireRule(d, 'R-002', '已经有 CI 兜底')
  assert.equal(d.rules.find((r) => r.id === 'R-002').status, 'retired')

  const text = renderRules(d)
  assert.ok(!text.includes('跑测试'), '退休规则不该出现')
  const lines = text.split('\n')
  assert.match(lines[0], /禁止/, '禁止级排最前')
  assert.match(lines[1], /应该/)

  const b = ruleBudget(d)
  assert.equal(b.count, 2)
  assert.ok(b.tokens > 0)
})

test('规则卡：空卡也能校验通过', () => {
  const d = emptyRules()
  const v = validateRules(d)
  assert.equal(v.ok, true)
  assert.equal(renderRules(d), '')
})