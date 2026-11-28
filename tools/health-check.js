/**
 * health-check.js — 开源星枢本地自检 v0.1
 *
 * 只读：默认不写任何文件，只打印 JSON。
 * 加 --write 才写 data/health.json + data/health-log.jsonl。
 *
 * 用法：
 *   node tools/health-check.js
 *   node tools/health-check.js --write
 *   node tools/health-check.js --root "D:/path/to/xingshu" --json
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listArchiveSections } from '../src/work/alignment.js'

const SELF_VERSION = '0.1.0'
const HERE = path.dirname(fileURLToPath(import.meta.url))

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : ''
}

const ROOT = path.resolve(argValue('--root') || path.join(HERE, '..'))
const DATA = path.join(ROOT, 'data')
const WRITE = process.argv.includes('--write')

const issues = []
function add(code, severity, area, message, extra = {}) {
  issues.push({ code, severity, area, message, ...extra })
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function readLines(file) {
  if (!fs.existsSync(file)) return { lines: 0, invalid: 0 }
  const raw = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim())
  let invalid = 0
  for (const line of raw) { try { JSON.parse(line) } catch { invalid += 1 } }
  return { lines: raw.length, invalid }
}

function checkSelf() {
  const checks = {
    alignment: typeof listArchiveSections === 'function',
    fs: typeof fs.readFileSync === 'function',
    reportSchema: true,
    manual: fs.existsSync(path.join(ROOT, 'docs', '维护手册.md')),
    packageJson: fs.existsSync(path.join(ROOT, 'package.json')),
  }
  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
  if (failed.length) add('self_check_failed', 'error', 'self', '检查器自检失败：' + failed.join('、'), { failed })
  return { version: SELF_VERSION, mode: WRITE ? 'write' : 'read-only', ok: failed.length === 0, checks }
}

function checkDataRoot() {
  if (!fs.existsSync(DATA)) {
    add('data_root_missing', 'error', 'storage', '缺少 data/ 目录')
    return false
  }
  try { fs.accessSync(DATA, fs.constants.W_OK) } catch {
    add('data_not_writable', 'error', 'storage', 'data/ 不可写')
  }
  return true
}

function checkSettings() {
  const file = path.join(DATA, 'settings.json')
  if (!fs.existsSync(file)) {
    add('settings_missing', 'warn', 'settings', '没有 data/settings.json，模型未配置')
    return null
  }
  const s = readJson(file, null)
  if (!s) { add('settings_invalid', 'error', 'settings', 'settings.json 无法解析'); return null }
  const models = Array.isArray(s.models) ? s.models : []
  const enabled = models.filter((m) => m?.enabled)
  if (!models.length) add('model_not_configured', 'warn', 'settings', '没有保存模型配置')
  else if (!enabled.length) add('model_disabled', 'info', 'settings', '所有模型配置都处于关闭状态')
  const profile = enabled[0] || models[0] || {}
  if (profile && !String(profile.baseURL || '').trim()) add('model_base_missing', 'warn', 'settings', '模型接口地址为空', { model: profile.name || '' })
  if (profile && !String(profile.model || '').trim()) add('model_name_missing', 'warn', 'settings', '模型名为空', { model: profile.name || '' })
  return { models: models.length, enabled: enabled.length, web: !!s.web?.enabled }
}

function checkMain() {
  const dir = path.join(DATA, 'main')
  if (!fs.existsSync(dir)) return { history: 0, transcript: 0, events: 0 }
  const h = readJson(path.join(dir, 'history.json'), null)
  if (h && !Array.isArray(h.history)) add('main_history_invalid', 'error', 'main', 'history.json 结构不对')
  const t = readLines(path.join(dir, 'transcript.jsonl'))
  const e = readLines(path.join(dir, 'agent-events.jsonl'))
  if (t.invalid) add('main_transcript_invalid', 'warn', 'main', '主会话流水有无法解析的行', { invalid: t.invalid })
  if (e.invalid) add('main_events_invalid', 'warn', 'main', '主会话事件有无法解析的行', { invalid: e.invalid })
  return { history: Array.isArray(h?.history) ? h.history.length : 0, transcript: t.lines, events: e.lines }
}

function checkWork() {
  const activeFile = path.join(DATA, 'work-active.json')
  if (!fs.existsSync(activeFile)) return { active: false }
  const active = readJson(activeFile, null)
  const dir = String(active?.dir || '')
  if (!dir) { add('work_active_invalid', 'warn', 'work', 'work-active.json 没有 dir'); return { active: false } }
  if (!fs.existsSync(dir)) {
    add('work_dir_missing', 'error', 'work', '上次工作项目目录不存在', { project: path.basename(dir) })
    return { active: true, project: path.basename(dir), missing: true }
  }
  const session = path.join(dir, '.session')
  const archive = path.join(dir, 'project.md')
  if (!fs.existsSync(archive)) add('work_archive_missing', 'warn', 'work', '项目档案 project.md 不存在', { project: path.basename(dir) })
  if (!fs.existsSync(session)) add('work_session_missing', 'warn', 'work', '项目 .session/ 不存在', { project: path.basename(dir) })

  const cur = readJson(path.join(session, 'current.json'), null)
  const tasks = readJson(path.join(session, 'tasks.json'), null)
  const agent = readJson(path.join(session, 'agent-state.json'), null)
  const approvals = readJson(path.join(session, 'pending-approvals.json'), null)
  const perms = readJson(path.join(session, 'permissions.json'), null)
  const list = Array.isArray(tasks?.tasks) ? tasks.tasks : []
  const open = list.filter((t) => t.status === 'todo' || t.status === 'doing').length
  const blocked = list.filter((t) => t.status === 'blocked').length
  if (open) add('work_tasks_open', 'info', 'work', '工作会话还有未完成任务', { open, blocked })
  if (agent && agent.status === 'running') add('work_agent_running', 'info', 'work', '工作会话状态为 running；若服务已重启，可能已中断', { runId: agent.runId || '' })
  if (agent && agent.status === 'interrupted') add('work_agent_interrupted', 'info', 'work', '工作会话有中断现场，可续跑或放弃', { runId: agent.runId || '' })
  if (Array.isArray(approvals) && approvals.length) add('work_approvals_pending', 'warn', 'work', '有待审批项', { count: approvals.length })
  if (perms && perms.mode === 'yolo') add('work_permission_yolo', 'info', 'work', '工作会话权限模式为完全访问', { mode: perms.mode })

  let archiveSections = null
  if (fs.existsSync(archive)) {
    const text = fs.readFileSync(archive, 'utf8')
    const sections = listArchiveSections(text)
    const dup = sections.filter((s) => s.duplicate)
    if (dup.length) add('work_archive_duplicate', 'warn', 'work', '项目档案有重复标题', { sections: dup.map((s) => s.title).slice(0, 10) })
    archiveSections = sections.length
  }
  return {
    active: true,
    project: path.basename(dir),
    goal: cur?.current?.title || '',
    tasks: list.length,
    open,
    blocked,
    agent: agent?.status || '',
    archiveSections,
  }
}

function checkUpdate() {
  const file = path.join(DATA, 'updates', 'state.json')
  if (!fs.existsSync(file)) return { configured: false }
  const st = readJson(file, null)
  if (!st) { add('update_state_invalid', 'warn', 'update', '更新状态文件无法解析'); return { configured: true } }
  if (st.error) add('update_error', 'warn', 'update', '上次更新失败', { error: String(st.error).slice(0, 160) })
  if (st.available) add('update_available', 'info', 'update', '有新版本可用', { latest: st.latestVersion || '' })
  if (st.lastBackup?.dir && !fs.existsSync(st.lastBackup.dir)) add('update_backup_missing', 'warn', 'update', '更新备份目录不存在')
  return { configured: true, available: !!st.available, canRollback: !!st.lastBackup, lastError: st.error || '' }
}

function checkHexing() {
  const dir = path.join(DATA, 'hexing')
  if (!fs.existsSync(dir)) return { configured: false }
  const links = path.join(dir, 'links')
  return { configured: true, hasLinks: fs.existsSync(links), hasRaw: fs.existsSync(path.join(dir, 'raw')) }
}

function main() {
  const started = Date.now()
  const self = checkSelf()
  const hasData = checkDataRoot()
  const settings = hasData ? checkSettings() : null
  const mainInfo = hasData ? checkMain() : null
  const work = hasData ? checkWork() : null
  const update = hasData ? checkUpdate() : null
  const hexing = hasData ? checkHexing() : null

  const errors = issues.filter((x) => x.severity === 'error').length
  const warnings = issues.filter((x) => x.severity === 'warn').length
  const report = {
    schema: 1,
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    root: ROOT,
    self,
    ok: errors === 0,
    summary: { errors, warnings, issues: issues.length },
    stats: { settings, main: mainInfo, work, update, hexing },
    issues,
  }
  const out = JSON.stringify(report, null, 2)
  if (WRITE) {
    fs.mkdirSync(DATA, { recursive: true })
    fs.writeFileSync(path.join(DATA, 'health.json'), out, 'utf8')
    fs.appendFileSync(path.join(DATA, 'health-log.jsonl'), JSON.stringify({
      checkedAt: report.checkedAt,
      ok: report.ok,
      self: report.self,
      summary: report.summary,
      codes: issues.map((x) => x.code),
    }) + '\n', 'utf8')
    console.log('已写入 ' + path.join(DATA, 'health.json'))
  } else {
    console.log(out)
  }
  if (errors) process.exitCode = 2
}

main()