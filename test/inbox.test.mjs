import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-inbox-'))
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
const MSGS = path.join(home, 'collab', 'messages.jsonl')
const ROOMS = path.join(home, 'collab', 'rooms.json')
fs.writeFileSync(ROOMS, JSON.stringify({ rooms: [{ id: 'default', name: '群聊', members: [{ kind: 'session', sessionId: 'bili-whale', label: '鱼' }] }] }))

test('inbox 里的新消息会被取件并投递', async () => {
  const { calls } = boot()
  fs.writeFileSync(INBOX, JSON.stringify({ room: 'default', text: '在吗', at: new Date().toISOString() }) + '\n')
  await new Promise((r) => setTimeout(r, 1800))   // 定时器 1.5s
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'bili-whale')
  assert.match(calls[0].content[0].text, /在吗/)
  assert.equal(fs.readFileSync(INBOX, 'utf8').trim(), '')
})

test('超过 10 分钟的积压不投递，只记一条系统消息', async () => {
  const { calls } = boot()
  const old = new Date(Date.now() - 20 * 60 * 1000).toISOString()
  fs.writeFileSync(INBOX, JSON.stringify({ room: 'default', text: '很早以前的话', at: old }) + '\n')
  await new Promise((r) => setTimeout(r, 1800))
  assert.equal(calls.length, 0, '不该投递')
  const msgs = fs.readFileSync(MSGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(msgs.some((m) => m.kind === 'system' && /没送到/.test(m.text)))
})
