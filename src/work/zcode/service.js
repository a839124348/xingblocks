// service.js — ZCode 标准工作会话
//
// 继承旧 WorkService 的宿主/状态/归档/压缩能力，但运行协议换成：
// 计划/任务 → 工具循环 → 回执验证 → 未过验收继续。
import { WorkService } from '../service.js'
import { listTasks } from '../tasks.js'
import { runZWorkLoop } from './loop.js'
import { ZCODE_PROTOCOL } from './prompt.js'

export class ZWorkService extends WorkService {
  state() {
    return { ...super.state(), flow: 'zcode' }
  }

  _systemAppend() {
    return ZCODE_PROTOCOL
  }

  _autoCompressAfterRun() {
    // ZCode 流不在一轮刚结束时立刻把最终回答埋进段摘要；
    // 下一次用户输入前仍会走正常的预压缩。
  }

  _openTasks(result = null) {
    const a = this.active
    if (!a) return []
    const goal = a.current?.current
    if (!goal) return []
    let tasks = []
    try {
      tasks = listTasks(a.dir, { goalId: goal.id })
        .filter((t) => ['todo', 'doing'].includes(String(t.status)))
    } catch {
      return []
    }
    if (tasks.length) return tasks
    // 已经动了写入/执行工具，却一条任务都没有：先逼它把目标拆成任务。
    const workTools = new Set([
      'write_file', 'edit_file', 'move_file', 'delete_file',
      'run_command', 'run_node', 'project_archive',
    ])
    const didWork = (result?.toolNames || []).some((n) => workTools.has(String(n)))
    if (!didWork) return []
    return [{
      id: '__goal_plan__',
      title: '推进目标：' + goal.title,
      status: 'todo',
      nextAction: '先拆任务并执行',
    }]
  }

  async _runAgentLoop(args) {
    const { a, goalId, runner, runArgs, onStep } = args
    return runZWorkLoop({
      runner,
      runArgs,
      onStep,
      maxContinuations: 3,
      getOpenTasks: (result) => this._openTasks(result),
      onRound: ({ round, openTasks }) => {
        this._logWorkEvent(a, {
          type: 'zcode.continue',
          round,
          openTasks,
        }, runArgs?.runId || '')
      },
    })
  }
}