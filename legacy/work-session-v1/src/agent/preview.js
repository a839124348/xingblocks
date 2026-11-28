// agent/preview.js — 审批前给用户看的改动预览
//
// 只读、只做展示；不参与安全判断，也不改文件。
// 大文件、二进制、项目外路径都不读，避免审批卡变成信息泄露或卡死页面。
import fs from 'node:fs'
import path from 'node:path'

const MAX_READ = 512 * 1024
const MAX_LINES = 80
const MAX_CHARS = 6000

function inside(root, rel) {
  const base = path.resolve(String(root || '.'))
  const abs = path.resolve(base, String(rel || ''))
  if (abs !== base && !abs.startsWith(base + path.sep)) return null
  return abs
}

function readText(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > MAX_READ) return null
    const text = fs.readFileSync(file, 'utf8')
    if (text.includes('\0')) return null
    return text
  } catch {
    return null
  }
}

function toLines(text) {
  return text ? String(text).replace(/\r\n/g, '\n').split('\n') : []
}

function clip(text) {
  let lines = String(text || '').split('\n')
  if (lines.length > MAX_LINES) {
    const rest = lines.length - MAX_LINES
    lines = lines.slice(0, MAX_LINES).concat('…（省略 ' + rest + ' 行）')
  }
  let s = lines.join('\n')
  if (s.length > MAX_CHARS) s = s.slice(0, MAX_CHARS) + '\n…（预览已截断）'
  return s
}

/** 用公共前缀/后缀做一个单块 diff；足够审批时看清改了什么。 */
function diffText(oldText, newText, label) {
  const a = toLines(oldText)
  const b = toLines(newText)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++

  const removed = a.slice(pre, a.length - suf)
  const added = b.slice(pre, b.length - suf)
  if (!removed.length && !added.length) return '（没有文本变化）'

  const out = ['--- a/' + label, '+++ b/' + label]
  const ctx = 3
  for (let i = Math.max(0, pre - ctx); i < pre; i++) out.push('  ' + a[i])
  for (const line of removed) out.push('- ' + line)
  for (const line of added) out.push('+ ' + line)
  for (let i = a.length - suf; i < Math.min(a.length, a.length - suf + ctx); i++) out.push('  ' + a[i])
  return out.join('\n')
}

/**
 * 给审批卡生成预览。返回空串表示这个工具没有可预览内容。
 * @param {string} name 工具名
 * @param {object} args 工具参数
 * @param {{root:string}} opts 项目根
 */
export function buildApprovalPreview(name, args = {}, { root = '' } = {}) {
  const a = args || {}
  if (name === 'edit_file') {
    const rel = String(a.path || '')
    if (!rel) return ''
    return clip('修改 ' + rel + '\n' + diffText(String(a.oldText || ''), String(a.newText || ''), rel))
  }
  if (name === 'write_file') {
    const rel = String(a.path || '')
    if (!rel) return ''
    const abs = inside(root, rel)
    const existed = !!abs && fs.existsSync(abs)
    const oldText = existed ? (readText(abs) || '') : ''
    const head = existed ? '覆盖 ' + rel : '新建 ' + rel
    return clip(head + '\n' + diffText(oldText, String(a.content || ''), rel))
  }
  if (name === 'delete_file') {
    const rel = String(a.path || '')
    if (!rel) return ''
    let size = ''
    const abs = inside(root, rel)
    try {
      if (abs) {
        const st = fs.statSync(abs)
        if (st.isFile()) size = '（' + st.size + ' 字节）'
      }
    } catch { /* 文件不存在就不显示大小 */ }
    return '删除文件 ' + rel + size + '\n执行前会备份，回滚时可恢复。'
  }
  if (name === 'move_file') {
    return '移动 ' + String(a.from || '') + ' → ' + String(a.to || '')
  }
  if (name === 'run_command') {
    const line = [a.command, ...(Array.isArray(a.args) ? a.args : [])].map(String).join(' ')
    return line.trim() ? '执行命令：' + line : ''
  }
  if (name === 'run_node') {
    const script = String(a.script || '').trim()
    return script ? '执行脚本：' + script.slice(0, 300) : ''
  }
  if (name === 'mcp_call') {
    return 'MCP 调用：' + String(a.server || '') + ' / ' + String(a.tool || '')
  }
  return ''
}