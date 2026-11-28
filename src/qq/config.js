// qq/config.js — QQ 配置读取（CLI 和 serve 共用）
import fs from 'node:fs'
import path from 'node:path'

export function loadQqConfig({ root, configPath = '', dataDir = '' } = {}) {
  const config = configPath || process.env.QQ_CONFIG || path.join(root, 'data', 'qq.json')
  const qqData = dataDir || path.join(root, 'data', 'qq')
  let raw = {}
  try { raw = JSON.parse(fs.readFileSync(config, 'utf8')) } catch { /* 没配置就默认 */ }
  return {
    configPath: config,
    exists: fs.existsSync(config),
    enabled: raw.enabled === true,
    transport: raw.transport === 'official' ? 'official' : 'onebot',
    onebot: {
      url: String(raw.onebot?.url || 'ws://127.0.0.1:3001'),
      token: String(raw.onebot?.token || ''),
    },
    official: {
      appId: String(raw.official?.appId || process.env.QQ_APP_ID || ''),
      clientSecret: String(raw.official?.clientSecret || process.env.QQ_CLIENT_SECRET || ''),
      sandbox: raw.official?.sandbox === true || process.env.QQ_SANDBOX === '1',
    },
    ownerId: String(raw.ownerId || ''),
    groups: Array.isArray(raw.groups) ? raw.groups.map(String) : [],
    dryRun: raw.dryRun !== false,
    replyText: String(raw.replyText || ''),
    groupSystemPrompt: String(raw.groupSystemPrompt || ''),
    stickersDir: path.join(qqData, 'stickers'),
    stickersFile: path.join(qqData, 'stickers.json'),
  }
}