// 生成随包发布的鲸鱼叫声资源 assets/whale.wav（一次性脚本）
import { synthesizeWhaleWav } from '../lib/whale-sound.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const target = path.resolve(here, '..', 'assets', 'whale.wav')
fs.mkdirSync(path.dirname(target), { recursive: true })
fs.writeFileSync(target, synthesizeWhaleWav())
console.log('written:', target, fs.statSync(target).size, 'bytes')
