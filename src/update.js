// update.js — 从 GitHub 检查并拉取新版本
//
// 只更新代码/文档；data/、projects/、.git 永远保留。
// Windows 用 PowerShell Expand-Archive 解压，不依赖 git。
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'

function parseVersion(v) {
  return String(v || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((x) => Number(x) || 0)
}

function newer(a, b) {
  const x = parseVersion(a)
  const y = parseVersion(b)
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) > (y[i] || 0)) return true
    if ((x[i] || 0) < (y[i] || 0)) return false
  }
  return false
}

export { newer as isNewer }

function q(s) {
  return "'" + String(s).replace(/'/g, "''") + "'"
}

function copyTree(src, dst, { root = true } = {}) {
  const skip = root ? new Set(['data', 'projects', '.git', 'node_modules']) : new Set()
  for (const name of fs.readdirSync(src)) {
    if (skip.has(name)) continue
    if (root && (name.startsWith('_serve') || name.startsWith('_test'))) continue
    const s = path.join(src, name)
    const d = path.join(dst, name)
    const st = fs.statSync(s)
    if (st.isDirectory()) {
      fs.mkdirSync(d, { recursive: true })
      copyTree(s, d, { root: false })
    } else {
      fs.mkdirSync(path.dirname(d), { recursive: true })
      fs.copyFileSync(s, d)
    }
  }
}

export class UpdateService {
  constructor({ root, repo = '', branch = 'main', token = '', currentVersion = '0.0.0', log = () => {} } = {}) {
    this.root = root
    this.repo = repo
    this.branch = branch
    this.token = token
    this.currentVersion = currentVersion
    this.log = log
    this.stateFile = path.join(root, 'data', 'updates', 'state.json')
    this.lastBackup = null
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      if (saved?.lastBackup?.dir && fs.existsSync(saved.lastBackup.dir)) this.lastBackup = saved.lastBackup
    } catch { /* 没有状态文件就从头开始 */ }
    this.stateData = {
      enabled: !!repo,
      currentVersion,
      latestVersion: '',
      available: false,
      checkedAt: '',
      error: '',
      applying: false,
      backupVersion: this.lastBackup?.version || '',
      backupAt: this.lastBackup?.at || '',
      canRollback: !!this.lastBackup,
    }
    this._timer = null
  }

  state() { return { ...this.stateData } }

  _persist() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      fs.writeFileSync(this.stateFile, JSON.stringify({
        lastBackup: this.lastBackup,
        updatedAt: new Date().toISOString(),
      }, null, 1) + '\n', 'utf8')
    } catch (e) {
      this.log('[update] 保存更新状态失败：' + e.message)
    }
  }

  /** 覆盖前把当前代码复制到 data/updates/backups/；data、projects、.git 不进去。 */
  backupCurrent() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dir = path.join(this.root, 'data', 'updates', 'backups', `${this.currentVersion}-${stamp}`)
    fs.mkdirSync(dir, { recursive: true })
    copyTree(this.root, dir, { root: true })
    this.lastBackup = { dir, version: this.currentVersion, at: new Date().toISOString() }
    this.stateData = {
      ...this.stateData,
      backupVersion: this.lastBackup.version,
      backupAt: this.lastBackup.at,
      canRollback: true,
    }
    this._persist()
    return this.lastBackup
  }

  _restoreBackup(backup = this.lastBackup) {
    if (!backup?.dir || !fs.existsSync(backup.dir)) throw new Error('更新备份不存在')
    if (!fs.existsSync(path.join(backup.dir, 'package.json'))) throw new Error('更新备份不完整（缺 package.json）')
    copyTree(backup.dir, this.root, { root: true })
  }

  _headers() {
    const h = { 'user-agent': 'xingblocks-updater', accept: 'application/vnd.github+json' }
    if (this.token) h.authorization = 'Bearer ' + this.token
    return h
  }

  async check({ force = false } = {}) {
    if (!this.repo) return this.state()
    const last = this.stateData.checkedAt ? Date.parse(this.stateData.checkedAt) : 0
    if (!force && Date.now() - last < 10 * 60 * 1000) return this.state()
    try {
      let pkg = null
      const r = await fetch(`https://api.github.com/repos/${this.repo}/contents/package.json?ref=${encodeURIComponent(this.branch)}`, { headers: this._headers() })
      if (r.ok) {
        const j = await r.json()
        if (j?.content) pkg = JSON.parse(Buffer.from(j.content, j.encoding || 'base64').toString('utf8'))
      } else if (r.status === 404) {
        throw new Error('仓库或 package.json 不存在（私有仓库请配 XINGBLOCKS_UPDATE_TOKEN）')
      } else {
        throw new Error('检查更新失败：HTTP ' + r.status)
      }
      if (!pkg?.version) throw new Error('远端 package.json 没有 version')
      const latest = String(pkg.version)
      this.stateData = {
        ...this.stateData,
        latestVersion: latest,
        available: newer(latest, this.currentVersion),
        checkedAt: new Date().toISOString(),
        error: '',
      }
    } catch (e) {
      this.stateData = { ...this.stateData, checkedAt: new Date().toISOString(), error: e.message || String(e) }
    }
    return this.state()
  }

  async apply() {
    if (this.stateData.applying) throw new Error('正在更新')
    this.stateData = { ...this.stateData, applying: true, error: '' }
    const dir = path.join(this.root, 'data', 'updates')
    fs.mkdirSync(dir, { recursive: true })
    const zip = path.join(dir, 'xingblocks-' + Date.now().toString(36) + '.zip')
    const extract = path.join(dir, 'extract-' + Date.now().toString(36))
    let backup = null
    let copyStarted = false
    try {
      let res
      res = await fetch(`https://api.github.com/repos/${this.repo}/zipball/${encodeURIComponent(this.branch)}`, { headers: this._headers() })
      if (!res.ok) throw new Error('下载更新失败：HTTP ' + res.status)
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length) throw new Error('更新包为空')
      fs.writeFileSync(zip, buf)
      fs.mkdirSync(extract, { recursive: true })
      await new Promise((resolve, reject) => {
        execFile('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath ${q(zip)} -DestinationPath ${q(extract)} -Force`], { windowsHide: true }, (e) => e ? reject(e) : resolve())
      })
      const roots = fs.readdirSync(extract).map((n) => path.join(extract, n)).filter((p) => fs.statSync(p).isDirectory())
      if (roots.length !== 1) throw new Error('更新包结构不对')
      const pkgFile = path.join(roots[0], 'package.json')
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
      if (this.stateData.latestVersion && String(pkg.version) !== String(this.stateData.latestVersion)) {
        throw new Error('更新包版本与远端不一致：' + pkg.version)
      }
      backup = this.backupCurrent()
      copyStarted = true
      copyTree(roots[0], this.root, { root: true })
      this.currentVersion = String(pkg.version)
      this.stateData = { ...this.stateData, applying: false, currentVersion: String(pkg.version), available: false }
      this._persist()
      this.log('[update] 已更新到 ' + pkg.version)
      return { ok: true, version: String(pkg.version), restarting: true, backupVersion: backup.version }
    } catch (e) {
      let msg = e.message || String(e)
      if (copyStarted) {
        try {
          this._restoreBackup(backup)
          msg += '；已自动恢复到更新前代码'
        } catch (re) {
          msg += '；自动恢复失败：' + (re.message || String(re))
        }
      }
      this.stateData = { ...this.stateData, applying: false, error: msg }
      this._persist()
      const err = new Error(msg)
      err.cause = e
      throw err
    } finally {
      try { fs.unlinkSync(zip) } catch { /* ignore */ }
      // 解压目录留着不删：fs.rmSync(recursive) 在这台机器会原生崩溃
    }
  }

  /** 把上一次备份的代码恢复回来；data/、projects/ 不动。 */
  async rollback() {
    if (this.stateData.applying) throw new Error('正在更新')
    if (!this.lastBackup?.dir) throw new Error('没有可回滚的备份')
    this.stateData = { ...this.stateData, applying: true, error: '' }
    try {
      this._restoreBackup(this.lastBackup)
      let version = String(this.lastBackup.version || '')
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(this.root, 'package.json'), 'utf8'))
        if (pkg?.version) version = String(pkg.version)
      } catch { /* 保留备份里记的版本 */ }
      this.currentVersion = version
      this.lastBackup = null
      this.stateData = {
        ...this.stateData,
        applying: false,
        currentVersion: version,
        available: false,
        backupVersion: '',
        backupAt: '',
        canRollback: false,
      }
      this._persist()
      this.log('[update] 已回滚到 ' + version)
      return { ok: true, version, restarting: true }
    } catch (e) {
      this.stateData = { ...this.stateData, applying: false, error: e.message || String(e) }
      this._persist()
      throw e
    }
  }

  /** 2 秒后拉起新进程，再退出当前进程。 */
  restart() {
    if (process.platform === 'win32') {
      const cmd = `ping -n 3 127.0.0.1 >nul & node src\\serve.js >> _serve-update.log 2>&1`
      spawn('cmd.exe', ['/c', cmd], { cwd: this.root, detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else {
      spawn('sh', ['-c', 'sleep 2; node src/serve.js >> _serve-update.log 2>&1'], { cwd: this.root, detached: true, stdio: 'ignore' }).unref()
    }
    setTimeout(() => process.exit(0), 300)
  }

  start() {
    if (!this.repo || this._timer) return this
    const tick = () => { this.check().catch(() => {}) }
    setTimeout(tick, 3000).unref?.()
    this._timer = setInterval(tick, 6 * 60 * 60 * 1000)
    this._timer.unref?.()
    return this
  }

  stop() {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }
}