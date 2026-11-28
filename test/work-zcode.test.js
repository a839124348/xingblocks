import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runZWorkLoop, zcodeContinuation } from '../src/work/zcode/loop.js'
import { ZCODE_PROTOCOL } from '../src/work/zcode/prompt.js'
import { ZWorkService } from '../src/work/zcode/service.js'

test('ZCode 协议：未完成任务、失败回执会继续；任务清零后才允许反问/讨论', () => {
  const base = { stopReason: 'end', text: '第一步做完了。', toolResults: [] }
  assert.match(zcodeContinuation(base, { openTasks: [{ title: '第二个任务', status: 'todo' }] }), /第二个任务/)
  assert.match(
    zcodeContinuation({ ...base, text: '要我继续吗？' }, { openTasks: [{ title: 'x' }] }),
    /不要停下来问用户/,
    '还有任务时，模型反问用户不能算收尾',
  )
  assert.equal(zcodeContinuation({ ...base, text: '要我继续吗？' }, { openTasks: [] }), null)
  assert.equal(zcodeContinuation({ ...base, text: '先讨论一下方案，不要动手。' }, { openTasks: [{ title: 'x' }] }), null)
  assert.equal(zcodeContinuation({
    ...base,
    toolResults: [{ name: 'run_command', ok: false, text: '审批拒绝' }],
  }, { openTasks: [{ title: 'x' }] }), null)
  assert.match(zcodeContinuation({
    ...base,
    toolResults: [{ name: 'run_command', ok: false, text: 'exit 1' }],
  }, { openTasks: [] }), /失败的工具回执/)
  assert.match(zcodeContinuation({ ...base, text: '' }, {
    openTasks: [{ title: '空回答但还有任务', status: 'doing' }],
  }), /没有给出可验收的回答/)
})

test('ZCode 循环：任务没清空时自动续跑，第二轮完成就停', async () => {
  let calls = 0
  const seen = []
  const runner = {
    async run(args) {
      calls += 1
      seen.push(args.messages.map((m) => String(m.content || '')))
      if (calls === 2) open = false
      const history = [...args.messages, { role: 'assistant', content: calls === 1 ? '第一步完成。' : '全部完成。' }]
      return {
        text: calls === 1 ? '第一步完成。' : '全部完成。',
        stopReason: 'end',
        history,
        usage: { prompt_tokens: 10, completion_tokens: 2 },
        toolCalls: 1,
        toolNames: ['read_file'],
        toolResults: [{ name: 'read_file', ok: true, text: 'ok' }],
      }
    },
  }
  let open = true
  const r = await runZWorkLoop({
    runner,
    runArgs: { messages: [{ role: 'user', content: '做' }] },
    getOpenTasks: () => (open ? [{ title: '第二个任务', status: 'todo' }] : []),
    maxContinuations: 3,
  })
  assert.equal(calls, 2)
  assert.equal(r.continuations, 1)
  assert.equal(r.acceptanceFailed, false)
  assert.match(seen[1].at(-1), /ZCode 继续/)
  assert.equal(r.usage.prompt_tokens, 20)
})

test('ZCode 循环：任务永远不清空时达到上限，结果明确标未完成', async () => {
  let calls = 0
  const runner = {
    async run(args) {
      calls += 1
      return {
        text: '做了一点。',
        stopReason: 'end',
        history: [...args.messages, { role: 'assistant', content: '做了一点。' }],
        toolCalls: 1,
        toolNames: ['read_file'],
        toolResults: [{ name: 'read_file', ok: true, text: 'ok' }],
      }
    },
  }
  const r = await runZWorkLoop({
    runner,
    runArgs: { messages: [{ role: 'user', content: '做' }] },
    getOpenTasks: () => [{ title: '一直没做完', status: 'todo' }],
    maxContinuations: 1,
  })
  assert.equal(calls, 2)
  assert.equal(r.acceptanceFailed, true)
  assert.match(r.text, /未完成：任务队列还有 1 个/)
  assert.match(r.text, /下一步：先更新任务状态/)
})

test('ZCode 循环：达到最大工具步数时，未完成任务也标未完成', async () => {
  const runner = {
    async run(args) {
      return {
        text: '工具步骤已达上限。',
        stopReason: 'max-steps',
        history: [...args.messages, { role: 'assistant', content: '工具步骤已达上限。' }],
        toolCalls: 1,
        toolNames: ['run_command'],
        toolResults: [{ name: 'run_command', ok: true, text: 'exit 0' }],
      }
    },
  }
  const r = await runZWorkLoop({
    runner,
    runArgs: { messages: [{ role: 'user', content: '做' }] },
    getOpenTasks: () => [{ title: '还没做完', status: 'todo' }],
  })
  assert.equal(r.acceptanceFailed, true)
  assert.match(r.text, /未完成：任务队列还有 1 个/)
})

test('ZCode 计划门：动了写/执行工具但没有任务时，先逼拆任务', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xing-zcode-plan-'))
  try {
    const svc = new ZWorkService({ root })
    const dir = path.join(root, 'PlanGate')
    svc.create(dir, { id: 'ZG-1', title: '计划门' })
    svc.goal('start', { title: '做一个功能' })

    assert.equal(svc._openTasks({ toolNames: ['read_file'] }).length, 0, '只读回答不强制拆任务')
    const planned = svc._openTasks({ toolNames: ['write_file'] })
    assert.equal(planned.length, 1)
    assert.match(planned[0].title, /做一个功能/)

    svc.task('add', { title: '真实任务' })
    assert.equal(svc._openTasks({ toolNames: ['write_file'] })[0].title, '真实任务')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ZCode 服务：固定头追加协议，继承旧服务的压缩/归档能力', () => {
  const svc = new ZWorkService({ root: process.cwd() })
  assert.match(svc._systemAppend(), /ZCode 执行协议/)
  assert.equal(svc.state().flow, 'zcode')
  assert.equal(typeof svc.compressSegment, 'function')
  assert.equal(typeof svc.settleRun, 'function')
  assert.match(ZCODE_PROTOCOL, /结束前自检/)
})