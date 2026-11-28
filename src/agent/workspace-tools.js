// agent/workspace-tools.js — 工作区里的搜索、精确编辑、命令与 git 工具
//
// 这些不是积木 manifest 里的工具，而是平台给编码型工作会话的内置手：
//   grep / glob       找代码
//   edit_file         只替换指定片段
//   run_command       在项目根目录执行命令（不经过 shell）
//   git_status / git_diff  看工作区状态和差异
// 写/执行仍由 WorkService 的权限模式、预检和快照兜底。
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SKIP_DIRS = new Set(['.git', 'node_modules', '.session', 'dist', 'build', 'coverage', '.next', '.cache', 'out', 'target'])
const MAX_FILE = 2 * 1024 * 1024
const MAX_OUT = 12000

export const WORKSPACE_TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'grep',
      description: '按正则搜索项目里的文本文件，返回文件、行号和匹配行。用于找函数/变量/报错出处。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则表达式' },
          path: { type: 'string', description: '相对项目根的目录，默认 .' },
          glob: { type: 'string', description: '文件名过滤，例如 *.js' },
          ignoreCase: { type: 'boolean' },
          maxResults: { type: 'integer', description: '最多返回多少条，默认 100' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: '按文件名模式找文件，支持 *、**、?，例如 src/**/*.js。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string', description: '相对项目根的目录，默认 .' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '精确替换文件里的片段，不整篇重写。oldText 必须唯一；replaceAll 可替换全部。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          oldText: { type: 'string' },
          newText: { type: 'string' },
          replaceAll: { type: 'boolean' },
        },
        required: ['path', 'oldText', 'newText'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '在项目根目录执行命令，例如 npm test、git status、node --version。必须拆成 command + args，不经过 shell；执行前会按权限模式确认。长时间运行的服务用 background=true，不要用前台等它退出。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令，例如 npm / node / git / python' },
          args: { type: 'array', items: { type: 'string' }, description: '参数数组' },
          cwd: { type: 'string', description: '相对项目根的工作目录，默认 .' },
          timeoutMs: { type: 'integer', description: '前台命令超时，默认 120000；background=true 时忽略' },
          background: { type: 'boolean', description: '后台启动，立即返回 PID 和日志路径；适合 dev server / watch' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stop_background',
      description: '停止本次工作会话通过 run_command(background=true) 启动的后台进程。只接受自己启动的 PID。',
      parameters: {
        type: 'object',
        properties: { pid: { type: 'integer', description: 'run_command 返回的 PID' } },
        required: ['pid'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_status',
      description: '看 git 工作区状态（--short）。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: '看 git 差异，默认看未暂存改动。',
      parameters: {
        type: 'object',
        properties: {
          staged: { type: 'boolean' },
          path: { type: 'string', description: '只看某个路径，可空' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_file',
      description: '移动/重命名项目里的一个文件。目标已存在时会拒绝，不覆盖。',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
        },
        required: ['from', 'to'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: '删除项目里的一个文件。删除前会备份，能撤销。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
]

export const WORKSPACE_READ_NAMES = new Set(['grep', 'glob', 'git_status', 'git_diff'])

export const WORKSPACE_TOOL_META = {
  grep: { risk: 'read', parallelSafe: true, timeoutMs: 30000, resultBudget: 12000 },
  glob: { risk: 'read', parallelSafe: true, timeoutMs: 30000, resultBudget: 12000 },
  edit_file: { risk: 'write', parallelSafe: false, timeoutMs: 30000, resultBudget: 8000 },
  move_file: { risk: 'write', parallelSafe: false, timeoutMs: 30000, resultBudget: 8000 },
  delete_file: { risk: 'destructive', parallelSafe: false, timeoutMs: 30000, resultBudget: 8000 },
  run_command: { risk: 'exec', parallelSafe: false, timeoutMs: 120000, resultBudget: 16000 },
  stop_background: { risk: 'exec', parallelSafe: false, timeoutMs: 10000, resultBudget: 2000 },
  git_status: { risk: 'read', parallelSafe: true, timeoutMs: 30000, resultBudget: 12000 },
  git_diff: { risk: 'read', parallelSafe: true, timeoutMs: 30000, resultBudget: 20000 },
}

function inside(root, p) {
  const abs = path.resolve(root, String(p || '.'))
  const rel = path.relative(root, abs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('路径越界：' + p)
  return abs
}

function rel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/') || '.'
}

function walk(root, dir = root, out = [], deny = []) {
  if (denied(root, dir, deny)) return out
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const abs = path.join(dir, name)
    if (denied(root, abs, deny)) continue
    let st
    try { st = fs.statSync(abs) } catch { continue }
    if (st.isDirectory()) walk(root, abs, out, deny)
    else if (st.isFile() && st.size <= MAX_FILE) out.push(abs)
  }
  return out
}

function denied(root, abs, deny = []) {
  const r = path.relative(root, abs).split(path.sep).join('/')
  return (deny || []).some((d) => {
    const p = String(d || '').replace(/\/+$/, '')
    return p && (r === p || r.startsWith(p + '/'))
  })
}

function globToRegex(pattern) {
  const p = String(pattern || '').split(path.sep).join('/')
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '*') {
      if (p[i + 1] === '*') {
        const slash = p[i + 2] === '/'
        re += slash ? '(?:.*/)?' : '.*'
        i += slash ? 2 : 1
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$')
}

function clip(s, n = MAX_OUT) {
  const t = String(s ?? '')
  return t.length > n ? t.slice(0, n) + '\n…（输出已截断）' : t
}

function winQuote(arg) {
  const s = String(arg)
  // 走 cmd.exe 时这些字符有特殊含义；不允许拼进包管理器命令行。
  if (/[&|<>^%!"\r\n]/.test(s)) throw new Error('命令参数包含不允许的 shell 字符：' + s)
  return /\s/.test(s) ? '"' + s + '"' : s
}

/**
 * Windows 上 npm/npx/pnpm/yarn 是 .cmd，不能直接 spawn（会 EINVAL）。
 * 交给 cmd.exe /d /s /c 执行；参数逐个校验并加引号。
 */
function spawnSpec(base, args) {
  const name = path.basename(String(base || '')).replace(/\.cmd$/i, '').toLowerCase()
  if (process.platform === 'win32' && ['npm', 'npx', 'pnpm', 'yarn'].includes(name)) {
    const line = [name + '.cmd', ...args.map(winQuote)].join(' ')
    return { bin: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', line] }
  }
  return { bin: base, args }
}

const backgroundChildren = new Map()
let backgroundExitHook = false

function trackBackground(child, meta) {
  if (!child?.pid || child.exitCode != null) return
  const pid = Number(child.pid)
  backgroundChildren.set(pid, { child, ...meta })
  child.once('exit', () => { backgroundChildren.delete(pid) })
  if (!backgroundExitHook) {
    backgroundExitHook = true
    process.once('exit', () => {
      for (const item of backgroundChildren.values()) {
        try { item.child.kill() } catch { /* 已退出 */ }
      }
    })
  }
}

async function runBackground(root, base, argv, cwd) {
  const dir = path.join(root, '.session', 'background')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logPath = path.join(dir, 'bg-' + stamp + '-' + Math.random().toString(36).slice(2, 6) + '.log')
  const spec = spawnSpec(base, argv)
  const fd = fs.openSync(logPath, 'a')
  let child
  try {
    child = spawn(spec.bin, spec.args, {
      cwd,
      detached: true,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', fd, fd],
    })
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 600)
    child.once('spawn', () => { clearTimeout(timer); resolve() })
    child.once('error', (e) => { clearTimeout(timer); reject(e) })
  })
  child.unref()
  trackBackground(child, { root, command: [base, ...argv].join(' ') })
  const pid = Number(child.pid)
  const exited = child.exitCode != null
  let log = ''
  try { log = fs.readFileSync(logPath, 'utf8').slice(-1200) } catch { /* ignore */ }
  const text = [
    '已在后台启动：' + [base, ...argv].join(' '),
    'PID：' + (pid || '?') + (exited ? '（已退出，code ' + child.exitCode + '）' : ''),
    '日志：' + path.relative(root, logPath).split(path.sep).join('/'),
    log ? '最近输出：\n' + log : '',
  ].filter(Boolean).join('\n')
  return { text: clip(text), data: { pid, logPath: path.relative(root, logPath).split(path.sep).join('/'), background: true, exitCode: child.exitCode } }
}

async function stopBackground(root, pid) {
  const id = Number(pid)
  const hit = backgroundChildren.get(id)
  if (!hit) throw new Error('没有这个后台进程；只允许停本次工作会话启动的进程')
  if (path.resolve(hit.root) !== path.resolve(root)) throw new Error('这个后台进程不属于当前项目')
  try {
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/pid', String(id), '/t', '/f'], { windowsHide: true, timeout: 10000 })
    } else {
      try { process.kill(-id, 'SIGTERM') } catch { hit.child.kill('SIGTERM') }
    }
  } finally {
    backgroundChildren.delete(id)
  }
  return { text: '已停止后台进程 PID ' + id, data: { pid: id, stopped: true } }
}

function runSpawn(bin, args, { cwd, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(bin, args, { cwd, windowsHide: true, shell: false })
    } catch (e) { return reject(e) }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      resolve({ ok: false, timedOut: true, code: null, stdout: clip(stdout), stderr: clip(stderr) })
    }, Math.max(1000, Math.min(600000, Number(timeoutMs) || 120000)))
    const onAbort = () => { try { child.kill() } catch { /* ignore */ } }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (d) => { stdout += d; if (stdout.length > MAX_OUT * 3) stdout = stdout.slice(-MAX_OUT * 3) })
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > MAX_OUT * 3) stderr = stderr.slice(-MAX_OUT * 3) })
    child.on('error', (e) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ ok: code === 0, code, stdout: clip(stdout), stderr: clip(stderr) })
    })
  })
}

async function runGrep(root, args, deny = []) {
  const re = new RegExp(String(args.pattern || ''), args.ignoreCase ? 'i' : '')
  const base = inside(root, args.path || '.')
  if (denied(root, base, deny)) throw new Error('这个路径在禁止访问范围内')
  const filter = args.glob ? globToRegex(args.glob) : null
  const max = Math.max(1, Math.min(500, Number(args.maxResults) || 100))
  const hits = []
  for (const abs of walk(root, base, [], deny)) {
    const r = rel(root, abs)
    if (filter && !filter.test(r.split('/').at(-1)) && !filter.test(r)) continue
    let text
    try { text = fs.readFileSync(abs, 'utf8') } catch { continue }
    if (text.includes('\u0000')) continue
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue
      hits.push(r + ':' + (i + 1) + ': ' + lines[i].slice(0, 300))
      if (hits.length >= max) break
    }
    if (hits.length >= max) break
  }
  return { text: hits.length ? hits.join('\n') : '没有匹配。', data: { count: hits.length } }
}

function runGlob(root, args, deny = []) {
  const re = globToRegex(args.pattern || '*')
  const base = inside(root, args.path || '.')
  if (denied(root, base, deny)) throw new Error('这个路径在禁止访问范围内')
  const out = []
  for (const abs of walk(root, base, [], deny)) {
    const r = rel(root, abs)
    if (re.test(r) || re.test(r.split('/').at(-1))) out.push(r)
    if (out.length >= 1000) break
  }
  return { text: out.length ? out.slice(0, 1000).join('\n') + (out.length > 1000 ? '\n…（还有更多）' : '') : '没有匹配。', data: { count: out.length } }
}

function runEdit(root, args) {
  const file = inside(root, args.path)
  const oldText = String(args.oldText ?? '')
  const newText = String(args.newText ?? '')
  if (!oldText) throw new Error('oldText 不能为空')
  const before = fs.readFileSync(file, 'utf8')
  const count = before.split(oldText).length - 1
  if (!count) throw new Error('文件里找不到 oldText：' + args.path)
  if (!args.replaceAll && count > 1) throw new Error('oldText 出现 ' + count + ' 次，不唯一；加 replaceAll 或写更长片段')
  const after = args.replaceAll ? before.split(oldText).join(newText) : before.replace(oldText, newText)
  fs.writeFileSync(file, after, 'utf8')
  return { text: '已替换 ' + (args.replaceAll ? count : 1) + ' 处：' + rel(root, file), data: { path: rel(root, file), replacements: args.replaceAll ? count : 1 } }
}

function runMove(root, args) {
  const from = inside(root, args.from)
  const to = inside(root, args.to)
  if (!fs.existsSync(from)) throw new Error('源路径不存在：' + args.from)
  if (fs.statSync(from).isDirectory()) throw new Error('move_file 目前只移动文件，不移动目录')
  if (fs.existsSync(to)) throw new Error('目标已存在，不覆盖：' + args.to)
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.renameSync(from, to)
  return { text: '已移动 ' + rel(root, from) + ' -> ' + rel(root, to), data: { from: rel(root, from), to: rel(root, to) } }
}

function runDelete(root, args) {
  const file = inside(root, args.path)
  const st = fs.statSync(file)
  if (st.isDirectory()) throw new Error('delete_file 只删文件，不删目录')
  fs.unlinkSync(file)
  return { text: '已删除 ' + rel(root, file), data: { path: rel(root, file) } }
}

async function runGit(root, args, name) {
  const argv = name === 'git_status' ? ['status', '--short'] : ['diff']
  if (name === 'git_diff' && args.staged) argv.push('--staged')
  if (name === 'git_diff' && args.path) argv.push('--', String(args.path))
  const { stdout } = await execFileAsync('git', argv, { cwd: root, timeout: 30000, maxBuffer: 4 * 1024 * 1024 })
  return { text: clip(stdout || '（无差异）'), data: { command: 'git ' + argv.join(' ') } }
}

export async function runWorkspaceTool(name, args = {}, { root, signal, deny = [] } = {}) {
  if (!root) throw new Error('没有工作区根目录')
  if (name === 'grep') return runGrep(root, args, deny)
  if (name === 'glob') return runGlob(root, args, deny)
  if (name === 'edit_file') return runEdit(root, args)
  if (name === 'move_file') return runMove(root, args)
  if (name === 'delete_file') return runDelete(root, args)
  if (name === 'git_status' || name === 'git_diff') return runGit(root, args, name)
  if (name === 'run_command') {
    const base = String(args.command || '').trim()
    if (!base) throw new Error('命令不能为空')
    const argv = Array.isArray(args.args) ? args.args.map(String) : []
    const cwd = inside(root, args.cwd || '.')
    if (args.background === true) return runBackground(root, base, argv, cwd)
    const spec = spawnSpec(base, argv)
    const r = await runSpawn(spec.bin, spec.args, { cwd, timeoutMs: args.timeoutMs, signal })
    const text = [
      '$ ' + [base, ...argv].join(' '),
      'exit ' + (r.code ?? 'timeout') + (r.timedOut ? '（超时）' : ''),
      r.stdout ? 'stdout:\n' + r.stdout : '',
      r.stderr ? 'stderr:\n' + r.stderr : '',
    ].filter(Boolean).join('\n')
    if (!r.ok && r.code == null && !r.timedOut) throw new Error(r.stderr || '命令失败')
    return { text: clip(text), data: { exitCode: r.code, timedOut: !!r.timedOut } }
  }
  if (name === 'stop_background') return stopBackground(root, args.pid)
  throw new Error('没有这个工作区工具：' + name)
}