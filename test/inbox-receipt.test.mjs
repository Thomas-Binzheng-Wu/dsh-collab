import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-12-28：inbox 消费回执 + 按 id 的持久去重（白龙审查 P1-1 / P1-2 的消费端）
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-inbox-receipt-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'collab'), { recursive: true })

const plugin = (await import('../lib/index.js')).default
const INBOX = path.join(home, 'collab', 'inbox.jsonl')
const ROOMS = path.join(home, 'collab', 'rooms.json')
const RECEIPTS = path.join(home, 'collab', 'inbox-receipts.jsonl')
fs.writeFileSync(ROOMS, JSON.stringify({ rooms: [
  { id: 'default', name: '群聊', members: [{ kind: 'session', sessionId: 'bili-whale', label: '鱼' }] },
  { id: 'owner-to-demo', name: '私聊', members: [{ kind: 'session', sessionId: 'demo', label: '阿演示', cwd: home, alias: '阿演示' }] },
] }))

let failNext = false
let hangNext = false
let releaseHang = null
const calls = []
function boot() {
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    webServer: { register: () => () => {} },
    sessionController: { async prompt(a) { if (failNext) { failNext = false; throw new Error('模拟 prompt 失败') } calls.push(a); if (hangNext) { hangNext = false; await new Promise((res) => { releaseHang = res }) } } },
    effect: (fn) => fn(),
  }
  plugin.apply(ctx)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const put = (obj) => fs.writeFileSync(INBOX, JSON.stringify(obj) + '\n')
const receipts = () => { try { return fs.readFileSync(RECEIPTS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }

test('inbox 条目分发成功 → 回执 ok:true，带 id/room/recipients', async () => {
  boot()
  put({ id: 'memo-1-demo', room: 'owner-to-demo', text: '@阿演示 【备忘录提醒】到点了', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  assert.equal(calls.length, 1)
  const r = receipts().filter((x) => x.id === 'memo-1-demo')
  assert.equal(r.length, 1)
  assert.equal(r[0].ok, true)
  assert.equal(r[0].room, 'owner-to-demo')
  assert.equal(r[0].recipients, 1)
  assert.ok(!JSON.stringify(r[0]).includes('到点了'), '回执不记正文')
})

test('同 id 再次入队 → 成功过就跳过（不重复分发）', async () => {
  const before = calls.length
  put({ id: 'memo-1-demo', room: 'owner-to-demo', text: '@阿演示 重复', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  assert.equal(calls.length, before)
})

test('过期条目 → 回执 ok:false reason=expired，不投递', async () => {
  const old = new Date(Date.now() - 20 * 60 * 1000).toISOString()
  put({ id: 'memo-2-old', room: 'owner-to-demo', text: '@阿演示 很久以前', from: '阿衡', at: old })
  await sleep(1800)
  const r = receipts().filter((x) => x.id === 'memo-2-old')
  assert.equal(r.length, 1)
  assert.equal(r[0].ok, false)
  assert.equal(r[0].reason, 'expired')
})

test('房间不存在 → 回执 ok:false reason=no-room', async () => {
  put({ id: 'memo-3-room', room: 'owner-to-nobody', text: 'x', at: new Date().toISOString() })
  await sleep(1800)
  const r = receipts().filter((x) => x.id === 'memo-3-room')
  assert.equal(r.length, 1)
  assert.equal(r[0].ok, false)
  assert.equal(r[0].reason, 'no-room')
})

test('失败回执不占用 id：同 id 重试成功 → 新回执 ok:true', async () => {
  const before = calls.length
  failNext = true
  put({ id: 'memo-4-retry', room: 'owner-to-demo', text: '@阿演示 第一次失败', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  let rs = receipts().filter((x) => x.id === 'memo-4-retry')
  assert.equal(rs.length, 1)
  assert.equal(rs[0].ok, false)
  assert.equal(rs[0].reason, 'dispatch-failed')
  assert.equal(calls.length, before)
  put({ id: 'memo-4-retry', room: 'owner-to-demo', text: '@阿演示 第二次成功', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  rs = receipts().filter((x) => x.id === 'memo-4-retry')
  assert.equal(rs.length, 2)
  assert.equal(rs[1].ok, true)
  assert.equal(calls.length, before + 1)
})

test('同 id 首次 prompt 挂起时，下一轮再取同 id 不重复分发（inFlight）', async () => {
  const before = calls.length
  hangNext = true
  put({ id: 'memo-hang-1', deliveryId: 'memo-delivery-hang', room: 'owner-to-demo', text: '@阿演示 第一次', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  assert.equal(calls.length, before + 1, '第一次已进入 dispatch（挂起中）')
  put({ id: 'memo-hang-1', room: 'owner-to-demo', text: '@阿演示 重复', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  assert.equal(calls.length, before + 1, '挂起期间同 id 不重复分发')
  if (releaseHang) await releaseHang()
  await sleep(300)
  const okR = receipts().filter((r) => r.id === 'memo-hang-1' && r.ok === true)
  assert.equal(okR.length, 1)
  assert.equal(okR[0].deliveryId, 'memo-delivery-hang', '回执带 deliveryId')
  assert.equal(calls.length, before + 1)
})

test('同 deliveryId 两次并飞：按 deliveryId 协调，只分发一次；成功后跳过新尝试', async () => {
  const before = calls.length
  hangNext = true
  put({ id: 'memo-D-a1', deliveryId: 'memo-D', room: 'owner-to-demo', text: '@阿演示 a1', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  assert.equal(calls.length, before + 1, 'a1 进入 dispatch（挂起）')
  put({ id: 'memo-D-a2', deliveryId: 'memo-D', room: 'owner-to-demo', text: '@阿演示 a2', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  assert.equal(calls.length, before + 1, 'a1 挂起期间同 deliveryId 的 a2 不分发')
  let rs = receipts().filter((r) => r.id === 'memo-D-a2')
  assert.equal(rs.length, 1)
  assert.equal(rs[0].unknown, true)
  assert.equal(rs[0].reason, 'in-flight')
  if (releaseHang) await releaseHang()
  await sleep(300)
  const ok1 = receipts().filter((r) => r.deliveryId === 'memo-D' && r.ok === true)
  assert.equal(ok1.length, 1, 'a1 只产生 1 条成功回执')
  put({ id: 'memo-D-a3', deliveryId: 'memo-D', room: 'owner-to-demo', text: '@阿演示 a3', from: '阿衡', at: new Date().toISOString() })
  await sleep(1800)
  assert.equal(calls.length, before + 1, '成功后的同 delivery 新尝试不再分发')
  rs = receipts().filter((r) => r.id === 'memo-D-a3')
  assert.equal(rs.length, 1)
  assert.equal(rs[0].ok, false)
  assert.equal(rs[0].reason, 'already-delivered')
  assert.equal(receipts().filter((r) => r.deliveryId === 'memo-D' && r.ok === true).length, 1, '仍然只有 1 条成功回执')
})
