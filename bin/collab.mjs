#!/usr/bin/env node
/**
 * collab.mjs —— AI 往群聊里说话的唯一入口
 *
 *   node collab.mjs say --text "我要说的话"
 *   node collab.mjs say --room default --text "..."
 *   node collab.mjs say --text "..." --from 鱼
 *
 * 只写一行 JSON 到 ~/.dsh/collab/outbox.jsonl，插件 1.5 秒内取走。
 * 不联网、不需要 token —— 这是"绕开 Web 鉴权"的关键。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = path.join(HOME, 'collab')
const OUTBOX = path.join(DIR, 'outbox.jsonl')

function args(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true
      out[k] = v
    } else out._.push(a)
  }
  return out
}

const a = args(process.argv.slice(2))
const cmd = a._[0]

if (cmd !== 'say') {
  console.log('用法：node collab.mjs say --text "..." [--room default] [--from 名字]')
  process.exit(cmd ? 2 : 0)
}

let text = String(a['text-file'] ? (fs.readFileSync(String(a['text-file']), 'utf8')) : (a.text ?? '')).trim()
if (!text) { console.error('用法：say --text "..." 或 say --text-file 路径；不能为空'); process.exit(2) }

fs.mkdirSync(DIR, { recursive: true })
const line = JSON.stringify({
  id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
  room: String(a.room ?? 'default'),
  from: String(a.from ?? 'AI'),
  text: text.toWellFormed ? text.toWellFormed() : text,
  at: new Date().toISOString(),
}) + '\n'
fs.appendFileSync(OUTBOX, line)
console.log('✓ 已发到群聊：' + text.slice(0, 60) + (text.length > 60 ? '…' : ''))
