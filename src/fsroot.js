// fsroot.js — 工具积木的公共约束：所有路径都关在 root 里
//
// 不用 shell、不碰 root 外面的东西。这是平台给 AI 的"手"的边界：
// 它能读写项目里的文件，不能读你的桌面、不能删系统目录。
// only 是第二道闸：AI 代笔时只允许改目标积木目录，其余只读。
import path from 'node:path'

export function resolveRoot(ctx) {
  return path.resolve(ctx?.config?.root || process.env.XINGBLOCKS_ROOT || process.cwd())
}

/** 把相对路径解析成 root 内的绝对路径；越界直接拒绝；给了 only 就再查一遍写范围 */
export function inside(root, p, only) {
  const abs = path.resolve(root, String(p ?? ''))
  const rel = path.relative(root, abs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('路径越界：' + p + '（只允许在 ' + root + ' 内）')
  }
  if (only) {
    const relPosix = rel.split(path.sep).join('/')
    const prefix = String(only).replace(/\/+$/, '')
    if (relPosix !== prefix && !relPosix.startsWith(prefix + '/')) {
      throw new Error(`这次只能动 ${prefix}/，不允许写 ${relPosix}`)
    }
  }
  return abs
}

/** 给模型看的相对路径（日志和工具结果里用，别暴露绝对路径） */
export function rel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/') || '.'
}