// agent/limits.js — 工具步数上限
//
// 这里只管“一轮模型最多跑多少步工具”。不要拿 web.maxRounds 当它：
// 那个是联网搜索子代理的轮数，默认只有 4，会把正常工作会话卡死在 4 步。
export const DEFAULT_MAX_STEPS = 100
export const MAX_MAX_STEPS = 200

/** 取第一个有效的正数；不在 1..200 的会被夹住。 */
export function resolveStepLimit(...values) {
  for (const v of values) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) {
      return Math.max(1, Math.min(MAX_MAX_STEPS, Math.floor(n)))
    }
  }
  return DEFAULT_MAX_STEPS
}