import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-12-28 第二轮复核：去重不截断 —— 5001 条成功后重启，最旧 id 仍被跳过（单独进程 + 单一 boot）。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-inbox-cap-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'collab'), { recursive: true })
const INBOX = path.join(home, 'collab', 'inbox.jsonl')
const ROOMS = path.join(home, 'collab', 'rooms.json')
const RECEIPTS = path.join(home, 'collab', 'inbox-receipts.jsonl')
fs.writeFileSync(ROOMS, JSON.stringify({ rooms: [{ id: 'owner-to-demo', name: '私聊', members: [{ kind: 'session', sessionId: 'demo', label: '阿演示', cwd: home, alias: '阿演示' }] }] }))
const lines = []
for (let i = 1; i <= 5001; i++) lines.push(JSON.stringify({ id: 'bulk-' + i, deliveryId: 'bulk-d-' + i, room: 'owner-to-demo', ok: true, recipients: 1, at: new Date().toISOString() }))
fs.writeFileSync(RECEIPTS, lines.join('\n') + '\n')

const plugin = (await import('../lib/index.js')).default
const calls = []
plugin.apply({
  get: () => ({ requestRejection: () => undefined }),
  webServer: { register: () => () => {} },
  sessionController: { async prompt(a) { calls.push(a) } },
  effect: (fn) => fn(),
})

test('去重不截断：5001 条成功后重启，最旧 id 仍被跳过', async () => {
  fs.writeFileSync(INBOX, JSON.stringify({ id: 'bulk-1', room: 'owner-to-demo', text: '@阿演示 最旧的成功 id', from: '阿衡', at: new Date().toISOString() }) + '\n')
  await new Promise((r) => setTimeout(r, 1900))
  assert.equal(calls.length, 0, '最旧成功 id 不应再投')
  const rs = fs.readFileSync(RECEIPTS, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rs.filter((r) => r.id === 'bulk-1').length, 1, '没有写新的分发回执')
})
