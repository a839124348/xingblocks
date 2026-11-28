// work/archive-tool.js — 项目档案的受控写入
//
// project.md 仍是平台保护文件：模型不能 write_file/edit_file 整篇覆盖。
// 但模型需要维护档案，所以给一个只改“某一节”或“追加日志”的工具。
// 真正的落盘统一由 alignment.js 完成（保留保护头、写前备份、原子替换）。
import {
  appendArchiveLog,
  readArchive,
  updateArchiveSection,
  writeArchiveText,
} from './alignment.js'

export { appendArchiveLog, updateArchiveSection }

export const PROJECT_ARCHIVE_TOOL = {
  type: 'function',
  function: {
    name: 'project_archive',
    description: '更新项目档案 project.md。不要用 write_file/edit_file 直接改档案；用这个工具按节更新或追加日志。action=update_section 时给 section 和 content；action=append_log 时给 text。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['update_section', 'append_log'] },
        section: { type: 'string', description: 'update_section 时的节标题，例如 九、当前状态' },
        content: { type: 'string', description: 'update_section 时的整节 Markdown 内容' },
        text: { type: 'string', description: 'append_log 时要追加的日志' },
      },
      required: ['action'],
    },
  },
}

export function runProjectArchiveTool(args = {}, { service, runId = '' } = {}) {
  const a = service?.active
  if (!a) throw new Error('还没有打开工作会话')
  const action = String(args.action || '')
  const old = readArchive(a.dir)
  if (!old) throw new Error('项目档案不存在：' + a.paths.archive)
  let next = old
  let label = ''
  if (action === 'update_section') {
    label = String(args.section || '').replace(/^#+\s*/, '').trim()
    if (!label) throw new Error('update_section 需要 section')
    next = updateArchiveSection(old, label, args.content)
  } else if (action === 'append_log') {
    label = '追加日志'
    next = appendArchiveLog(old, args.text)
  } else {
    throw new Error('project_archive action 只能是 update_section / append_log')
  }
  if (next === old) return { text: '项目档案没有变化。', data: { changed: false, section: label } }
  const r = writeArchiveText(a.dir, next, { runId: runId || ('archive-' + Date.now().toString(36)), op: 'edit' })
  if (!r.changed) return { text: '项目档案没有变化。', data: { changed: false, section: label } }
  return {
    text: '已更新项目档案：' + label + '（写前已备份）',
    data: { ok: true, section: label, file: 'project.md', backup: r.backup, bytes: r.bytes },
  }
}