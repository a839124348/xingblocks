// work/tree-snapshot.js — run_node 前后的项目树快照（增量）
//
// run_node 可能用 node 写任意文件，write_file 的逐文件备份覆盖不到。
// 每次只复制相对上次快照变化的文件；未变文件继续引用旧快照里的备份。
// 快照放在 .session/tree-snapshots/<runId>/，manifest.json 记录文件→备份路径。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { recordWrite } from './write-journal.js'

const SKIP_DIRS = new Set([
  '.session', '.git', 'node_modules',
  '.cache', 'coverage', '.next', 'dist', 'build', 'out', 'target',
])
const MAX_FILES = 100000
const MAX_BYTES = 2 * 1024 * 1024 * 1024

function walk(root, rel = '', out = []) {
  const abs = path.join(root, rel)
  for (const name of fs.readdirSync(abs)) {
    const r = rel ? rel + '/' + name : name
    const a = path.join(root, r)
    const st = fs.statSync(a)
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue
      walk(root, r, out)
    } else if (st.isFile()) {
      out.push({ rel: r, size: st.size })
    }
  }
  return out
}

function hashFile(file) {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')
}

function prevSnapshot(projectDir, exceptRunId) {
  const base = path.join(projectDir, '.session', 'tree-snapshots')
  let names = []
  try { names = fs.readdirSync(base).filter((n) => n !== exceptRunId) } catch { return null }
  const latest = names.sort().at(-1)
  return latest ? path.join(base, latest) : null
}

function previousManifest(projectDir, exceptRunId) {
  const dir = prevSnapshot(projectDir, exceptRunId)
  if (!dir) return new Map()
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    return new Map(Object.entries(j.files || {}).map(([rel, backup]) => [rel, path.join(projectDir, backup)]))
  } catch {
    const root = path.join(dir, 'files')
    return new Map(walk(root).map((f) => [f.rel, path.join(root, f.rel)]))
  }
}

/** 建增量快照；返回 { dir, files: Map<rel, 备份绝对路径> }。 */
export function snapshotTree(projectDir, runId) {
  const files = walk(projectDir)
  const bytes = files.reduce((n, f) => n + f.size, 0)
  if (files.length > MAX_FILES) throw new Error('项目文件太多，跳过快照（' + files.length + ' 个文件）')
  if (bytes > MAX_BYTES) throw new Error('项目太大，跳过快照（' + Math.round(bytes / 1024 / 1024) + 'MB）')
  const snapDir = path.join(projectDir, '.session', 'tree-snapshots', runId)
  const root = path.join(snapDir, 'files')
  fs.mkdirSync(root, { recursive: true })

  const prev = previousManifest(projectDir, runId)
  const baseline = new Map()
  for (const f of files) {
    const abs = path.join(projectDir, f.rel)
    const old = prev.get(f.rel)
    if (old && fs.existsSync(old) && hashFile(old) === hashFile(abs)) {
      baseline.set(f.rel, old)
      continue
    }
    const dst = path.join(root, f.rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(abs, dst)
    baseline.set(f.rel, dst)
  }
  const manifest = {
    version: 1,
    runId,
    files: Object.fromEntries([...baseline].map(([rel, backup]) => [rel, path.relative(projectDir, backup).split(path.sep).join('/')])),
  }
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n', 'utf8')
  return { dir: snapDir, files: baseline }
}

/** 对比快照与当前树，把差异写进 write-journal；返回变更列表。 */
export function diffSnapshot(projectDir, snap, runId) {
  const baseline = snap?.files instanceof Map ? snap.files : new Map()
  if (!(snap?.files instanceof Map)) throw new Error('快照缺少文件基线')
  const after = new Map(walk(projectDir).map((f) => [f.rel, f]))
  const changes = []
  for (const [rel, f] of after) {
    const old = baseline.get(rel)
    if (!old) {
      recordWrite(projectDir, { runId, path: rel, existed: false, op: 'created' })
      changes.push({ path: rel, type: 'added' })
      continue
    }
    if (!fs.existsSync(old) || hashFile(old) !== hashFile(path.join(projectDir, rel))) {
      recordWrite(projectDir, {
        runId,
        path: rel,
        existed: true,
        backup: path.relative(projectDir, old).split(path.sep).join('/'),
        op: 'edit',
      })
      changes.push({ path: rel, type: 'changed' })
    }
  }
  for (const [rel, old] of baseline) {
    if (after.has(rel)) continue
    recordWrite(projectDir, {
      runId,
      path: rel,
      existed: true,
      backup: path.relative(projectDir, old).split(path.sep).join('/'),
      op: 'delete',
    })
    changes.push({ path: rel, type: 'deleted' })
  }
  return changes
}