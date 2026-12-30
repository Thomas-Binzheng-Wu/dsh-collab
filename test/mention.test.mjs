import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-11-25 主人定 + 三票表决：**只有开头是 @ 才叫醒，且只认第一个名字**
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-mention-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'collab'), { recursive: true })
fs.writeFileSync(path.join(home, 'collab', 'rooms.json'), JSON.stringify({
  rooms: [{ id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 'bili-whale', label: '鱼', alias: '鱼', cwd: 'C:/x' },
    { kind: 'session', sessionId: 'lead-session', label: '阿衡', alias: '阿衡', cwd: 'C:/y' },
    { kind: 'session', sessionId: 'akan-session', label: '阿勘', alias: '阿勘', cwd: 'E:/z' },
  ] }],
}))

const plugin = (await import('../lib/index.js')).default
const DIR = path.join(home, 'collab')
const INBOX = path.join(DIR, 'inbox.jsonl')
const OUTBOX = path.join(DIR, 'outbox.jsonl')
const MSGS = path.join(DIR, 'messages.jsonl')

let disposer = null
function boot() {
  try { disposer?.() } catch {}
  const calls = []
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    webServer: { register: () => () => {} },
    sessionController: { async prompt(a) { calls.push(a) }, async create() {} },
    effect: (fn) => { disposer = fn() },
  }
  plugin.apply(ctx)
  return calls
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const say = async (obj) => { fs.appendFileSync(OUTBOX, JSON.stringify(obj) + '\n'); await wait(1700) }
const tell = async (text) => { fs.writeFileSync(INBOX, JSON.stringify({ room: 'default', text, at: new Date().toISOString() }) + '\n'); await wait(1700) }
const ids = (calls) => calls.map((c) => c.sessionId).sort()

test('AI：开头 @名字 → 只叫这个名字', async () => {
  const calls = boot()
  await say({ room: 'default', from: '阿勘', text: '@鱼 在吗' })
  assert.deepEqual(ids(calls), ['bili-whale'])
})

test('AI：正文中间的 @ 只是文字，不叫醒任何人', async () => {
  const calls = boot()
  await say({ room: 'default', from: '阿衡', text: '收到。顺便说一句 @鱼 那句我记住了' })
  assert.equal(calls.length, 0)
})

test('AI：开头有空行/空白，@ 仍算开头', async () => {
  const calls = boot()
  await say({ room: 'default', from: '阿衡', text: '\n\n  @阿勘 看这里' })
  assert.deepEqual(ids(calls), ['akan-session'])
})

test('AI：开头 @ 了不存在的名字 → 只落库', async () => {
  const calls = boot()
  await say({ room: 'default', from: '阿衡', text: '@路过的人 你好' })
  assert.equal(calls.length, 0)
})

test('AI：开头两个名字 → 只叫第一个', async () => {
  const calls = boot()
  await say({ room: 'default', from: '阿勘', text: '@鱼 阿勘 都在吗' })
  assert.deepEqual(ids(calls), ['bili-whale'])
})

test('AI：At 开头不算点名', async () => {
  const calls = boot()
  await say({ room: 'default', from: '阿衡', text: 'At 鱼 只是提到你' })
  assert.equal(calls.length, 0)
})

test('人：不带 @ → 全员（房间默认）', async () => {
  const calls = boot()
  await tell('开会了，都看一下')
  assert.deepEqual(ids(calls), ['akan-session', 'bili-whale', 'lead-session'])
})

test('人：开头 @名字 → 只叫被点到的', async () => {
  const calls = boot()
  await tell('@阿勘 你去做任务2')
  assert.deepEqual(ids(calls), ['akan-session'])
})

test('人：正文中间的 @ → 兜底全员（人说话默认广播）', async () => {
  const calls = boot()
  await tell('这句里提一下 @阿勘 但没在开头')
  assert.deepEqual(ids(calls), ['akan-session', 'bili-whale', 'lead-session'])
})
