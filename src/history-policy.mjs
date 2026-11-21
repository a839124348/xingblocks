/**
 * history-policy.mjs — 会话历史的唯一策略
 *
 * 两条规则：
 *   1. 存储上限 HISTORY_LIMIT：超过才裁，一次裁到 KEEP_RATIO（低频、整段）
 *   2. 渲染不设上限：存多少就渲染多少 —— 存储 60 条、渲染只装 25 条，等于每轮还在滑
 *
 * 为什么必须整段裁：缓存按前缀字节比对。每轮滑一格 = 每轮断一次；
 * 每 30 轮裁一次 = 30 轮里只有 1 轮断。
 *
 * env 可调：
 *   XINGSHU_HISTORY_LIMIT  默认 60
 *   XINGSHU_HIST_KEEP      默认 0.5
 */

const envNum = (k, d) => {
  const v = Number(process.env[k])
  return Number.isFinite(v) && v > 0 ? v : d
}

export const HISTORY_LIMIT = Math.round(envNum('XINGSHU_HISTORY_LIMIT', 60))
export const KEEP_RATIO = Math.min(0.9, Math.max(0.2, Number(process.env.XINGSHU_HIST_KEEP) || 0.5))

export function trimForStorage(list) {
  if (!Array.isArray(list) || list.length <= HISTORY_LIMIT) return list
  const keep = Math.max(2, Math.floor(HISTORY_LIMIT * KEEP_RATIO))
  return list.slice(-keep)
}
