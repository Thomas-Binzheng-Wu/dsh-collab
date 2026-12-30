import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-12-30：工作中暂存（work-state.json 由 AgentsFront 工作钩子写；本插件只读）
//   working → 不叫醒/不 dispatch，消息进 held.json；working→idle 只释放最早 1 条；过期/坏数据按未 working 投递。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-work-hold-'))
process.env.DSH_HOME = home
const dir = path.join(home, 'collab')
fs.mkdirSync(dir, { recursive: true })
const plugin = (await import('../lib/index.js')).default

const INBOX = path.join(dir, 'inbox.jsonl')
const MSGS = path.join(dir, 'messages.jsonl')
const ROOMS = path.join(dir, 'rooms.json')
const RECEIPTS = path.join(dir, 'inbox-receipts.jsonl')
const HELD = path.join(dir, 'held.json')
const WORK = path.join(dir, 'work-state.json')
fs.writeFileSync(INBOX, '')
fs.writeFileSync(MSGS, '')
fs.writeFileSync(ROOMS, JSON.stringify({ rooms: [] }))

const calls = []
const routes = new Map()
const ctx = {
  get: () => ({ requestRejection: () => undefined }),
  webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
  sessionController: { async prompt(a) { calls.push(a) } },
  effect: (fn) => fn(),
}
plugin.apply(ctx)

const req = (method, body, host = '127.0.0.1:1', url = '/') => ({
  method, url, headers: { host },
  async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) },
})
const res = () => ({ statusCode: 200, body: '', writeHead(s, h) { this.statusCode = s }, end(b) { this.body = b ?? '' } })
const call = async (route, method, body, search = '') => { const r = res(); await route.handler(req(method, body, '127.0.0.1:1', '/x' + search), r); return { status: r.statusCode, data: JSON.parse(r.body || '{}') } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const iso = (ms = Date.now()) => new Date(ms).toISOString()
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const writeJson = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2))
const readReceipts = () => { try { return fs.readFileSync(RECEIPTS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
function working(id, keys, expiresAtMs = Date.now() + 30 * 60 * 1000) {
  const now = Date.now()
  return { state: 'working', since: iso(now), updatedAt: iso(now), keys, label: 'test', leases: [{ id: 'lease-' + id, label: 'test', ttlMs: 30 * 60 * 1000, startedAt: iso(now), updatedAt: iso(now), expiresAt: iso(expiresAtMs) }] }
}
function idle(id, keys = []) { const now = iso(); return { state: 'idle', since: now, updatedAt: now, keys, leases: [] } }
const workDoc = (accounts) => ({ version: 1, updatedAt: iso(), accounts })
function resetAll() {
  calls.length = 0
  for (const p of [INBOX, RECEIPTS, HELD, WORK]) { try { fs.unlinkSync(p) } catch { } }
  fs.writeFileSync(INBOX, '')
  fs.writeFileSync(MSGS, '')
  writeJson(ROOMS, { rooms: [] })
}
const inboxEntry = (id, text, room = 'owner-to-alice', from = '主人', at = iso()) => ({ id, room, from, text, at })

test('私聊：working 时两条都暂存且不叫醒；idle 只释放最早一条，其余等下一次 working→idle；空闲直投', async () => {
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] }] })
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice']) }))
  const t0 = Date.now()
  fs.writeFileSync(INBOX, [inboxEntry('m1', '第一条', 'owner-to-alice', '主人', iso(t0)), inboxEntry('m2', '第二条', 'owner-to-alice', '主人', iso(t0 + 100))].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(calls.length, 0, 'working 时不能叫醒')
  assert.equal(fs.readFileSync(INBOX, 'utf8').trim(), '')
  let held = readJson(HELD)
  assert.equal(held.items.length, 2)
  assert.deepEqual(held.items.map((x) => x.text), ['第一条', '第二条'])
  assert.equal(held.items[0].account, 'alice'); assert.equal(held.items[0].scope, 'dm')
  let rec = readReceipts()
  for (const id of ['m1', 'm2']) {
    const last = rec.filter((r) => r.id === id).pop()
    assert.ok(last && last.reason === 'held' && last.ok === false, 'receipt held for ' + id)
  }

  // idle → 只释放最早第一条
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice']) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-alice')
  assert.match(calls[0].content[0].text, /第一条/)
  held = readJson(HELD)
  assert.deepEqual(held.items.map((x) => x.text), ['第二条'])
  rec = readReceipts()
  const lastM1 = rec.filter((r) => r.id === 'm1').pop()
  assert.ok(lastM1 && lastM1.ok === true, 'released message gets ok receipt')

  // 继续 idle：第二条不释放
  await sleep(1800)
  assert.equal(calls.length, 1, 'idle 状态不应继续释放')

  // 空闲时新消息直接投递
  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('m3', '空闲直投', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.match(calls[1].content[0].text, /空闲直投/)
  held = readJson(HELD)
  assert.deepEqual(held.items.map((x) => x.text), ['第二条'])

  // 再次进入 working 再结束 → 释放第二条
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice']) }))
  await sleep(1800)
  assert.equal(calls.length, 2, 'working 时已有暂存不释放')
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice']) }))
  await sleep(1800)
  assert.equal(calls.length, 3)
  assert.match(calls[2].content[0].text, /第二条/)
  held = readJson(HELD)
  assert.equal(held.items.length, 0)
})

test('群聊：working 成员被暂存、其他成员照常收到；@桥成员按 bridge:kind:target 暂存；只释放自己的第一条', async () => {
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'Bob', cwd: home },
    { kind: 'session', sessionId: 's-carol', label: 'Carol', alias: 'Carol', cwd: home },
    { kind: 'qwen', alias: '千问', label: '千问', target: 'primary' },
  ] }] })
  writeJson(WORK, workDoc({
    bob: working('bob', ['id:bob', 'session:s-bob']),
    qwen: working('qwen', ['id:qwen', 'bridge:qwen:primary']),
  }))
  let r = await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '大家好' })
  assert.equal(r.status, 200)
  assert.equal(calls.length, 1, '非工作成员 Carol 正常收到')
  assert.equal(calls[0].sessionId, 's-carol')
  assert.ok(r.data.results.some((x) => x.held === true && x.account === 'bob'), 'bob held result')
  let held = readJson(HELD)
  assert.equal(held.items.length, 1)
  assert.equal(held.items[0].scope, 'group'); assert.equal(held.items[0].account, 'bob'); assert.equal(held.items[0].text, '大家好')
  assert.equal(held.items[0].member.sessionId, 's-bob')

  r = await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '@千问 在吗' })
  assert.equal(calls.length, 1, '千问工作中不 dispatch 桥')
  assert.ok(r.data.results.some((x) => x.held === true && x.account === 'qwen'), 'qwen held result')
  held = readJson(HELD)
  assert.equal(held.items.length, 2)
  assert.ok(held.items.some((x) => x.account === 'qwen' && x.text === '@千问 在吗'))

  // bob 空闲、千问仍 working：只释放 bob 的最早一条；千问那条继续暂存
  writeJson(WORK, workDoc({
    bob: idle('bob', ['id:bob', 'session:s-bob']),
    qwen: working('qwen', ['id:qwen', 'bridge:qwen:primary']),
  }))
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sessionId, 's-bob')
  assert.match(calls[1].content[0].text, /大家好/)
  held = readJson(HELD)
  assert.equal(held.items.length, 1)
  assert.equal(held.items[0].account, 'qwen')
})

test('租约过期按未 working 处理并可释放旧暂存；坏 work-state 不扣消息，正常投递', async () => {
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] }] })
  // 已过期的 working 租约 + 持久化的 working 标记 + 一条暂存 → 应被视为 working→idle，释放最早一条
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], Date.now() - 1000) }))
  writeJson(HELD, { version: 1, working: { alice: true }, items: [{
    id: 'held-x', heldAt: iso(), at: iso(), account: 'alice', scope: 'dm', room: 'owner-to-alice', roomName: '私聊',
    from: '主人', text: '过期后释放', hops: 0, member: { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home },
    inbox: { id: 'hm1', room: 'owner-to-alice', from: '主人', text: '过期后释放', at: iso() },
  }] })
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /过期后释放/)
  assert.equal(readJson(HELD).items.length, 0)
  const rec = readReceipts().filter((r) => r.id === 'hm1').pop()
  assert.ok(rec && rec.ok === true)

  // 坏 work-state：按未 working 处理，直接投递
  fs.writeFileSync(WORK, '{not-json')
  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('m-bad-ws', '坏状态也直投', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.match(calls[1].content[0].text, /坏状态也直投/)
})
