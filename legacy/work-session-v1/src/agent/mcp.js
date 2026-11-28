// agent/mcp.js — 最小 MCP stdio 客户端
//
// data/mcp.json 里配置服务器：
// { "servers": { "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:\\x"] } } }
// 只提供 mcp_list / mcp_call 两个工具；调用前仍走审批。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const MCP_LIST_TOOL = {
  type: 'function',
  function: {
    name: 'mcp_list',
    description: '列出已配置的 MCP 服务器和它们暴露的工具。',
    parameters: {
      type: 'object',
      properties: { server: { type: 'string', description: '只看某个服务器，可空' } },
    },
  },
}

export const MCP_CALL_TOOL = {
  type: 'function',
  function: {
    name: 'mcp_call',
    description: '调用一个 MCP 工具。先用 mcp_list 看服务器和工具名，再传 arguments。',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string' },
        tool: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['server', 'tool'],
    },
  },
}

export const MCP_META = {
  mcp_list: { risk: 'exec', parallelSafe: false, timeoutMs: 60000, resultBudget: 12000 },
  mcp_call: { risk: 'exec', parallelSafe: false, timeoutMs: 120000, resultBudget: 20000 },
}

function binary(command) {
  if (process.platform === 'win32' && ['npx', 'npm', 'pnpm', 'yarn'].includes(command)) return command + '.cmd'
  return command
}

export class McpManager {
  constructor({ configFile = '' } = {}) {
    this.configFile = configFile
    this.clients = new Map()
  }

  config() {
    try {
      const j = JSON.parse(fs.readFileSync(this.configFile, 'utf8'))
      return j && typeof j === 'object' && j.servers && typeof j.servers === 'object' ? j.servers : {}
    } catch {
      return {}
    }
  }

  _start(name) {
    if (this.clients.has(name)) return this.clients.get(name)
    const cfg = this.config()[name]
    if (!cfg) throw new Error('没有这个 MCP 服务器：' + name)
    if (!cfg.command) throw new Error('MCP 服务器缺 command：' + name)
    const child = spawn(binary(String(cfg.command)), Array.isArray(cfg.args) ? cfg.args.map(String) : [], {
      cwd: cfg.cwd || process.cwd(),
      env: { ...process.env, ...(cfg.env || {}) },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const client = {
      name,
      child,
      buffer: '',
      nextId: 1,
      pending: new Map(),
      tools: [],
      stderr: '',
      ready: null,
    }
    child.stdout.on('data', (d) => {
      client.buffer += d.toString('utf8')
      let i
      while ((i = client.buffer.indexOf('\n')) >= 0) {
        const line = client.buffer.slice(0, i).trim()
        client.buffer = client.buffer.slice(i + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id != null && client.pending.has(msg.id)) {
          const p = client.pending.get(msg.id)
          client.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else p.resolve(msg.result)
        }
      }
    })
    child.stderr.on('data', (d) => { client.stderr = (client.stderr + d.toString('utf8')).slice(-3000) })
    child.on('error', (e) => {
      for (const p of client.pending.values()) p.reject(e)
      client.pending.clear()
    })
    const send = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
      const id = client.nextId++
      const timer = setTimeout(() => {
        client.pending.delete(id)
        reject(new Error('MCP 请求超时：' + name + ' ' + method))
      }, timeoutMs)
      client.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    const notify = (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    }
    client.ready = (async () => {
      await send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'xingblocks', version: '0.1.0' },
      })
      notify('notifications/initialized')
      const r = await send('tools/list', {})
      client.tools = Array.isArray(r?.tools) ? r.tools : []
      return client
    })().catch((e) => {
      try { child.kill() } catch { /* ignore */ }
      throw e
    })
    client.send = send
    this.clients.set(name, client)
    return client
  }

  async list(server = '') {
    const config = this.config()
    const names = server ? [String(server)] : Object.keys(config)
    if (!names.length) return { text: '没有配置 MCP 服务器（data/mcp.json）。', servers: [] }
    const out = []
    for (const n of names) {
      if (!config[n]) { out.push({ name: n, error: '没有这个服务器' }); continue }
      try {
        const c = this._start(n)
        await c.ready
        out.push({ name: n, tools: c.tools.map((t) => ({ name: t.name, description: t.description || '' })) })
      } catch (e) {
        out.push({ name: n, error: e.message })
      }
    }
    const lines = out.map((s) => {
      if (s.error) return '- ' + s.name + '：失败（' + s.error + '）'
      return '- ' + s.name + '：' + (s.tools.length ? s.tools.map((t) => t.name).join(', ') : '没有工具')
    })
    return { text: lines.join('\n'), servers: out }
  }

  async call({ server, tool, arguments: args = {} } = {}) {
    const c = this._start(String(server || ''))
    await c.ready
    if (!c.tools.some((t) => t.name === tool)) throw new Error('MCP 工具不存在：' + server + '/' + tool)
    const r = await c.send('tools/call', { name: tool, arguments: args }, 120000)
    const content = Array.isArray(r?.content) ? r.content : []
    const text = content.map((x) => {
      if (x?.type === 'text') return String(x.text || '')
      if (x?.type === 'image') return '[image]'
      return JSON.stringify(x)
    }).filter(Boolean).join('\n')
    return { text: text || JSON.stringify(r), data: { isError: !!r?.isError } }
  }

  stopAll() {
    for (const c of this.clients.values()) {
      try { c.child.kill() } catch { /* ignore */ }
    }
    this.clients.clear()
  }
}