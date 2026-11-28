import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decidePermission, normalizeMode, riskOf } from '../src/work/permissions.js'
import { assessTool } from '../src/agent/preflight.js'

test('权限模式：只读 / 标准 / 自动编辑 / 完全访问', () => {
  assert.equal(normalizeMode('nope'), 'edit')
  assert.equal(decidePermission({ mode: 'plan', name: 'read_file' }).decision, 'allow')
  assert.equal(decidePermission({ mode: 'plan', name: 'write_file' }).decision, 'deny')
  assert.equal(decidePermission({ mode: 'plan', name: 'run_command' }).decision, 'deny')
  assert.equal(decidePermission({ mode: 'build', name: 'write_file' }).decision, 'ask')
  assert.equal(decidePermission({ mode: 'build', name: 'run_command' }).decision, 'ask')
  assert.equal(decidePermission({ mode: 'edit', name: 'write_file' }).decision, 'allow')
  assert.equal(decidePermission({ mode: 'edit', name: 'edit_file' }).decision, 'allow')
  assert.equal(decidePermission({ mode: 'edit', name: 'delete_file' }).decision, 'ask')
  assert.equal(decidePermission({ mode: 'edit', name: 'run_command' }).decision, 'ask')
  assert.equal(decidePermission({ mode: 'yolo', name: 'run_command' }).decision, 'allow')
  assert.equal(decidePermission({ mode: 'plan', name: 'work_goal' }).decision, 'deny')
  assert.equal(decidePermission({ mode: 'edit', name: 'work_goal' }).decision, 'allow')
})

test('权限模式：项目里批准过的工具不再重复问', () => {
  const allowed = new Set(['run_command'])
  assert.equal(decidePermission({ mode: 'build', name: 'run_command', allowedTools: allowed }).decision, 'allow')
  assert.equal(decidePermission({ mode: 'plan', name: 'run_command', allowedTools: allowed }).decision, 'deny')
  assert.equal(riskOf('delete_file'), 'destructive')
  assert.equal(riskOf('mcp_call'), 'network')
})

test('预检：项目内绝对路径不拦，项目外绝对路径拦', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-preflight-abs-'))
  try {
    const inside = path.join(root, 'server.mjs').replace(/\\/g, '\\\\')
    const outside = path.join(os.tmpdir(), 'outside.mjs').replace(/\\/g, '\\\\')
    const insideScript = `import { spawn } from 'node:child_process'\nspawn('node', ['${inside}'])\n`
    const outsideScript = `import fs from 'node:fs'\nfs.writeFileSync('${outside}', 'x')\n`
    const a = assessTool('run_node', { script: insideScript }, { root })
    assert.equal(a.verdict, 'review', '项目内绝对路径 + 外部进程 = 需要确认，但不是硬拦')
    const b = assessTool('run_node', { script: outsideScript }, { root })
    assert.equal(b.verdict, 'block')
    assert.match(b.reasons.join('；'), /项目外绝对路径/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})