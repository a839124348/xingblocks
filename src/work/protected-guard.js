// protected-guard.js — 执行类工具的项目保护
//
// 预检能拦住直接的 write_file(project.md)，但 run_command/run_node 可以
// 用 shell、node -e、脚本间接改 project.md / .session。这里在命令前后做
// 内容快照：发现受保护文件被改动就恢复，并让本次工具失败。
import fs from 'node:fs'
import path from 'node:path'

const PROTECTED_FILES = ['project.md', 'project.rules.json']
const PROTECTED_DIRS = ['.session']
// 这些是运行时自己会写的流水/日志，不是业务事实；命令执行期间被平台追加是正常现象。
// 业务状态（current/tasks/permissions/pending/checkpoints/transcript）仍然受保护。
const SKIP_FILES = new Set([
  '.session/write-journal.jsonl',
  '.session/agent-events.jsonl',
  '.session/agent-state.json',
])
const SKIP_DIRS = new Set(['tree-snapshots', 'backups', 'background'])

function walkFiles(root, rel, out) {
  const abs = path.join(root, rel)
  let entries = []
  try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const r = rel ? rel + '/' + e.name : e.name
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      walkFiles(root, r, out)
    } else if (e.isFile()) {
      if (SKIP_FILES.has(r)) continue
      out.push(r)
    }
  }
}

function readIfFile(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return null
    return fs.readFileSync(file)
  } catch {
    return null
  }
}

/**
 * 抓取受保护文件的内容。只放内存，不写磁盘，避免命令把备份也改掉。
 * 返回 { root, files: Map<相对路径, Buffer> }
 */
export function captureProtected(projectDir) {
  const root = path.resolve(projectDir)
  const files = new Map()
  for (const rel of PROTECTED_FILES) {
    const buf = readIfFile(path.join(root, rel))
    if (buf) files.set(rel, buf)
  }
  for (const dir of PROTECTED_DIRS) {
    const rels = []
    walkFiles(root, dir, rels)
    for (const rel of rels) {
      const buf = readIfFile(path.join(root, rel))
      if (buf) files.set(rel, buf)
    }
  }
  return { root, files }
}

function atomicWrite(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.protected.tmp'
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, file)
}

/**
 * 对比并恢复受保护文件；返回被改动的相对路径。
 * 新增的文件会被删掉，缺失/改动的文件会写回捕获内容。
 */
export function restoreProtected(projectDir, snap) {
  const root = path.resolve(projectDir)
  if (!snap?.files || !(snap.files instanceof Map)) return []
  const before = snap.files
  const now = new Map()
  for (const rel of PROTECTED_FILES) {
    const buf = readIfFile(path.join(root, rel))
    if (buf) now.set(rel, buf)
  }
  for (const dir of PROTECTED_DIRS) {
    const rels = []
    walkFiles(root, dir, rels)
    for (const rel of rels) {
      const buf = readIfFile(path.join(root, rel))
      if (buf) now.set(rel, buf)
    }
  }

  const changed = []
  for (const [rel, buf] of before) {
    const cur = now.get(rel)
    if (cur && cur.equals(buf)) continue
    changed.push(rel)
    atomicWrite(path.join(root, rel), buf)
  }
  for (const rel of now.keys()) {
    if (before.has(rel)) continue
    changed.push(rel)
    try { fs.rmSync(path.join(root, rel), { force: true }) } catch { /* ignore */ }
  }
  return changed.sort()
}