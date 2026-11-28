// work/archive-tool.js — 项目档案的受控写入
//
// project.md 仍是平台保护文件：模型不能 write_file/edit_file 整篇覆盖。
// 但模型需要维护档案，所以给一个只改“某一节”或“追加日志”的工具。
// 真正的落盘统一由 alignment.js 完成（保留保护头、写前备份、原子替换）。
import {
  addArchiveSection,
  appendArchiveLog,
  dedupeArchiveSections,
  deleteArchiveSection,
  listArchiveSections,
  readArchive,
  updateArchiveSection,
  writeArchiveText,
} from './alignment.js'

export {
  addArchiveSection,
  appendArchiveLog,
  dedupeArchiveSections,
  deleteArchiveSection,
  listArchiveSections,
  updateArchiveSection,
}

export const PROJECT_ARCHIVE_TOOL = {
  type: 'function',
  function: {
    name: 'project_archive',
    description: '更新项目档案 project.md。不要用 write_file/edit_file 直接改档案；用这个工具按节更新、追加日志、新增/删除整节或合并重复标题。先 list_sections 看标题和重复次数：update_section 只替换已有节（不存在会报错）；add_section 才新增；append_log 追加；delete_section 要 confirm=true；dedupe_sections 把同名节合并到 1 条（不同编号但标题主体相同也算同名，keep=first/last，要 confirm=true）；重复标题用 occurrence。项目概况/当前状态至少保留一份：多余副本可以 delete_section 或 dedupe_sections；dedupe 会自动保留正文最多的那一份。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list_sections', 'update_section', 'add_section', 'append_log', 'delete_section', 'dedupe_sections'] },
        section: { type: 'string', description: 'update/add/delete/dedupe 时的节标题，例如 九、当前状态 或 11.4 还欠什么（update_section 支持 ## / ###）' },
        occurrence: { type: 'integer', description: '重复标题时指定第几个，默认 1' },
        keep: { type: 'string', enum: ['first', 'last'], description: 'dedupe_sections 保留第一条还是最后一条，默认 last' },
        content: { type: 'string', description: 'update_section / add_section 时的整节 Markdown 内容（不要再带 ## 标题）' },
        text: { type: 'string', description: 'append_log 时要追加的日志' },
        confirm: { type: 'boolean', description: 'delete_section / dedupe_sections 必须显式传 true' },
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
  if (action === 'list_sections') {
    const sections = listArchiveSections(old)
    const lines = sections.map((s) => {
      const dup = s.total > 1 ? ` · 重复 ${s.total} 次，当前第 ${s.occurrence} 个` : ''
      const same = s.sameNameTotal > 1 && s.total <= 1
        ? ` · 同名（去编号）共 ${s.sameNameTotal} 份，当前第 ${s.sameNameOccurrence} 个`
        : ''
      const prot = s.protected ? ' · 受保护' : ''
      return `- ${s.title}（第 ${s.line} 行${dup}${same}${prot}）`
    })
    return {
      text: lines.length ? lines.join('\n') : '项目档案没有二级节。',
      data: { ok: true, sections },
    }
  }
  let next = old
  let label = ''
  const occurrence = Math.max(1, Number(args.occurrence) || 1)
  if (action === 'update_section') {
    label = String(args.section || '').replace(/^#+\s*/, '').trim()
    if (!label) throw new Error('update_section 需要 section')
    next = updateArchiveSection(old, label, args.content, { occurrence })
  } else if (action === 'add_section') {
    label = String(args.section || '').replace(/^#+\s*/, '').trim()
    if (!label) throw new Error('add_section 需要 section')
    next = addArchiveSection(old, label, args.content)
  } else if (action === 'append_log') {
    label = '追加日志'
    next = appendArchiveLog(old, args.text)
  } else if (action === 'delete_section') {
    label = String(args.section || '').replace(/^#+\s*/, '').trim()
    if (!label) throw new Error('delete_section 需要 section')
    if (args.confirm !== true) throw new Error('delete_section 需要 confirm:true；先确认这一节确实要删')
    next = deleteArchiveSection(old, label, { occurrence })
  } else if (action === 'dedupe_sections') {
    label = String(args.section || '').replace(/^#+\s*/, '').trim()
    if (!label) throw new Error('dedupe_sections 需要 section')
    if (args.confirm !== true) throw new Error('dedupe_sections 需要 confirm:true；先确认重复节要合并')
    next = dedupeArchiveSections(old, label, { keep: args.keep === 'first' ? 'first' : 'last' })
  } else {
    throw new Error('project_archive action 只能是 list_sections / update_section / add_section / append_log / delete_section / dedupe_sections')
  }
  if (next === old) return { text: '项目档案没有变化。', data: { changed: false, section: label } }
  const r = writeArchiveText(a.dir, next, { runId: runId || ('archive-' + Date.now().toString(36)), op: 'edit' })
  if (!r.changed) return { text: '项目档案没有变化。', data: { changed: false, section: label } }
  const verb = action === 'delete_section' ? '已删除项目档案节：'
    : action === 'add_section' ? '已新增项目档案节：'
      : action === 'dedupe_sections' ? '已合并重复项目档案节：'
        : '已更新项目档案：'
  return {
    text: verb + label + '（写前已备份）',
    data: { ok: true, section: label, file: 'project.md', backup: r.backup, bytes: r.bytes },
  }
}