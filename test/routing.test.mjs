import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-route-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'collab'), { recursive: true })
fs.writeFileSync(path.join(home, 'collab', 'rooms.json'), JSON.stringify({
  rooms: [{ id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 'bili-whale', label: '鱼', alias: '鱼', cwd: 'C:/x' },
    { kind: 'session', sessionId: 'lead-session', label: '阿衡', alias: '阿衡', cwd: 'C:/y' },
  ] }],
}))

const plugin = (await import('../lib/index.js')).default
const DIR = path.join(home, 'collab')
const INBOX = path.join(DIR, 'inbox.jsonl')
const OUTBOX = path.join(DIR, 'outbox.jsonl')
const MSGS = path.join(DIR, 'messages.jsonl')

let disposer = null
function stop() { try { disposer?.() } catch {} ; disposer = null }
function boot() {
  stop()
  const calls = []
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    webServer: { register: () => () => {} },
    sessionController: { async prompt(a) { calls.push(a) }, async create() {} },
    effect: (fn) => { disposer = fn() },   // 拿到清理函数，避免上一个实例的定时器还活着抢件
  }
  plugin.apply(ctx)
  return calls
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const say = async (obj) => { fs.appendFileSync(OUTBOX, JSON.stringify(obj) + '\n'); await wait(1700) }
const tell = async (text) => { fs.writeFileSync(INBOX, JSON.stringify({ room: 'default', text, at: new Date().toISOString() }) + '\n'); await wait(1700) }

test('人说话不写 @ → 全员收到', async () => {
  const calls = boot()
  await tell('都在吗')
  assert.equal(calls.length, 2)
  stop()
})

test('人说话写 @鱼 → 只有鱼收到', async () => {
  const calls = boot()
  await tell('@鱼 你来')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'bili-whale')
  stop()
})

test('鱼回话写 @阿衡 → 阿衡收到，且是第 1 跳', async () => {
  const calls = boot()
  await tell('@鱼 在吗')                 // 主人开链（hops 0）
  calls.length = 0
  await say({ room: 'default', from: '鱼', text: '@阿衡 我在' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'lead-session')
  const msgs = fs.readFileSync(MSGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const mine = msgs.find((m) => m.from === '鱼' && m.text.includes('@阿衡'))
  assert.equal(mine.hops, 1)
  stop()
})

test('AI 回话不带 @ → 谁都不叫醒', async () => {
  const calls = boot()
  await say({ room: 'default', from: '阿衡', text: '随一句，不叫谁' })
  assert.equal(calls.length, 0)
  stop()
})

test('第 5 跳仍能叫醒（上限 5）', async () => {
  fs.writeFileSync(path.join(DIR, 'chain.json'), JSON.stringify({ default: { hops: 4, at: Date.now() } }))
  const calls = boot()
  await say({ room: 'default', from: '鱼', text: '@阿衡 第五跳' })
  assert.equal(calls.length, 1)
  const msgs = fs.readFileSync(MSGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(msgs[msgs.length - 1].hops, 5)
  stop()
})

test('第 6 跳被拦：不叫醒，只留系统消息', async () => {
  fs.writeFileSync(path.join(DIR, 'chain.json'), JSON.stringify({ default: { hops: 5, at: Date.now() } }))
  const calls = boot()
  await say({ room: 'default', from: '鱼', text: '@阿衡 再来一句' })
  assert.equal(calls.length, 0)
  const msgs = fs.readFileSync(MSGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(msgs.some((m) => m.kind === 'system' && /链太长/.test(m.text)))
  stop()
})

test('闲置超过 2 分钟 → 链条自动归零，可以重新叫醒', async () => {
  fs.writeFileSync(path.join(DIR, 'chain.json'), JSON.stringify({ default: { hops: 3, at: Date.now() - 3 * 60 * 1000 } }))
  const calls = boot()
  await say({ room: 'default', from: '鱼', text: '@阿衡 隔了一会儿又想起一句' })
  assert.equal(calls.length, 1, '归零后应该能叫醒')
  const msgs = fs.readFileSync(MSGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(msgs[msgs.length - 1].hops, 0)
  stop()
})
