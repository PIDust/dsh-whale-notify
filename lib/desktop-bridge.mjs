/**
 * desktop-bridge.mjs — 插件与辅助进程之间的桥（PowerShell + JSON 行协议）
 *
 * 背景：DSH 桌面宿主把 cordis 插件运行在一个 spawn 出来的纯 Node 子进程里
 * （ELECTRON_RUN_AS_NODE=1），插件无法直接 require('electron')；而宿主
 * Electron 可执行文件在 GUI 模式下强制加载自己的应用（单实例锁锁死第二
 * 实例），也无法拿来跑自定义 GUI。因此本插件 spawn 一个 PowerShell 辅助
 * 进程（Windows 必然存在），由它完成：
 *   - 前台检测（user32 GetForegroundWindow + 进程名比对）
 *   - 屏幕右下角非阻塞 WPF 对话框
 *   - 鲸鱼叫声播放（SoundPlayer 播放随包 assets/whale.wav）
 * 插件与辅助进程通过 stdin/stdout 的 JSON 行协议通信（详见 helper/helper.ps1）。
 *
 * 协议（每行一个 JSON 对象）：
 *   请求： { "id": "req-1", "op": "ping|foreground-check|notify|quit", ... }
 *   应答： { "id": "req-1", "ok": true, ... } 或 { "id": "req-1", "ok": false, "error": "..." }
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
/** 辅助脚本（相对插件根目录） */
const HELPER_PS1 = path.resolve(here, '..', 'helper', 'helper.ps1')

/** 定位 PowerShell（Windows 必然存在；非 Windows 直接判定不可用） */
function resolvePowerShell() {
  if (process.platform !== 'win32') return null
  const candidates = [
    process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null,
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

export class DesktopBridge {
  constructor() {
    this.exe = resolvePowerShell()
    this.child = null
    this.buffer = ''
    this.pending = new Map() // id -> { resolve, reject }
    this.seq = 0
    this.dead = false
  }

  /** 桥是否可用 */
  get available() {
    return !this.dead && this.exe !== null && fs.existsSync(HELPER_PS1)
  }

  /**
   * 惰性启动辅助进程（首次调用时 spawn）。
   * @returns {Promise<boolean>} 是否成功启动
   */
  async ensureStarted() {
    if (this.child && this.child.exitCode === null) return true
    if (!this.available) return false
    try {
      this.child = spawn(this.exe, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-STA',
        '-ExecutionPolicy', 'Bypass',
        '-File', HELPER_PS1,
      ], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.dead = false
      this.child.stdout.setEncoding('utf8')
      this.child.stdout.on('data', (chunk) => this._onStdout(chunk))
      this.child.stderr.setEncoding('utf8')
      this.child.stderr.on('data', (c) => {
        if (typeof c === 'string' && c.trim() && process.env.DSH_NOTIFY_DEBUG === '1') {
          console.error(`[dsh-notify:helper] ${c.trim().slice(0, 400)}`)
        }
      })
      this.child.on('exit', () => {
        this._failAll('helper exited')
        this.dead = true
        this.child = null
      })
      // ping 确认辅助进程就绪（带 8 秒超时；PowerShell 首次 Add-Type 编译较慢）
      const pong = await this._request({ op: 'ping' }, 8000)
      return pong.ok === true
    } catch {
      this.dead = true
      return false
    }
  }

  /** 处理 stdout 数据：拆行 → 解析 JSON → 分派应答 */
  _onStdout(chunk) {
    this.buffer += chunk
    let nl
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue // 非法行忽略（协议容错）
      }
      if (msg && typeof msg === 'object' && msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.ok === false) entry.reject(new Error(msg.error || 'helper request failed'))
        else entry.resolve(msg)
      }
    }
  }

  /**
   * 发送请求并等待应答。
   * @param {object} req 请求对象（不含 id，自动补）
   * @param {number} [timeoutMs] 超时
   */
  _request(req, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      if (!this.child || this.child.exitCode !== null) {
        reject(new Error('helper not running'))
        return
      }
      const id = `req-${++this.seq}`
      const entry = { resolve, reject }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`helper request "${req.op}" timed out`))
        }
      }, timeoutMs)
      entry.resolve = (v) => { clearTimeout(timer); resolve(v) }
      entry.reject = (e) => { clearTimeout(timer); reject(e) }
      this.pending.set(id, entry)
      try {
        this.child.stdin.write(JSON.stringify({ id, ...req }) + '\n')
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  /** 进程退出时拒绝所有挂起请求 */
  _failAll(reason) {
    for (const [, entry] of this.pending) entry.reject(new Error(reason))
    this.pending.clear()
  }

  /**
   * 前台检测：DSH 是否处于前台（未激活/最小化/被遮挡均视为不在前台）。
   * @returns {Promise<{foreground:boolean, error?:string}>}
   */
  async foregroundCheck() {
    if (!(await this.ensureStarted())) {
      // 检测失败默认按「前台」处理（不弹窗），并记录错误
      return { foreground: true, error: 'desktop bridge unavailable' }
    }
    try {
      const res = await this._request({ op: 'foreground-check' })
      return { foreground: !!res.foreground }
    } catch (e) {
      return { foreground: true, error: String(e.message || e) }
    }
  }

  /**
   * 弹出一个对话框（排队/复用由调用方保证单实例）。
   * 请求挂起直到用户操作；辅助进程不可用时返回 null（调用方静默降级）。
   * @param {object} notify { kind, title, body, permission?, sound?, icon?, permLabel?, buttons?, decisions? }
   * @returns {Promise<'approved'|'cancelled'|'closed'|null>}
   */
  async notify(notify) {
    if (!(await this.ensureStarted())) return null
    try {
      const res = await this._request({
        op: 'notify',
        kind: notify.kind,
        title: notify.title,
        body: notify.body,
        permission: notify.permission,
        sound: notify.sound !== false,
        // 显示文本全部经 JSON 传入（保持 helper.ps1 纯 ASCII）
        icon: notify.icon ?? '\uD83D\uDC0B', // 🐋
        permLabel: notify.permLabel ?? '\u6240\u9700\u6743\u9650\uFF1A', // 所需权限：
        buttons: notify.buttons ?? (notify.kind === 'approval'
          ? ['\u540C\u610F', '\u53D6\u6D88', '\u5173\u95ED\u5BF9\u8BDD\u6846'] // 同意 / 取消 / 关闭对话框
          : ['\u77E5\u9053\u4E86']), // 知道了
        decisions: notify.decisions ?? (notify.kind === 'approval'
          ? ['approved', 'cancelled', 'closed']
          : ['closed']),
      }, 300000) // 最长挂起 5 分钟（用户可能暂时离开）
      return res.decision ?? 'closed'
    } catch {
      return null // 辅助进程故障：弹窗失败不影响任务主流程
    }
  }

  /** 释放辅助进程（插件 dispose 时调用） */
  async dispose() {
    if (this.child && this.child.exitCode === null) {
      try { await this._request({ op: 'quit' }, 2000) } catch { /* 忽略 */ }
      try { this.child.stdin.end() } catch { /* 忽略 */ }
    }
    this._failAll('bridge disposed')
    this.dead = true
  }
}
