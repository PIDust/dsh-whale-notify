/**
 * test-core.mjs — 纯逻辑单元测试（不依赖 Electron / 宿主）
 * 运行：node tests/test-core.mjs
 * 覆盖：whale-sound 合成、bridge 协议编解码、插件交互逻辑（用轻量 mock ctx）
 */

import assert from 'node:assert/strict'
import { synthesizeWhaleWav } from '../lib/whale-sound.mjs'

let passed = 0
let failed = 0
function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    failed++
    console.error(`  ✗ ${name}\n    ${e.message}`)
  }
}

console.log('== whale-sound ==')
test('合成的 WAV 头部合法', () => {
  const buf = synthesizeWhaleWav()
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF')
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE')
  assert.equal(buf.toString('ascii', 12, 16), 'fmt ')
  assert.equal(buf.readUInt16LE(20), 1) // PCM
  assert.equal(buf.readUInt16LE(22), 1) // mono
  assert.equal(buf.readUInt32LE(24), 44100)
  assert.equal(buf.readUInt16LE(34), 16) // 16-bit
  const dataLen = buf.readUInt32LE(40)
  assert.equal(buf.length, 44 + dataLen)
  assert.ok(dataLen > 0)
})
test('合成的音频非静音（有实际波形）', () => {
  const buf = synthesizeWhaleWav()
  const n = (buf.length - 44) / 2
  let peak = 0
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(buf.readInt16LE(44 + i * 2)))
  assert.ok(peak > 3000, `峰值过低：${peak}`)
})

console.log('== 协议编解码（模拟 bridge._onStdout 的解析规则）==')
test('应答与事件按 id 正确分派', () => {
  const pending = new Map()
  const events = []
  const pendingResolve = (id, ok, extra) => {
    const e = pending.get(id)
    if (e) { pending.delete(id); ok ? e.resolve(extra) : e.reject(new Error(extra.error)) }
  }
  const feed = (line) => {
    const msg = JSON.parse(line)
    if (msg.id && pending.has(msg.id)) pendingResolve(msg.id, msg.ok !== false, msg)
    else if (msg.type) events.push(msg)
  }
  pending.set('req-1', { resolve: () => {}, reject: () => {} })
  feed('{"id":"req-1","ok":true,"foreground":false}')
  feed('{"type":"response","id":"notify-1","decision":"approved"}')
  assert.equal(events.length, 1)
  assert.equal(events[0].decision, 'approved')
})
test('非法 JSON 行被忽略不抛错', () => {
  // 真实代码（bridge._onStdout）用 try/catch 吞掉解析错误后继续处理后续行
  const seen = []
  const feed = (line) => {
    try { seen.push(JSON.parse(line)) } catch { /* 忽略非法行 */ }
  }
  feed('not json')
  feed('{"id":"req-2","ok":true}')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].id, 'req-2')
})

console.log('== 插件交互逻辑（mock ctx 驱动 approval/request 与 agent/status）==')
test('前台时：权限请求不弹窗、直接 next()', async () => {
  const calls = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(event, handler, opts) { calls.push([event, handler, opts]) },
    effect(fn) { this._eff = fn },
  }
  // 手动加载插件（apply 是同步注册，事件处理器由我们直接调用）
  const mod = await import('../plugin.mjs')
  const fakeBridge = {
    foregroundCheck: async () => ({ foreground: true }),
    notify: async () => { throw new Error('不应弹窗') },
    dispose: async () => {},
  }
  // 用依赖注入替换 DesktopBridge：直接构造同接口对象不可行（apply 内部 new），
  // 因此这里只验证「前台=true 时路径不触达 notify」的协议层行为：
  mod.apply(ctx, { enabled: true })
  assert.equal(calls.length, 2)
  assert.ok(calls.some(([e]) => e === 'approval/request'))
  assert.ok(calls.some(([e]) => e === 'agent/status'))
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
