// agent/work-session-tool.js — 主会话派工作会话的工具
//
// 主会话只读；要写文件/跑脚本/做长任务时，交给工作会话。
// 只有用户明确要求新建或打开工作会话时才调用。
import { listTemplates } from '../work/templates.js'

export const WORK_SESSION_TOOL = {
  type: 'function',
  function: {
    name: 'work_session',
    description: '查看、创建或打开工作会话。主会话自己只读；要改文件或跑脚本时，应该建议用户转到工作会话，用户明确同意后再用这个工具建/开项目。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'list', 'open', 'create'], description: 'status/list 只读；open/create 会切换当前工作会话' },
        dir: { type: 'string', description: 'open/create 时必填：项目文件夹绝对路径' },
        title: { type: 'string', description: 'create 时的项目标题' },
        id: { type: 'string', description: 'create 时的项目编号，可空' },
        templateId: { type: 'string', description: 'create 时可选模板：feature-dev / bug-fix / ui-iteration / research / writing / maintenance' },
      },
      required: ['action'],
    },
  },
}

function shortState(work) {
  const d = work?.digest?.()
  return d?.text || '当前没有打开工作会话。'
}

export async function runWorkSessionTool(args = {}, { work } = {}) {
  if (!work) throw new Error('平台没有注入工作会话服务')
  const action = String(args.action || 'status')
  if (action === 'status') {
    const digest = work.digest()
    return { text: digest.text, data: digest }
  }
  if (action === 'list') {
    const rows = work.scan() || []
    return {
      text: rows.length
        ? rows.slice(0, 20).map((p) => '- ' + p.title + '（' + p.id + '） ' + p.dir).join('\n')
        : '没有扫描到项目。',
      data: { count: rows.length },
    }
  }
  if (action === 'open') {
    const dir = String(args.dir || '').trim()
    if (!dir) throw new Error('open 需要 dir')
    work.open(dir)
    return { text: '已打开工作会话。\n' + shortState(work) }
  }
  if (action === 'create') {
    const dir = String(args.dir || '').trim()
    if (!dir) throw new Error('create 需要 dir')
    const templates = listTemplates().map((t) => t.id)
    const templateId = args.templateId ? String(args.templateId) : ''
    if (templateId && !templates.includes(templateId)) throw new Error('没有这个模板：' + templateId)
    work.create(dir, {
      title: String(args.title || '').trim(),
      id: String(args.id || '').trim() || undefined,
      templateId: templateId || undefined,
    })
    return { text: '已创建并打开工作会话。\n' + shortState(work) }
  }
  throw new Error('action 只能是 status / list / open / create')
}