import test from 'node:test'
import assert from 'node:assert/strict'
import { looksLikeExecutionClaim, guardAnswer, inspectAnswer } from '../src/work/guard.js'

test('执行声明检测：完成式、测试输出、服务启动', () => {
  assert.equal(looksLikeExecutionClaim('已写入 package.json'), true)
  assert.equal(looksLikeExecutionClaim('新增了 src/server.js'), true)
  assert.equal(looksLikeExecutionClaim('服务起来了，监听 :8765 无报错'), true)
  assert.equal(looksLikeExecutionClaim('tests 32 / pass 32 / fail 0'), true)
  assert.equal(looksLikeExecutionClaim('exit 0'), true)
  assert.equal(looksLikeExecutionClaim('我建议新增 src/server.js，下一步再写'), false)
  assert.equal(looksLikeExecutionClaim('可以先做网页界面，然后再接粘贴'), false)
})

test('回答守卫：无工具调用时直接给未完成状态，不再复述模型原文', () => {
  const fake = '已写入 public/ime.html，服务已启动，tests 32 / pass 32。'
  const warned = guardAnswer(fake, 0)
  assert.match(warned, /^未完成：/)
  assert.match(warned, /本轮没有调用任何工具/)
  assert.doesNotMatch(warned, /已写入 public\/ime\.html/)
  assert.equal(guardAnswer(fake, { toolCalls: 3, toolNames: ['write_file', 'run_command'] }), fake)
})

test('回答守卫：工具回执成功才算写入/执行；空文件不算', () => {
  const fake = '已写入 src/a.js，测试通过。'
  const ok = {
    toolCalls: 2,
    toolNames: ['write_file', 'run_command'],
    toolResults: [
      { name: 'write_file', ok: true, text: '{"path":"src/a.js","bytes":120,"verified":true}' },
      { name: 'run_command', ok: true, text: 'exit 0\n tests 32 / pass 32' },
    ],
  }
  assert.equal(guardAnswer(fake, ok), fake)

  const empty = {
    toolCalls: 1,
    toolNames: ['write_file'],
    toolResults: [{ name: 'write_file', ok: true, text: '{"path":"src/a.js","bytes":0}' }],
  }
  const emptyWarn = guardAnswer('已写入 src/a.js。', empty)
  assert.match(emptyWarn, /^未完成：/)
  assert.match(emptyWarn, /文件为空/)
  assert.match(emptyWarn, /下一步：重新写入非空内容/)

  const failed = {
    toolCalls: 1,
    toolNames: ['write_file'],
    toolResults: [{ name: 'write_file', ok: false, text: 'Error: 回读校验失败：写入后文件为空' }],
  }
  const failedWarn = guardAnswer('已写入 src/a.js。', failed)
  assert.match(failedWarn, /^未完成：/)
  assert.match(failedWarn, /没有成功的写入工具回执/)

  const archive = {
    toolCalls: 1,
    toolNames: ['project_archive'],
    toolResults: [{ name: 'project_archive', ok: true, text: '{"ok":true,"section":"九、当前状态","bytes":900}' }],
  }
  assert.equal(guardAnswer('已写入项目档案。', archive), '已写入项目档案。')
})

test('回答守卫：说测试通过但回执没有通过证据时要警告', () => {
  const meta = {
    toolCalls: 1,
    toolNames: ['run_command'],
    toolResults: [{ name: 'run_command', ok: true, text: 'exit 1\nfail 1 / pass 31' }],
  }
  const warned = guardAnswer('已运行 npm test，tests 32 / pass 32。', meta)
  assert.match(warned, /^未完成：/)
  assert.match(warned, /没有 exit 0 \/ tests passed 证据/)
  assert.match(warned, /下一步：重跑测试/)
})

test('回答守卫：有读工具但没有写入/执行回执时分别警告', () => {
  const readOnly = { toolCalls: 2, toolNames: ['read_file', 'list_dir'] }
  const writeWarn = guardAnswer('已写入 src/server.js。', readOnly)
  assert.match(writeWarn, /没有成功的写入工具回执/)
  const execWarn = guardAnswer('已运行 npm test，tests 32 / pass 32。', readOnly)
  assert.match(execWarn, /没有成功的执行工具回执/)
  const okWrite = guardAnswer('已写入 src/server.js。', { toolCalls: 1, toolNames: ['write_file'] })
  assert.equal(okWrite, '已写入 src/server.js。')
  const okExec = guardAnswer('已运行 npm test，tests 32 / pass 32。', { toolCalls: 1, toolNames: ['run_command'] })
  assert.equal(okExec, '已运行 npm test，tests 32 / pass 32。')
})

test('回答守卫：模型已承认没有工具回执时不重复警告', () => {
  const honest = '本轮没有调用任何工具，也没有工具回执；前面说的“已写入”不成立。'
  assert.equal(guardAnswer(honest, 0), honest)
})

test('回答守卫：检查结果和原文分开，页面不再被整段替换', () => {
  const raw = '已写入 public/ime.html，服务已启动。'
  const r = inspectAnswer(raw, { toolCalls: 0, toolNames: [], toolResults: [] })
  assert.equal(r.ok, false)
  assert.equal(r.answer, raw, '原文必须保留')
  assert.match(r.message, /^未完成：/)
  assert.match(r.message, /下一步：/)
  const ok = inspectAnswer('我先读一下项目档案。', { toolCalls: 1, toolNames: ['read_file'] })
  assert.equal(ok.ok, true)
  assert.equal(ok.message, '')
})