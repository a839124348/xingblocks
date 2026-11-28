// agent/preflight.js — 执行前安全检查
//
// 这里只做确定性的硬拦截，不做“像不像危险”的模型判断：
//   - 写项目档案/规则卡/.session/.git
//   - 路径越界、软链接逃逸、系统目录
//   - 脚本里明确调用系统级危险命令
//
// 其余“需要人看一眼”的动作返回 review，交给权限模式去问。
// 硬拦截和审批是两件事：被这里拦下的工具不会进入审批。
import fs from 'node:fs'
import path from 'node:path'

const PROTECTED_FILES = new Set(['project.md', 'project.rules.json', '.session'])
const CORE_PATH = /^(?:[A-Za-z]:\\(?:Windows|Program Files|Program Files \(x86\)|ProgramData|System Volume Information)|\\\\)/i

export class PreflightBlockedError extends Error {
  constructor(reasons) {
    const list = Array.isArray(reasons) ? reasons.filter(Boolean) : [String(reasons || '')]
    super('安全预检拦截：' + list.join('；'))
    this.name = 'PreflightBlockedError'
    this.code = 'PREFLIGHT_BLOCKED'
    this.reasons = list
  }
}

function relInside(root, rel) {
  const abs = path.resolve(root, String(rel ?? ''))
  const r = path.relative(root, abs)
  return { abs, rel: r.split(path.sep).join('/') }
}

function isInside(root, abs) {
  const r = path.relative(root, path.resolve(String(abs || '')))
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
}

function symlinkEscape(root, rel) {
  const { abs } = relInside(root, rel)
  try {
    const st = fs.lstatSync(abs)
    if (st.isSymbolicLink()) {
      const real = fs.realpathSync(abs)
      if (!isInside(root, real)) return true
    }
  } catch { /* 文件还不存在，查父目录 */ }
  let dir = path.dirname(abs)
  while (dir && dir !== path.dirname(dir)) {
    try {
      const real = fs.realpathSync(dir)
      if (!isInside(root, real)) return true
      return false
    } catch {
      dir = path.dirname(dir)
    }
  }
  return false
}

function checkPath(root, rel) {
  if (!rel) return '路径为空'
  if (path.isAbsolute(String(rel))) return '绝对路径不允许：' + rel
  const r = relInside(root, rel).rel
  if (r.startsWith('..') || r === '..') return '路径越界：' + rel
  if (r === '.session' || r.startsWith('.session/')) return '.session 不允许由 agent 操作'
  if (r === '.git' || r.startsWith('.git/')) return '.git 不允许由 agent 操作'
  if (PROTECTED_FILES.has(r) || PROTECTED_FILES.has(r.split('/')[0])) {
    if (r === 'project.md') return '项目档案由平台维护：project.md；请用 project_archive 工具按节更新'
    return '项目档案/规则卡由平台维护：' + r + '；规则请用 work_rule'
  }
  if (CORE_PATH.test(path.resolve(root, rel))) return '系统目录不允许写入'
  if (symlinkEscape(root, rel)) return '软链接指向项目外：' + rel
  return ''
}

function looksAbsolute(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p)
}

function hasTraversal(s) {
  return /(?:^|[\\/\s"'`=<>|&;])\.\.(?:[\\/]|$)/.test(String(s || ''))
}

/**
 * 静态扫脚本：找删除、外部进程、系统级危险命令、项目外绝对路径。
 * 项目内的绝对路径不是问题，只有指到项目外的才拦。
 */
export function scanScript(text, { root = '' } = {}) {
  const s = String(text || '')
  const findings = []
  const add = (code, reason, verdict = 'review') => findings.push({ code, reason, verdict })
  if (/rmSync|rmdirSync|unlinkSync|fs\.rm\b|fs\.rmdir|removeSync/i.test(s)) add('delete', '脚本会删除文件/目录')
  if (/child_process|execSync|execFileSync|spawnSync|spawn\(/i.test(s)) add('process', '脚本会启动外部进程')
  if (/powershell|cmd\.exe|taskkill|shutdown|reg\s+add|format\s+/i.test(s)) add('system', '脚本调用系统级危险命令', 'block')
  if (/(?:^|[('"`\s])\.\.[/\\]/.test(s)) add('traversal', '脚本里出现 .. 路径，可能写出项目', 'block')
  if (/\/etc\/|\/usr\/|\/bin\//i.test(s)) add('absolute', '脚本里出现系统路径', 'block')

  // 绝对路径要看它指向哪里：项目根内的绝对路径放行，项目外的才拦。
  if (root) {
    const matches = s.match(/(?:[A-Za-z]:[\\/]|\\\\)[^'"`\s);,]+/g) || []
    for (const raw of matches) {
      const p = raw.replace(/\\\\/g, '\\')
      if (!looksAbsolute(p)) continue
      if (isInside(root, p)) continue
      add('absolute', '脚本访问项目外绝对路径：' + p, 'block')
    }
  }
  return findings
}

function dangerousCommand(command, args = []) {
  const base = path.basename(String(command || '')).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase()
  const argv = (Array.isArray(args) ? args : []).map(String)
  const line = [base, ...argv].join(' ').toLowerCase()
  if (['format', 'shutdown', 'reboot', 'diskpart'].includes(base)) return '系统级命令不允许执行：' + base
  if (base === 'reg' && argv[0]?.toLowerCase() === 'add') return '不允许执行 reg add'
  if (base === 'taskkill' && argv.some((x) => /^\/f$/i.test(x))) return '不允许强制结束进程'
  if (['rm', 'rmdir', 'del', 'erase'].includes(base)) {
    const target = argv.find((x) => !x.startsWith('-') && !x.startsWith('/'))
    if (!target || ['.', './', '.\\', '*', '..', '../', '..\\', '/', '\\'].includes(target)) {
      return '不允许递归删除项目根/通配路径：' + line
    }
  }
  return ''
}

/**
 * 评估一个本地工具动作。
 * 返回 { verdict: 'allow' | 'review' | 'block', reasons: [], summary }
 * review 的含义是“需要用户按当前权限模式确认”，不是模型复核。
 */
export function assessTool(name, args = {}, { root = '' } = {}) {
  const reasons = []
  if (name.startsWith('mcp_')) {
    const summary = name === 'mcp_list' ? '启动/读取 MCP 服务器' : '调用 MCP：' + (args.server || '') + '/' + (args.tool || '')
    return { verdict: 'review', reasons: [summary], summary, code: JSON.stringify(args).slice(0, 4000) }
  }
  if (name === 'stop_background') {
    return { verdict: 'allow', reasons: [], summary: '停止本次工作会话启动的后台进程' }
  }
  if (name === 'edit_file') {
    const err = checkPath(root, args.path)
    if (err) return { verdict: 'block', reasons: [err], summary: err }
    return { verdict: 'allow', reasons: [], summary: '精确替换项目内文件，已有备份' }
  }
  if (name === 'move_file') {
    const a = checkPath(root, args.from)
    const b = checkPath(root, args.to)
    if (a || b) return { verdict: 'block', reasons: [a || b], summary: a || b }
    return { verdict: 'allow', reasons: [], summary: '移动项目内文件，已有备份' }
  }
  if (name === 'delete_file') {
    const err = checkPath(root, args.path)
    if (err) return { verdict: 'block', reasons: [err], summary: err }
    return { verdict: 'review', reasons: ['删除文件：' + args.path], summary: '删除项目内文件，已有备份可撤销' }
  }
  if (name === 'run_command') {
    const command = String(args.command || '').trim()
    if (!command) return { verdict: 'block', reasons: ['命令为空'], summary: '命令为空' }
    if (hasTraversal(command)) {
      const msg = '命令里出现 .. 路径：' + command
      return { verdict: 'block', reasons: [msg], summary: msg }
    }
    if (looksAbsolute(command) && !isInside(root, command)) {
      const msg = '命令路径在项目外：' + command
      return { verdict: 'block', reasons: [msg], summary: msg }
    }
    const argv = Array.isArray(args.args) ? args.args.map(String) : []
    for (const a of [args.cwd || '.', ...argv]) {
      if (looksAbsolute(a) && !isInside(root, a)) {
        const msg = '命令参数里出现项目外绝对路径：' + a
        return { verdict: 'block', reasons: [msg], summary: msg }
      }
      if (hasTraversal(String(a))) {
        const msg = '命令参数里出现 .. 路径：' + a
        return { verdict: 'block', reasons: [msg], summary: msg }
      }
    }
    // 命令字符串里直接拼了项目外绝对路径（例如 echo x > C:\secret）也要拦。
    const absInCommand = command.match(/(?:[A-Za-z]:[\\/]|\\\\)[^'"`\s);,|&<>]+/g) || []
    for (const raw of absInCommand) {
      const p = raw.replace(/\\\\/g, '\\')
      if (looksAbsolute(p) && !isInside(root, p)) {
        const msg = '命令里出现项目外绝对路径：' + p
        return { verdict: 'block', reasons: [msg], summary: msg }
      }
    }
    const danger = dangerousCommand(command, argv)
    if (danger) return { verdict: 'block', reasons: [danger], summary: danger }
    const line = [command, ...argv].join(' ')
    return {
      verdict: 'review',
      reasons: ['执行命令：' + line],
      summary: '执行命令：' + line,
      code: line,
    }
  }
  if (name === 'write_file') {
    const err = checkPath(root, args.path)
    if (err) return { verdict: 'block', reasons: [err], summary: err }
    return { verdict: 'allow', reasons: [], summary: '写入项目内普通文件，已有备份' }
  }
  if (name === 'run_node') {
    const script = String(args.script || '')
    // script 正常是项目内路径；模型有时会塞内联代码，也要按代码扫，不能当路径放过。
    const abs = path.resolve(root, script)
    let text = ''
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) text = fs.readFileSync(abs, 'utf8')
      else text = script
    } catch {
      text = script
    }
    const findings = scanScript(text, { root })
    for (const f of findings) reasons.push(f.reason)
    const block = findings.some((f) => f.verdict === 'block')
    const code = text.slice(0, 4000)
    if (block) return { verdict: 'block', reasons, summary: '脚本包含高危操作：' + reasons.join('；'), code }
    const review = findings.length > 0
    return {
      verdict: review ? 'review' : 'allow',
      reasons,
      summary: review ? '脚本包含需要确认的操作：' + reasons.join('；') : '脚本未发现删除/外部进程/系统路径',
      code,
    }
  }
  return { verdict: 'allow', reasons: [], summary: '只读工具' }
}