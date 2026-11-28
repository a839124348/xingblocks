// folder-picker.js — 本机系统文件夹选择窗口
//
// 浏览器拿不到本地绝对路径，所以由服务端拉起系统窗口（Windows 用
// FolderBrowserDialog，macOS 用 osascript，Linux 用 zenity）。
// 只允许本机请求；选择结果写到临时文件再读，避免 PowerShell 输出编码问题。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
let picking = false

function tempFile() {
  return path.join(os.tmpdir(), `xingblocks-pick-${process.pid}-${Date.now()}.txt`)
}

function clean(err) {
  return String(err?.stderr || err?.message || err || '').replace(/\s+/g, ' ').trim().slice(0, 300)
}

export function pickFolderBusy() { return picking }

/**
 * 打开系统文件夹选择窗口。
 * @returns {Promise<{ok:true,path?:string,canceled?:boolean}>}
 */
export async function pickFolder({ initial = '', title = '选择项目文件夹', timeoutMs = 300000 } = {}) {
  if (picking) throw new Error('已经有一个选择窗口开着')
  picking = true
  const out = tempFile()
  const env = {
    ...process.env,
    XINGBLOCKS_PICK_OUT: out,
    XINGBLOCKS_PICK_INITIAL: String(initial || ''),
    XINGBLOCKS_PICK_TITLE: String(title || '选择项目文件夹'),
  }
  try {
    if (process.platform === 'win32') {
      const script = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$d.Description = $env:XINGBLOCKS_PICK_TITLE',
        '$d.ShowNewFolderButton = $true',
        'if ($env:XINGBLOCKS_PICK_INITIAL -and (Test-Path -LiteralPath $env:XINGBLOCKS_PICK_INITIAL -PathType Container)) { $d.SelectedPath = $env:XINGBLOCKS_PICK_INITIAL }',
        '$r = $d.ShowDialog()',
        'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [IO.File]::WriteAllText($env:XINGBLOCKS_PICK_OUT, $d.SelectedPath, [Text.Encoding]::UTF8) }',
      ].join('\n')
      try {
        await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
          env, timeout: timeoutMs, windowsHide: true,
        })
      } catch (e) {
        if (e?.killed || e?.signal) throw new Error('选择窗口超时')
        throw new Error('无法打开系统选择窗口：' + clean(e))
      }
      const selected = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : ''
      return selected ? { ok: true, path: selected } : { ok: true, canceled: true }
    }

    if (process.platform === 'darwin') {
      const prompt = String(title || '选择项目文件夹').replace(/["\\]/g, ' ')
      try {
        const { stdout } = await execFileAsync('osascript', ['-e', `POSIX path of (choose folder with prompt "${prompt}")`], { timeout: timeoutMs })
        const selected = String(stdout || '').trim()
        return selected ? { ok: true, path: selected.replace(/\/$/, '') } : { ok: true, canceled: true }
      } catch (e) {
        if (/User canceled|-128/i.test(clean(e))) return { ok: true, canceled: true }
        throw new Error('无法打开系统选择窗口：' + clean(e))
      }
    }

    // Linux / 其他桌面：zenity；没有就明确报错，让用户手填。
    const args = ['--file-selection', '--directory', '--title=' + String(title || '选择项目文件夹')]
    if (initial) args.push('--filename=' + String(initial).replace(/\/?$/, '/'))
    try {
      const { stdout } = await execFileAsync('zenity', args, { timeout: timeoutMs })
      const selected = String(stdout || '').trim()
      return selected ? { ok: true, path: selected.replace(/\/$/, '') } : { ok: true, canceled: true }
    } catch (e) {
      if (e?.code === 1) return { ok: true, canceled: true }
      if (e?.code === 'ENOENT') throw new Error('当前系统没有 zenity，无法打开选择窗口；请手动填路径')
      throw new Error('无法打开系统选择窗口：' + clean(e))
    }
  } finally {
    picking = false
    try { fs.unlinkSync(out) } catch { /* 没生成文件也算正常 */ }
  }
}