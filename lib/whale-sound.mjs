/**
 * whale-sound.mjs — 鲸鱼叫声资源处理
 *
 * 用途：
 *  1) 定位随包发布的 assets/whale.wav（辅助 Electron 进程播放它）；
 *  2) 若资源缺失，用纯算法合成一段等效的鲸鸣 WAV（写入插件目录 assets/whale.wav），
 *     保证「弹窗即播放」不因资源缺失而失效；
 *  3) 两者都失败时静默降级（返回 null），绝不影响弹窗功能。
 *
 * 对外导出：
 *  - resolveWhaleWav(): Promise< Buffer | null >  返回可用的 WAV 字节，失败返回 null。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
/** 随包发布的鲸鱼叫声资源（相对插件根目录） */
export const WHALE_WAV_REL = path.join('assets', 'whale.wav')

/**
 * 合成一声鲸鸣 WAV（16-bit PCM 单声道 44100Hz，约 2.5 秒）。
 * 音色设计（「只有一声，呜——拉长音」）：
 *  - 基频 170→70Hz 对数下滑：一声低沉悠远的连续长鸣；
 *  - 去掉幅度颤音（tremolo）——那是「呜呜呜」连发的元凶；
 *  - 仅保留 2% 深度的轻微音高颤（3.5Hz）：声音有生气但不产生脉冲感；
 *  - +5 音分失谐第二声部：与基音缓慢拍频，空灵但不分声；
 *  - 包络：0.5s 缓起 → 长延音 → 1.4s 缓落——单声拉长音尾。
 * @returns {Buffer} WAV 文件字节
 */
export function synthesizeWhaleWav() {
  const sampleRate = 44100
  const durationSec = 2.5
  const n = Math.floor(sampleRate * durationSec)
  const samples = new Float32Array(n)

  let phase = 0      // 基音累积相位（弧度）——必须按瞬时频率积分，直接乘 t 会产生伪频率调制
  let phase2 = 0     // 失谐第二声部累积相位
  const detune = Math.pow(2, 5 / 1200) // +5 音分失谐（空灵拍频）
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate
    const p = t / durationSec
    // 基频：170Hz 缓慢滑落到 70Hz（一声连续的下滑长鸣）
    const f0 = 170 * Math.pow(70 / 170, p)
    // 1.5% 深度的轻微音高颤：长鸣的生命感（不产生脉冲）
    const vibrato = 1 + 0.015 * Math.sin(2 * Math.PI * 3.5 * t)
    const f = f0 * vibrato
    // 关键：相位按瞬时频率逐步累加（正确的 FM 合成），
    // 而不是 phase = 2π·f·t（那样颤音项会随 t 放大，产生「呜、呜、呜」抖动）
    phase += 2 * Math.PI * f / sampleRate
    phase2 += 2 * Math.PI * f * detune / sampleRate
    // 泛音组：基音 + 二/三次泛音（圆润）+ 失谐第二声部（空灵共鸣）
    const v = Math.sin(phase) + 0.22 * Math.sin(2 * phase) + 0.08 * Math.sin(3 * phase) + 0.32 * Math.sin(phase2)
    // 包络：缓起 → 长延音 → 缓落（单声拉长）
    const env = Math.min(1, p / 0.13) * Math.min(1, (1 - p) / 0.37)
    samples[i] = v * env * 0.5
  }

  // 写 WAV 头 + PCM 数据
  const dataLen = n * 2
  const buf = Buffer.alloc(44 + dataLen)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataLen, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // PCM
  buf.writeUInt16LE(1, 20) // audio_format = 1 (PCM)
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28) // byte_rate
  buf.writeUInt16LE(2, 32) // block_align
  buf.writeUInt16LE(16, 34) // bits_per_sample
  buf.write('data', 36)
  buf.writeUInt32LE(dataLen, 40)
  for (let i = 0; i < n; i++) {
    // 归一化到 -1..1 后量化到 16-bit
    const s = Math.max(-1, Math.min(1, samples[i]))
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2)
  }
  return buf
}

/**
 * 解析可用的鲸鱼叫声字节：
 *  先读随包资源；缺失或损坏则现场合成并写回插件目录，再读出。
 *  @returns {Promise<Buffer|null>} 不可用时返回 null（调用方静默降级）
 */
export async function resolveWhaleWav() {
  const target = path.join(here, '..', WHALE_WAV_REL)
  try {
    if (fs.existsSync(target)) {
      const buf = fs.readFileSync(target)
      if (buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF') return buf
    }
  } catch { /* 读取失败 → 走合成兜底 */ }
  try {
    const synth = synthesizeWhaleWav()
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, synth)
    return synth
  } catch {
    return null // 资源缺失且无法合成：静默降级，不影响弹窗
  }
}
