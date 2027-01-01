/**
 * plugin.mjs — dsh-desktop-notify 插件主入口（Host 插件）
 *
 * 功能：
 *  1) 任务请求权限授权（approval/request waterfall）——仅当 DSH 不在前台时，
 *     在屏幕右下角弹出非阻塞对话框（原因 + 权限名 + 同意/取消/关闭按钮），
 *     并播放鲸鱼叫声；用户选择回传至任务流程（短路返回 ApprovalOutcome）。
 *  2) 任务完成（agent/status running→idle）——仅当 DSH 不在前台时弹出
 *     任务完成对话框并播放鲸鱼叫声。
 *  3) DSH 在前台（未激活/最小化/被遮挡均视为不在前台之外）时：两种场景均静默。
 *
 * 架构：插件运行在宿主 spawn 的纯 Node 子进程（ELECTRON_RUN_AS_NODE=1），
 * 不能直接使用 Electron API；前台检测/对话框/声音由 lib/desktop-bridge.mjs
 * spawn 的辅助 Electron 进程完成。
 */

import { DesktopBridge } from './lib/desktop-bridge.mjs'

/** 默认配置（与 cordis.patch.yml 的 config 对应） */
const DEFAULT_CONFIG = {
  enabled: true,        // 弹窗总开关
  soundEnabled: true,   // 鲸鱼叫声开关
  debounceMs: 800,      // 任务完成事件合并窗口
  queueSize: 5,         // 对话框排队上限
  helperExe: '',        // 覆盖 Electron 可执行文件路径（可选）
}

/**
 * Host 插件入口。
 * @param {object} ctx cordis 上下文
 * @param {object} config 插件配置（cordis.patch.yml 的 config 节）
 */
export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...rawConfig }
  const bridge = new DesktopBridge()

  // ---- 状态 ----
  /** @type {Map<string, boolean>} agentId → 是否正在运行（用于完成检测） */
  const agentRunning = new Map()
  /** @type {Map<string, object>} agentId → agent 对象（组装完成报告用） */
  const agentById = new Map()
  /** @type {Map<string, boolean>} agentId → 该会话是否已弹过完成通知（防重复） */
  const completionNotified = new Set()
  /** 对话框队列（同一时刻只显示一个；超出 queueSize 丢弃最旧的） */
  const queue = []
  let showing = false
  /** 任务完成事件合并窗口 */
  const pendingCompletions = new Map() // agentId → report line

  const logger = {
    info: (...a) => ctx.logger?.info?.(`[dsh-desktop-notify]`, ...a),
    warn: (...a) => ctx.logger?.warn?.(`[dsh-desktop-notify]`, ...a),
    error: (...a) => ctx.logger?.error?.(`[dsh-notify]`, ...a),
  }

  /** 展示一个对话框；排队/复用/上限由本函数统一保证（避免重复弹窗） */
  function enqueue(notification) {
    if (queue.length >= config.queueSize) {
      const dropped = queue.shift()
      logger.warn(`对话框队列已满（${config.queueSize}），丢弃最旧的通知：${dropped.title}`)
    }
    queue.push(notification)
    void pumpQueue()
  }

  /** 串行展示队列中的对话框 */
  async function pumpQueue() {
    if (showing) return
    const next = queue.shift()
    if (!next) return
    showing = true
    try {
      const outcome = await bridge.notify(next)
      // outcome: 'approved' | 'cancelled' | 'closed' | null（辅助进程不可用）
      if (outcome === null) logger.warn('辅助进程不可用，对话框未能展示（任务流程不受影响）')
      if (next.resolve) next.resolve(outcome)
    } finally {
      showing = false
      void pumpQueue()
    }
  }

  // ---- 场景 1：权限请求 ----
  ctx.on('approval/request', async (request, next) => {
    if (!config.enabled) return next()
    // 前台检测：DSH 在前台 → 不弹窗，走默认流程
    const check = await bridge.foregroundCheck()
    if (check.error) logger.warn(`前台检测失败：${check.error}（默认策略：按「在前台」处理，不弹窗）`)
    if (check.foreground) return next()

    // 组装弹窗内容：原因 + 权限名
    const reason = pickReason(request)
    const permission = request.toolName || '（未指明）'
    const outcome = await new Promise((resolve) => {
      enqueue({
        kind: 'approval',
        title: '权限请求',
        body: reason,
        permission,
        sound: config.soundEnabled,
        resolve,
      })
    })
    // 用户选择回传至任务流程（waterfall 短路）
    if (outcome === 'approved') return 'allowed-once'
    if (outcome === 'cancelled') return 'rejected'
    // 用户直接关闭对话框（未做选择）：按「取消」处理，绝不自动放行
    return 'cancelled'
  })

  // ---- 场景 2：任务完成 ----
  ctx.on('agent/status', ({ agent, status }) => {
    if (!config.enabled) return
    const agentId = String(agent?.id ?? agent?.session?.id ?? '')
    if (!agentId) return
    if (status === 'running') {
      agentRunning.set(agentId, true)
      agentById.set(agentId, agent)
      return
    }
    if (status === 'idle') {
      // 仅对「真的跑过一轮」的会话报完成（创建即 idle 的会话不报）
      if (agentRunning.get(agentId) !== true) return
      agentRunning.set(agentId, false)
      if (completionNotified.has(agentId)) return
      completionNotified.add(agentId)
      void reportCompletion(agentId)
    }
  }, { global: true })

  /** 任务完成：合并 debounceMs 窗口内的多个完成事件，弹出完成报告 */
  function reportCompletion(agentId) {
    const line = buildCompletionLine(agentId)
    pendingCompletions.set(agentId, line)
    if (pendingCompletions.size === 1) {
      setTimeout(() => {
        const lines = [...pendingCompletions.values()]
        pendingCompletions.clear()
        void showCompletion(lines)
      }, config.debounceMs)
    }
  }

  /** 展示任务完成对话框（同样先做前台检测） */
  async function showCompletion(lines) {
    const check = await bridge.foregroundCheck()
    if (check.error) logger.warn(`前台检测失败：${check.error}（默认策略：按「在前台」处理，不弹窗）`)
    if (check.foreground) return
    enqueue({
      kind: 'completion',
      title: '任务完成',
      body: lines.join('\n'),
      sound: config.soundEnabled,
    })
  }

  /** 由 agent 对象组装完成报告行（防御式取标题，缺失时降级） */
  function buildCompletionLine(agentId) {
    const agent = agentById.get(agentId)
    const session = agent?.session
    const title = session?.header?.title || session?.header?.id || session?.id || agentId
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    return `「${title}」已完成（${time}）\n详情请回到 DSH 查看。`
  }

  // ---- 事件名称兜底：不同宿主版本事件名可能略有差异 ----
  // （0.4.0-rc.2 已实测为 'agent/status'，此处不猜测替代名，避免误触发）

  // ---- 生命周期 ----
  ctx.effect(() => {
    return async () => {
      await bridge.dispose()
      logger.info('插件已卸载')
    }
  })

  logger.info(`插件已加载（enabled=${config.enabled}, sound=${config.soundEnabled}）`)
}

/** 取权限请求的展示原因：reason → displayReason[locale] → displayReason.en → 兜底文案 */
function pickReason(request) {
  if (request?.reason) return String(request.reason)
  const dr = request?.displayReason
  if (dr && typeof dr === 'object') {
    for (const key of ['zh', 'zh-CN', 'en', 'locale']) {
      if (typeof dr[key] === 'string' && dr[key]) return dr[key]
    }
    if (typeof dr.en === 'string' && dr.en) return dr.en
  }
  return '（未提供说明）'
}
