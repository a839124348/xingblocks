// main/runtime.js — 轴程框架 · 核心模块（运行时工厂）
//
// 只负责按当前画布造一个独立 Runtime；历史回灌由 MainService 做。
// 跳过 trigger.*：它们的自带源会去抢 stdin。
import { Runtime } from '../runtime.js'

export async function createMainRuntime({ blocksDir, doc, log = () => {} } = {}) {
  if (!blocksDir) throw new Error('createMainRuntime 需要 blocksDir')
  if (!doc) throw new Error('createMainRuntime 需要装配文档')
  const r = new Runtime({
    blocksDir,
    config: {},
    startBuiltins: true,
    builtinFilter: (id) => !id.startsWith('trigger.'),
    log,
  })
  await r.start(doc)
  return r
}