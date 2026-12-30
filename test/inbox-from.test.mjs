import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-inbox-from-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'collab'), { recursive: true })

const plugin = (await import('../lib/index.js')).default

function boot() {
  const calls = []
  const routes = new Map()
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
    sessionController: { async prompt(a) { calls.push(a) } },
    effect: (fn) => fn(),
  }
  plugin.apply(ctx)
  return { calls, routes }
}

const INBOX = path.join(home, 'collab', 'inbox.jsonl')
const ROOMS = path.join(home, 'collab', 'rooms.json')
fs.writeFileSync(ROOMS, JSON.stringify({ rooms: [{ id: 'default', name: '群聊', members: [{ kind: 'session', sessionId: 'bili-whale', label: '鱼' }] }] }))

test('inbox 行带 from 时，投递外壳显示该发件人（成员私聊）', async () => {
  const { calls } = boot()
  fs.writeFileSync(INBOX, JSON.stringify({ room: 'default', text: '@鱼 你好', from: '阿衡', at: new Date().toISOString() }) + '\n')
  await new Promise((r) => setTimeout(r, 1800))
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /【群聊 · 群聊】阿衡：@鱼 你好/)
})
