import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-12-30：工作中暂存（白龙第二轮复核后重写）
//   work-state 与 AgentsFront 同口径校验；周期 cycle/区间 intervals；held 状态机 releasing/held/failed/unknown；
//   可恢复 inbox 批次；释放前核对目标；全局 held 去重。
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
const HELD_ERRORS = path.join(dir, 'held-errors.log')
const INBOX_PROGRESS = path.join(dir, 'inbox-progress.json')
const CHAIN = path.join(dir, 'chain.json')
fs.writeFileSync(INBOX, '')
fs.writeFileSync(MSGS, '')
fs.writeFileSync(ROOMS, JSON.stringify({ rooms: [] }))

const calls = []
let promptHook = null
const routes = new Map()
const disposers = []
const ctx = {
  get: () => ({ requestRejection: () => undefined }),
  webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
  sessionController: { async prompt(a) { if (promptHook) await promptHook(a); calls.push(a) } },
  effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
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
const heldItems = () => { try { return readJson(HELD).items } catch { return [] } }
const batchFiles = () => fs.readdirSync(dir).filter((f) => f.startsWith('inbox.jsonl.batch-'))

function working(id, keys, opts = {}) {
  const now = opts.startedAt ?? Date.now()
  const expiresAtMs = opts.expiresAtMs ?? (now + 30 * 60 * 1000)
  const cycle = opts.cycle ?? 1
  const label = opts.label ?? 'test'
  return {
    state: 'working', since: iso(now), updatedAt: iso(now), keys, label, cycle, intervals: opts.intervals ?? [],
    leases: [{ id: opts.leaseId ?? ('lease-' + id + '-' + cycle), label, ttlMs: 30 * 60 * 1000, startedAt: iso(now), updatedAt: iso(now), expiresAt: iso(expiresAtMs) }],
  }
}
function idle(id, keys = [], opts = {}) {
  const now = opts.at ?? Date.now()
  const cycle = opts.cycle ?? 1
  const start = opts.startedAt ?? (now - 1000)
  return { state: 'idle', since: iso(now), updatedAt: iso(now), keys, label: null, cycle, intervals: opts.intervals ?? [{ cycle, startedAt: iso(start), endedAt: iso(now) }], leases: [] }
}
const workDoc = (accounts) => ({ version: 1, updatedAt: iso(), accounts })
const heldDoc = (items, workingMap = {}, cycleSeen = {}) => ({ version: 1, updatedAt: iso(), working: workingMap, cycleSeen, items })
function heldItem(id, text, opts = {}) {
  const now = opts.at ?? iso()
  const room = opts.room ?? 'owner-to-alice'
  const account = opts.account ?? 'alice'
  const member = opts.member ?? { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }
  return {
    id, heldAt: opts.heldAt ?? now, at: now, account, scope: opts.scope ?? 'dm', room, roomName: opts.roomName ?? '私聊',
    from: opts.from ?? '主人', text, hops: 0, member,
    inbox: opts.inbox === null ? null : (opts.inbox ?? { id: opts.inboxId ?? ('in-' + id), room, from: opts.from ?? '主人', text, at: now }),
    status: opts.status ?? 'held', cycle: opts.cycle ?? 1,
  }
}
function resetAll() {
  calls.length = 0
  promptHook = null
  for (const f of batchFiles()) { try { fs.unlinkSync(path.join(dir, f)) } catch { } }
  for (const p of [INBOX, RECEIPTS, HELD, WORK, HELD_ERRORS, INBOX_PROGRESS, CHAIN]) { try { fs.unlinkSync(p) } catch { } }
  fs.writeFileSync(INBOX, '')
  fs.writeFileSync(MSGS, '')
  writeJson(ROOMS, { rooms: [] })
}
const inboxEntry = (id, text, room = 'owner-to-alice', from = '主人', at = iso(), extra = {}) => ({ id, room, from, text, at, ...extra })
const roomOwneralice = () => ({ rooms: [{ id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] }] })

test('私聊：working 时两条暂存；idle 只放最早一条，其余等下一次 working→idle；空闲直投', async () => {
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const startAt = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: startAt }) }))
  const t0 = Date.now()
  fs.writeFileSync(INBOX, [inboxEntry('m1', '第一条', 'owner-to-alice', '主人', iso(t0)), inboxEntry('m2', '第二条', 'owner-to-alice', '主人', iso(t0 + 100))].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(calls.length, 0, 'working 时不能叫醒')
  assert.equal(fs.readFileSync(INBOX, 'utf8').trim(), '')
  let held = readJson(HELD)
  assert.deepEqual(held.items.map((x) => x.text), ['第一条', '第二条'])
  assert.equal(held.items[0].status, 'held')
  assert.equal(held.cycleSeen.alice, 0)
  let rec = readReceipts()
  for (const id of ['m1', 'm2']) {
    const last = rec.filter((r) => r.id === id).pop()
    assert.ok(last && last.reason === 'held' && last.ok === false, 'receipt held for ' + id)
  }

  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: startAt, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /第一条/)
  held = readJson(HELD)
  assert.deepEqual(held.items.map((x) => x.text), ['第二条'])
  assert.equal(held.cycleSeen.alice, 1)
  assert.ok(readReceipts().filter((r) => r.id === 'm1').pop().ok === true)

  await sleep(1800)
  assert.equal(calls.length, 1, 'idle 不应继续释放')

  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('m3', '空闲直投', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.match(calls[1].content[0].text, /空闲直投/)

  const c2start = Date.now()
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: c2start }) }))
  await sleep(1800)
  assert.equal(calls.length, 2, 'working 时已有暂存不释放')
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: c2start, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 3)
  assert.match(calls[2].content[0].text, /第二条/)
  assert.equal(readJson(HELD).items.length, 0)
})

test('群聊：working 成员暂存、其他成员照常；@桥成员 bridge key 暂存；只释放自己的第一条', async () => {
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'Bob', cwd: home },
    { kind: 'session', sessionId: 's-carol', label: 'Carol', alias: 'Carol', cwd: home },
    { kind: 'qwen', alias: '千问', label: '千问', target: 'primary' },
  ] }] })
  const startAt = Date.now() - 100
  writeJson(WORK, workDoc({
    bob: working('bob', ['id:bob', 'session:s-bob'], { startedAt: startAt }),
    qwen: working('qwen', ['id:qwen', 'bridge:qwen:primary'], { startedAt: startAt }),
  }))
  let r = await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '大家好' })
  assert.equal(r.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-carol')
  assert.ok(r.data.results.some((x) => x.held === true && x.account === 'bob'))
  let held = readJson(HELD)
  assert.equal(held.items.length, 1)
  assert.equal(held.items[0].scope, 'group'); assert.equal(held.items[0].account, 'bob')
  assert.equal(held.items[0].member.sessionId, 's-bob')

  r = await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '@千问 在吗' })
  assert.equal(calls.length, 1)
  assert.ok(r.data.results.some((x) => x.held === true && x.account === 'qwen'))
  held = readJson(HELD)
  assert.equal(held.items.length, 2)

  writeJson(WORK, workDoc({
    bob: idle('bob', ['id:bob', 'session:s-bob'], { cycle: 1, startedAt: startAt, at: Date.now() }),
    qwen: working('qwen', ['id:qwen', 'bridge:qwen:primary'], { startedAt: startAt }),
  }))
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sessionId, 's-bob')
  held = readJson(HELD)
  assert.equal(held.items.length, 1)
  assert.equal(held.items[0].account, 'qwen')
})

test('租约过期释放旧暂存；坏 work-state 时新消息直投（不扣）；释放失败保留 failed 并在下一周期重试', async () => {
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: Date.now() - 5000, expiresAtMs: Date.now() - 1000 }) }))
  writeJson(HELD, heldDoc([heldItem('held-x', '过期后释放', { inboxId: 'hm1' })], { alice: true }, { alice: 0 }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /过期后释放/)
  assert.equal(readJson(HELD).items.length, 0)
  assert.ok(readReceipts().filter((r) => r.id === 'hm1').pop().ok === true)

  // 坏 work-state：新消息直投，不当作已观察到 idle
  fs.writeFileSync(WORK, '{bad-json')
  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('m-bad-ws', '坏状态也直投', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.match(calls[1].content[0].text, /坏状态也直投/)
  assert.equal(heldItems().length, 0)

  // 释放被 prompt 拒绝：保留 failed，不删；下一周期重试成功
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const s1 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: s1 }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('rf1', '会被拒绝的一次', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 1)
  promptHook = async () => { promptHook = null; throw new Error('prompt rejected') }
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: s1, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 0, 'prompt 拒绝不能算已投递')
  let held = heldItems()
  assert.equal(held.length, 1)
  assert.equal(held[0].status, 'failed')
  assert.match(held[0].error, /prompt rejected/)
  assert.notEqual(readReceipts().filter((r) => r.id === 'rf1').pop().ok, true)
  // 下一周期重试
  const s2 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: s2 }) }))
  await sleep(1800)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: s2, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.equal(heldItems().length, 0)
})

test('释放前核对目标：私聊目标换成 Bob 时保留并告警不强投；群聊同 session 改 alias 不丢；成功才清', async () => {
  // 私聊目标被换掉
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const s1 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: s1 }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('dm1', '给 Alice 的旧私聊', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1)
  // 目标换成 Bob（Bob 正在 working 也不该收到 Alice 的旧私聊）
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] }] })
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: s1, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 0, '目标变化不能投给新成员')
  let held = heldItems()
  assert.equal(held.length, 1)
  assert.equal(held[0].status, 'held')
  assert.match(held[0].warning, /目标已变化/)
  assert.equal(readJson(HELD).cycleSeen.alice, 1)

  // 目标恢复正常 → 下一周期释放成功
  writeJson(ROOMS, roomOwneralice())
  const s2 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: s2 }) }))
  await sleep(1800)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: s2, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-alice')
  assert.equal(heldItems().length, 0)

  // 群聊同一 session 只改 alias：按 sessionId 仍找到目标并释放
  resetAll()
  const g0 = Date.now() - 100
  writeJson(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'Bob', cwd: home }] }] })
  writeJson(WORK, workDoc({ bob: working('bob', ['id:bob', 'session:s-bob'], { startedAt: g0 }) }))
  await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '@Bob 你好' })
  assert.equal(heldItems().length, 1)
  writeJson(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bobby', alias: 'Bobby', cwd: home }] }] })
  writeJson(WORK, workDoc({ bob: idle('bob', ['id:bob', 'session:s-bob'], { cycle: 1, startedAt: g0, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-bob')
  assert.equal(heldItems().length, 0)

  // unknown 的暂存不自动重投
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: Date.now() - 100, at: Date.now() }) }))
  writeJson(HELD, heldDoc([heldItem('hu', '未知状态不重投', { status: 'unknown', inboxId: 'hu1' })], { alice: false }, { alice: 0 }))
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 1)
  assert.equal(readJson(HELD).cycleSeen.alice, 1)
})

test('可恢复批次：写 held.json 失败时已投其他成员、失败行留在 batch 并可恢复；坏 held（v2）拒写保原件并告警', async () => {
  // 写 held 失败（模拟 rename 失败）
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] })
  const t0 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: t0 }) }))
  fs.writeFileSync(INBOX, [inboxEntry('b1', '给工作中的 Alice', 'owner-to-alice', '主人', iso()), inboxEntry('b2', '给空闲的 Bob', 'owner-to-bob', '主人', iso())].map((x) => JSON.stringify(x)).join('\n') + '\n')
  const origRename = fs.renameSync
  let failTarget = HELD
  fs.renameSync = function (src, dst) { if (String(dst) === failTarget) throw new Error('simulated held rename failure'); return origRename.apply(fs, arguments) }
  try {
    await sleep(1800)
    assert.equal(calls.length, 1, '第 2 条（其他成员）应先投出去')
    assert.equal(calls[0].sessionId, 's-bob')
    assert.equal(fs.readFileSync(INBOX, 'utf8').trim(), '')
    const batches = batchFiles()
    assert.equal(batches.length, 1, '失败的第 1 条留在可恢复 batch')
    assert.match(fs.readFileSync(path.join(dir, batches[0]), 'utf8'), /给工作中的 Alice/)
    assert.equal(fs.existsSync(HELD), false, 'held 未被写成半截/空队列')
    assert.ok(fs.existsSync(HELD_ERRORS) && /held\.json|rename/i.test(fs.readFileSync(HELD_ERRORS, 'utf8')))
  } finally { fs.renameSync = origRename }
  // 恢复后：batch 里的第 1 条在 Alice 工作时暂存，idle 时释放
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: t0, at: Date.now() - 1500 }) }))
  await sleep(1800) // 处理 batch → 到达时间在区间内 → held
  await sleep(1800) // release
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sessionId, 's-alice')
  assert.equal(batchFiles().length, 0)
  assert.equal(heldItems().length, 0)

  // 旧版本 held.json（version 2）：拒写保原件 + 告警 + batch 保留
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice']) }))
  const oldRaw = JSON.stringify({ version: 2, working: {}, cycleSeen: {}, items: [{ id: 'old-1', account: 'alice', text: '旧队列里的消息' }] }, null, 2) + '\n'
  fs.writeFileSync(HELD, oldRaw)
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('bv1', '新消息不能覆盖旧队列', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(fs.readFileSync(HELD, 'utf8'), oldRaw, '坏/旧 held.json 必须原样保留')
  assert.equal(calls.length, 0)
  const batches = batchFiles()
  assert.equal(batches.length, 1, '新消息保留在 batch')
  assert.match(fs.readFileSync(path.join(dir, batches[0]), 'utf8'), /新消息不能覆盖旧队列/)
  assert.match(fs.readFileSync(HELD_ERRORS, 'utf8'), /held\.json/)
})

test('全局 held 核对：同 deliveryId 的重试消息不再直投（即使当前不在 working）', async () => {
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice']) }))
  writeJson(HELD, heldDoc([
    heldItem('a1', '原始尝试（暂存中）', { inboxId: 'a1', inbox: { id: 'a1', deliveryId: 'did-1', room: 'owner-to-alice', from: '主人', text: '原始尝试（暂存中）', at: iso() } }),
  ], { alice: true }, { alice: 0 }))
  // memo 重试：新 attempt id a2，但同 deliveryId did-1，且此时 work-state 仍 working（也不该直投）
  fs.writeFileSync(INBOX, JSON.stringify({ id: 'a2', deliveryId: 'did-1', room: 'owner-to-alice', from: '主人', text: '重试消息', at: iso() }) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.equal(fs.readFileSync(INBOX, 'utf8').trim(), '')
  assert.equal(batchFiles().length, 0, '重复行被解决并移出 batch')
  assert.equal(heldItems().length, 1, '仍然只有原始暂存项')
  const last = readReceipts().filter((r) => r.id === 'a2').pop()
  assert.ok(last && last.reason === 'held')
})

test('短工作周期：周期/到达区间持久化，不依赖轮询采样；跨 await 逐目标重查；无效 lease.id 不暂存；坏一轮不误释放', async () => {
  // A) 两条暂存首次 idle 放 1 后，在下两次轮询间完整 start/end → 第 2 条要放出
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const t1 = Date.now() - 2000
  writeJson(HELD, heldDoc([
    heldItem('h1', '第一条', { at: iso(t1), heldAt: iso(t1), inboxId: 'in1' }),
    heldItem('h2', '第二条', { at: iso(t1 + 100), heldAt: iso(t1 + 100), inboxId: 'in2' }),
  ], { alice: true }, { alice: 0 }))
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: t1 - 1000, at: Date.now() - 1000 }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /第一条/)
  assert.equal(heldItems().length, 1)
  // 两次轮询之间完整 start/end（cycle 2），不经过插件采样
  const t2 = Date.now()
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: t2, intervals: [{ cycle: 1, startedAt: iso(t1 - 1000), endedAt: iso(Date.now() - 1000) }] }) }))
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: t2, at: t2 + 50, intervals: [{ cycle: 1, startedAt: iso(t1 - 1000), endedAt: iso(Date.now() - 1000) }, { cycle: 2, startedAt: iso(t2), endedAt: iso(t2 + 50) }] }) }))
  await sleep(1800)
  assert.equal(calls.length, 2, '短周期也要释放第 2 条')
  assert.match(calls[1].content[0].text, /第二条/)

  // B) start、写 inbox 两条、end 都在同一轮询间隔内：下个 tick 按到达区间暂存，只放 1 条
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const a0 = Date.now() - 3000, a1 = Date.now() - 2200
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, intervals: [{ cycle: 1, startedAt: iso(a0), endedAt: iso(a1) }], startedAt: a0, at: a1 }) }))
  fs.writeFileSync(INBOX, [inboxEntry('q1', '周期内第一条', 'owner-to-alice', '主人', iso(a0 + 100)), inboxEntry('q2', '周期内第二条', 'owner-to-alice', '主人', iso(a0 + 200))].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(3700)
  assert.equal(calls.length, 1, '周期内两条只放最早一条')
  assert.match(calls[0].content[0].text, /周期内第一条/)
  assert.equal(heldItems().length, 1)
  assert.match(heldItems()[0].text, /周期内第二条/)

  // C) dispatch 逐目标重查：Bob 的 prompt await 期间 Alice start → Alice 不应收到 prompt
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'Bob', cwd: home },
    { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'Alice', cwd: home },
  ] }] })
  promptHook = async (a) => { if (a.sessionId === 's-bob') { await sleep(120); writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice']) })) } }
  await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '跨 await 的群发' })
  promptHook = null
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-bob')
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].account, 'alice')

  // D) 删 lease.id：与前端同口径无效 → 新消息直投，不暂存
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const badRec = working('alice', ['id:alice', 'session:s-alice'])
  delete badRec.leases[0].id
  writeJson(WORK, workDoc({ alice: badRec }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('badlease', '无效租约直投', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /无效租约直投/)
  assert.equal(heldItems().length, 0)

  // E) work-state 坏一轮不释放旧队列；恢复后 working→idle 只放 1 条
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const s0 = Date.now() - 100
  const wdoc = workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: s0 }) })
  writeJson(WORK, wdoc)
  fs.writeFileSync(INBOX, [inboxEntry('w1', '坏状态前第一条', 'owner-to-alice', '主人', iso()), inboxEntry('w2', '坏状态前第二条', 'owner-to-alice', '主人', iso())].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 2)
  fs.writeFileSync(WORK, '{bad-json')
  await sleep(1800)
  assert.equal(calls.length, 0, '坏 work-state 不能当 idle')
  assert.equal(heldItems().length, 2)
  writeJson(WORK, wdoc) // 仍是工作中
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 2)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: s0, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1, '恢复后只放一条')
  assert.equal(heldItems().length, 1)
})

test('入队固定预期身份：私聊目标变更/Codex 线程变更保留告警；sc.create await 期间 start 也暂存', async () => {
  // 1) 写 inbox（发送方 expected 固定 Alice）后、首个 tick 前把唯一成员换成 Bob
  resetAll()
  const s0 = Date.now() - 100
  writeJson(ROOMS, roomOwneralice())
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: s0 }) }))
  const aliceMember = { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('dmE1', '固定预期私聊', 'owner-to-alice', '主人', iso(), { expected: { room: 'owner-to-alice', account: 'alice', member: aliceMember } })) + '\n')
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] }] })
  writeJson(WORK, workDoc({
    alice: working('alice', ['id:alice', 'session:s-alice'], { startedAt: s0 }),
    bob: working('bob', ['id:bob', 'session:s-bob'], { startedAt: s0 }),
  }))
  await sleep(1800)
  let held = heldItems()
  assert.equal(held.length, 1)
  assert.equal(held[0].expected.member.sessionId, 's-alice', '发送入队时固定预期身份')
  assert.equal(calls.length, 0)
  // Alice end，Bob 仍 working：释放必须 blocked（保留告警，不强投 Bob）
  writeJson(WORK, workDoc({
    alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: s0, at: Date.now() }),
    bob: working('bob', ['id:bob', 'session:s-bob'], { startedAt: s0 }),
  }))
  await sleep(1800)
  held = heldItems()
  assert.equal(held.length, 1, '目标变化不能删条也不能投')
  assert.equal(held[0].status, 'held')
  assert.match(held[0].warning, /目标已变化/)
  assert.equal(calls.length, 0)

  // 2) Codex 私聊：暂存时 T1，释放前只把 codex.json primary.threadId 改为 T2
  resetAll()
  const THREAD1 = '11111111-2222-4333-8444-555555555551'
  const THREAD2 = '11111111-2222-4333-8444-555555555552'
  const codexCfg = (tid) => JSON.stringify({ enabled: true, targets: { primary: { threadId: tid, exe: process.execPath } }, allowAgents: false, agentCooldownMs: 0, timeoutMs: 15000, maxChars: 8000 })
  fs.writeFileSync(path.join(dir, 'codex.json'), codexCfg(THREAD1))
  const c0 = Date.now() - 100
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-codex', name: '私聊', members: [{ kind: 'codex', alias: 'Coder', label: 'Coder', target: 'primary' }] }] })
  writeJson(WORK, workDoc({ codex: working('codex', ['id:codex', 'bridge:codex:primary'], { startedAt: c0 }) }))
  const codexMember = { kind: 'codex', alias: 'Coder', label: 'Coder', target: 'primary', threadId: THREAD1 }
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('dmC1', '固定线程私聊', 'owner-to-codex', '主人', iso(), { expected: { room: 'owner-to-codex', account: 'codex', member: codexMember } })) + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].expected.member.threadId, THREAD1)
  fs.writeFileSync(path.join(dir, 'codex.json'), codexCfg(THREAD2))
  writeJson(WORK, workDoc({ codex: idle('codex', ['id:codex', 'bridge:codex:primary'], { cycle: 1, startedAt: c0, at: Date.now() }) }))
  await sleep(1800)
  held = heldItems()
  assert.equal(held.length, 1, '线程变了不能投')
  assert.equal(held[0].status, 'held')
  assert.match(held[0].warning, /线程已变化/)
  assert.equal(calls.length, 0)

  // 3) sc.create 的 await 期间对方 start working → 实际发放前再查，暂存而不是 prompt
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [{ kind: 'session', sessionId: 's-slow', label: 'Slow', alias: 'Slow', cwd: home }] }] })
  let releaseCreate = null
  let createEntered = null
  const createStarted = new Promise((resolve) => { createEntered = resolve })
  ctx.sessionController.create = async () => { createEntered(); await new Promise((r) => { releaseCreate = r }) }
  const sent = call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '@Slow 在吗', from: '主人' })
  await createStarted
  const w0 = Date.now() - 50
  writeJson(WORK, workDoc({ slow: working('slow', ['id:slow', 'session:s-slow'], { startedAt: w0 }) }))
  releaseCreate()
  await sent
  assert.equal(calls.length, 0, 'await 期间进入 working 不能 prompt')
  held = heldItems()
  assert.equal(held.length, 1)
  assert.equal(held[0].account, 'slow')
  assert.equal(held[0].scope, 'group')
  delete ctx.sessionController.create
  writeJson(WORK, workDoc({ slow: idle('slow', ['id:slow', 'session:s-slow'], { cycle: 1, startedAt: w0, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-slow')
  assert.equal(heldItems().length, 0)
})

test('周期额度：空轮不借、两次 start 前未取件可逐轮释放、同周期乱序按到达时间先放旧条', async () => {
  // 1) 第1轮放完；第2轮空；第3轮2条 → 只放1条
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const a0 = Date.now() - 100
  let intervals = []
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0 }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('cq1', '第一轮', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0, intervals: [{ cycle: 1, startedAt: iso(a0), endedAt: iso() }] }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /第一轮/)
  // 第2轮无消息
  const a2 = Date.now() - 50
  intervals = [{ cycle: 1, startedAt: iso(a0), endedAt: iso(a2) }]
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: a2, intervals }) }))
  await sleep(1800)
  const a2e = Date.now() - 20
  intervals = [{ cycle: 1, startedAt: iso(a0), endedAt: iso(a2) }, { cycle: 2, startedAt: iso(a2), endedAt: iso(a2e) }]
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 2, at: Date.now(), intervals }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  // 第3轮两条
  const a3 = Date.now() - 50
  intervals.push({ cycle: 2, startedAt: iso(a2), endedAt: iso(a2e) })
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 3, startedAt: a3, intervals }) }))
  const tA = Date.now()
  fs.writeFileSync(INBOX, [inboxEntry('cq2', '第三轮甲', 'owner-to-alice', '主人', iso(tA)), inboxEntry('cq3', '第三轮乙', 'owner-to-alice', '主人', iso(tA + 100))].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 2)
  assert.ok(heldItems().every((x) => x.cycle === 3))
  intervals.push({ cycle: 3, startedAt: iso(a3), endedAt: iso() })
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 3, at: Date.now(), intervals }) }))
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.match(calls[1].content[0].text, /第三轮甲/)
  assert.equal(heldItems().length, 1)
  await sleep(1800)
  assert.equal(calls.length, 2, '空轮额度不能借给第3轮的第二条')

  // 2) 首次轮询前连续两次 start→各一条→end：两条应各用各的周期逐轮释放
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const m1s = Date.now() - 5000, m1e = m1s + 200, m2s = m1e + 200, m2e = Date.now() - 300
  const idleCycle = (cycle, ivs) => ({ state: 'idle', since: iso(m2e), updatedAt: iso(m2e), keys: ['id:alice', 'session:s-alice'], label: null, cycle, intervals: ivs, leases: [] })
  writeJson(WORK, workDoc({ alice: idleCycle(2, [{ cycle: 1, startedAt: iso(m1s), endedAt: iso(m1e) }, { cycle: 2, startedAt: iso(m2s), endedAt: iso(m2e) }]) }))
  writeJson(HELD, heldDoc([
    heldItem('p1', '第一周期', { cycle: 1, at: iso(m1s + 100), inboxId: 'pi1' }),
    heldItem('p2', '第二周期', { cycle: 2, at: iso(m2s + 100), inboxId: 'pi2' }),
  ], { alice: false }, { alice: 0 }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /第一周期/)
  assert.equal(readJson(HELD).cycleSeen.alice, 1)
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.match(calls[1].content[0].text, /第二周期/)
  assert.equal(readJson(HELD).cycleSeen.alice, 2)
  assert.equal(heldItems().length, 0)
  await sleep(1800)
  assert.equal(calls.length, 2)

  // 3) 到达前的空轮不能借：第3轮才到两条（周期1、2为空）→ 只能放1条
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const e1 = Date.now() - 8000, e2 = e1 + 200, e3 = e2 + 200, e4 = Date.now() - 300
  writeJson(WORK, workDoc({ alice: idleCycle(3, [
    { cycle: 1, startedAt: iso(e1), endedAt: iso(e2) },
    { cycle: 2, startedAt: iso(e2), endedAt: iso(e3) },
    { cycle: 3, startedAt: iso(e3), endedAt: iso(e4) },
  ]) }))
  writeJson(HELD, heldDoc([
    heldItem('p3', '第三周期甲', { cycle: 3, at: iso(e3 + 100), inboxId: 'pi3' }),
    heldItem('p4', '第三周期乙', { cycle: 3, at: iso(e3 + 200), inboxId: 'pi4' }),
  ], { alice: false }, { alice: 0 }))
  await sleep(1800)
  assert.equal(calls.length, 1, '周期1/2为空，不能借给周期3的消息')
  assert.equal(readJson(HELD).cycleSeen.alice, 3)
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.equal(heldItems().length, 1)

  // 4) 同一短周期 inbox 乱序写入（at 新→旧）：释放应按到达时间先放旧条
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const w0 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: w0 }) }))
  const tNew = Date.now(), tOld = tNew - 300
  fs.writeFileSync(INBOX, [
    inboxEntry('o-new', '较新', 'owner-to-alice', '主人', iso(tNew)),
    inboxEntry('o-old', '较旧', 'owner-to-alice', '主人', iso(tOld)),
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 2)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: w0, intervals: [{ cycle: 1, startedAt: iso(w0), endedAt: iso() }] }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /较旧/)
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].text, '较新')
})

test('TTL：过期未 end 时区间内到达仍暂存；过期后到达的消息直投（按最后到期封存区间）', async () => {
  const waitFor = async (fn, timeout = 8000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (fn()) return true; await sleep(25) } return false }
  // 1) 租约 1s；+200/300ms 到两条；首个 tick 在过期后、未 end → 两条都暂存，随后只放最早一条
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const st = Date.now() - 20
  const exp = st + 1000
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: st, expiresAtMs: exp }) }))
  fs.writeFileSync(INBOX, [inboxEntry('t1', '到期前第一条', 'owner-to-alice', '主人', iso(st + 200)), inboxEntry('t2', '到期前第二条', 'owner-to-alice', '主人', iso(st + 300))].map((x) => JSON.stringify(x)).join('\n') + '\n')
  // 用回执证明两条都确实进入暂存队列（不是被直投）
  assert.ok(await waitFor(() => {
    const rs = readReceipts().filter((r) => r.id === 't1' || r.id === 't2')
    return rs.some((r) => r.id === 't1' && r.reason === 'held') && rs.some((r) => r.id === 't2' && r.reason === 'held')
  }), '过期未 end 时两条都应进入暂存队列，不能直投')
  // 过期视为 working→idle：下一次释放只放最早一条，另一条留到下一周期
  assert.ok(await waitFor(() => calls.length >= 1), '过期后空闲轮应释放最早一条')
  await sleep(200)
  assert.equal(calls.length, 1, '只放最早一条（不能两条都直投）')
  assert.match(calls[0].content[0].text, /到期前第一条/)
  const heldAfter = heldItems()
  assert.equal(heldAfter.length, 1)
  assert.equal(heldAfter[0].text, '到期前第二条')
  assert.equal(heldAfter[0].cycle, 1)
  assert.equal(readJson(HELD).cycleSeen.alice, 1)

  // 2) +1.2/1.3s 过期后到、+2s 才 end：区间按最后到期封存 → 两条直投
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const st2 = Date.now() - 1500
  const exp2 = st2 + 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: exp2 + 1000, intervals: [{ cycle: 1, startedAt: iso(st2), endedAt: iso(exp2) }] }) }))
  fs.writeFileSync(INBOX, [inboxEntry('t3', '过期后第一条', 'owner-to-alice', '主人', iso(st2 + 1200)), inboxEntry('t4', '过期后第二条', 'owner-to-alice', '主人', iso(st2 + 1300))].map((x) => JSON.stringify(x)).join('\n') + '\n')
  assert.ok(await waitFor(() => calls.length >= 2), '过期后到达的两条应直投')
  assert.equal(calls.length, 2)
  assert.equal(heldItems().length, 0)
})

test('升级迁移：旧 work-state/held（无 cycle/cycleSeen）无损读取并释放；按账号校验', async () => {
  // 1) 旧格式（1274f03/9579259）work-state + held
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const st = Date.now() - 5000
  const exp = Date.now() + 600000
  const legacyWork = { state: 'working', since: iso(st), updatedAt: iso(st), keys: ['id:alice', 'session:s-alice'], label: '旧任务', leases: [{ id: 'hook-old-1', label: '旧任务', ttlMs: 1800000, startedAt: iso(st), updatedAt: iso(st), expiresAt: iso(exp) }] }
  writeJson(WORK, workDoc({ alice: legacyWork }))
  const mkOld = (id, text, at) => ({
    id, heldAt: iso(), at: iso(at), account: 'alice', scope: 'dm', room: 'owner-to-alice', roomName: '私聊', from: '主人', text, hops: 0,
    member: { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home },
    inbox: { id: 'old-' + id, room: 'owner-to-alice', from: '主人', text, at: iso(at) },
  })
  writeJson(HELD, { version: 1, updatedAt: iso(), working: { alice: true }, items: [mkOld('old1', '旧暂存一', st + 1000), mkOld('old2', '旧暂存二', st + 2000)] })
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('n1', '升级后新消息', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  let h = readJson(HELD)
  assert.equal(h.items.length, 3)
  assert.equal(h.items.find((x) => x.inbox.id === 'n1').cycle, 1)
  // 升级后的 AgentsFront end：idle cycle1（旧区间按周期封存）
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, intervals: [{ cycle: 1, startedAt: iso(st), endedAt: iso() }] }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /旧暂存一/)
  h = readJson(HELD)
  assert.equal(h.items.length, 2)
  assert.equal(h.cycleSeen.alice, 1)
  assert.ok(Number.isSafeInteger(h.items[0].cycle))
  assert.equal(h.items[0].status, 'held')
  await sleep(1800)
  assert.equal(calls.length, 1, '旧暂存也要等下一次 working→idle')

  // 2) 按账号：Bob 记录坏（缺 lease.id）→ Bob 消息直投、Alice 仍暂存/释放
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] })
  const badBob = working('bob', ['id:bob', 'session:s-bob'], { cycle: 1, startedAt: Date.now() - 100 })
  delete badBob.leases[0].id
  const wa = Date.now() - 100
  writeJson(WORK, workDoc({
    alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: wa }),
    bob: badBob,
  }))
  fs.writeFileSync(INBOX, [inboxEntry('pa', '给Alice', 'owner-to-alice', '主人', iso()), inboxEntry('pb', '给Bob', 'owner-to-bob', '主人', iso())].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's-bob')
  h = readJson(HELD)
  assert.deepEqual(h.items.map((x) => x.inbox.id), ['pa'])
  assert.equal(h.items[0].account, 'alice')
  // Alice idle → 正常释放，Bob 坏记录不影响
  writeJson(WORK, workDoc({
    alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: wa, at: Date.now() }),
    bob: badBob,
  }))
  await sleep(1800)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sessionId, 's-alice')
  assert.equal(heldItems().length, 0)
})


test('空闲直投校验 expected：换成员/换线程/未固定会话被改都保留告警，不投新目标；释放核对四者房间', async () => {
  // A) 空闲 dm-to：发送方 expected 固定 Alice，首 tick 前成员换成 Bob → 不 prompt Bob，保留告警
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const aMember = { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('de-a1', '空闲直投预期校验', 'owner-to-alice', '主人', iso(), { expected: { room: 'owner-to-alice', account: 'alice', member: aMember } })) + '\n')
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] }] })
  await sleep(1800)
  assert.equal(calls.length, 0, '空闲直投目标变了不能 prompt 新成员')
  let h = heldItems()
  assert.equal(h.length, 1)
  assert.equal(h[0].account, 'alice')
  assert.equal(h[0].expected.member.sessionId, 's-alice')
  assert.match(h[0].warning, /目标已变化/)

  // B) Qwen 未固定会话（expected.sessionId 显式 null）在首 tick 前被固定成 other → 不补值、不投 other
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-qwen', name: '私聊', members: [{ kind: 'qwen', alias: '千问', label: '千问', target: 'primary' }] }] })
  fs.writeFileSync(path.join(dir, 'qwen.json'), JSON.stringify({ enabled: true, targets: { primary: { sessionId: 'other' } } }))
  const qm = { kind: 'qwen', alias: '千问', label: '千问', target: 'primary', sessionId: null }
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('de-q1', '未固定会话', 'owner-to-qwen', '主人', iso(), { expected: { room: 'owner-to-qwen', account: 'qwen', member: qm } })) + '\n')
  await sleep(1800)
  h = heldItems()
  assert.equal(h.length, 1)
  assert.equal(h[0].expected.member.sessionId, null, '显式 null 不能被补成当前配置值')
  assert.match(h[0].warning, /会话已变化/)
  assert.equal(calls.length, 0)
  try { fs.unlinkSync(path.join(dir, 'qwen.json')) } catch { }

  // C) Codex 空闲直投：expected T1，首 tick 前 primary 改 T2 → 不调用 runner，保留告警
  resetAll()
  const TH1 = '11111111-2222-4333-8444-555555555561'
  const TH2 = '11111111-2222-4333-8444-555555555562'
  fs.writeFileSync(path.join(dir, 'codex.json'), JSON.stringify({ enabled: true, targets: { primary: { threadId: TH2, exe: process.execPath } }, allowAgents: false, agentCooldownMs: 0, timeoutMs: 15000, maxChars: 8000 }))
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-codex', name: '私聊', members: [{ kind: 'codex', alias: 'Coder', label: 'Coder', target: 'primary' }] }] })
  const cm = { kind: 'codex', alias: 'Coder', label: 'Coder', target: 'primary', threadId: TH1 }
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('de-c1', '旧线程空闲直投', 'owner-to-codex', '主人', iso(), { expected: { room: 'owner-to-codex', account: 'codex', member: cm } })) + '\n')
  await sleep(1800)
  h = heldItems()
  assert.equal(h.length, 1)
  assert.equal(h[0].expected.member.threadId, TH1)
  assert.match(h[0].warning, /线程已变化/)
  assert.equal(calls.length, 0)

  // D) 释放核对 expected.room / item.room / inbox.room / room.id 四者
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: Date.now() - 3000, at: Date.now() - 1000 }) }))
  const hq = heldItem('hq1', '房间四者不一致', { at: iso(Date.now() - 500), inboxId: 'hq-in1', cycle: 1 })
  hq.expected = { room: 'owner-to-bob', account: 'alice', member: hq.member }
  writeJson(HELD, heldDoc([hq], { alice: false }, { alice: 0 }))
  await sleep(1800)
  assert.equal(calls.length, 0)
  const after = heldItems()[0]
  assert.equal(after.status, 'held')
  assert.match(after.warning, /房间/)
})

test('忙碌门禁：取件前 start 仍暂存；释放 sc.create await 期间再 start 不 prompt 且保留原条', async () => {
  // A) 空闲消息（at 早于 since）在取件前 start → 仍按当前 working 暂存
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('bg-s1', '取件前开始工作-会话', 'owner-to-alice', '主人', iso(Date.now() - 20))) + '\n')
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].cycle, 1)
  // B) Codex：空闲消息在取件前 start → 暂存，不调用 mock runner
  const bridge = await import('../lib/codex-bridge.mjs')
  const codexCalls = []
  bridge.setCodexRunner(async () => { codexCalls.push(1); return { stdout: 'Queued message aaaaaaaa-1111-4111-8111-111111111111 for thread 11111111-2222-4333-8444-555555555561' } })
  resetAll()
  const TH = '11111111-2222-4333-8444-555555555561'
  fs.writeFileSync(path.join(dir, 'codex.json'), JSON.stringify({ enabled: true, targets: { primary: { threadId: TH, exe: process.execPath } }, allowAgents: false, agentCooldownMs: 0, timeoutMs: 15000, maxChars: 8000 }))
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-codex', name: '私聊', members: [{ kind: 'codex', alias: 'Coder', label: 'Coder', target: 'primary' }] }] })
  const cm = { kind: 'codex', alias: 'Coder', label: 'Coder', target: 'primary', threadId: TH }
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('bg-c1', '取件前开始工作-Codex', 'owner-to-codex', '主人', iso(Date.now() - 20), { expected: { room: 'owner-to-codex', account: 'codex', member: cm } })) + '\n')
  writeJson(WORK, workDoc({ codex: working('codex', ['id:codex', 'bridge:codex:primary'], { cycle: 1, startedAt: Date.now() }) }))
  await sleep(1800)
  assert.equal(codexCalls.length, 0, 'working 时不能调用 codex runner')
  assert.equal(heldItems().length, 1)
  // C) 暂存 DM 释放：sc.create await 期间再 start → force 也复查，不 prompt，保留原条
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const r0 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: r0 }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('bg-r1', '释放中途开始工作', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: r0, at: Date.now() }) }))
  let createEntered = null, leaveCreate = null
  const createHit = new Promise((r) => { createEntered = r })
  ctx.sessionController.create = async () => { createEntered(); await new Promise((r) => { leaveCreate = r }) }
  await Promise.race([createHit, sleep(4000).then(() => { throw new Error('release did not call sc.create') })])
  const w2 = Date.now() - 10
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: w2 }) }))
  leaveCreate()
  await sleep(500)
  assert.equal(calls.length, 0, '释放中再 start 不能 prompt')
  assert.equal(heldItems().length, 1, '原暂存条要保留')
  assert.equal(heldItems()[0].status, 'held')
  assert.equal(heldItems()[0].text, '释放中途开始工作')
  delete ctx.sessionController.create
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 2, startedAt: w2, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /释放中途开始工作/)
  assert.equal(heldItems().length, 0)
})

test('批次读写失败：读失败保留重试；移出 unlink 失败保留处理中标记不重投；tmp 批次不处理', async () => {
  // A) 读批次 EBUSY 一次：保留文件，下一轮投递
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const endA = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: endA - 1000, at: endA }) }))
  const batchName = 'inbox.jsonl.batch-readfail'
  fs.writeFileSync(path.join(dir, batchName), JSON.stringify(inboxEntry('br1', '批次读取失败要重试', 'owner-to-alice', '主人', iso())) + '\n')
  const origRead = fs.readFileSync
  let readBoomCount = 0
  fs.readFileSync = function (p, ...rest) {
    if (typeof p === 'string' && p.endsWith(batchName)) { readBoomCount++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRead.call(fs, p, ...rest)
  }
  try { await sleep(2200) } finally { fs.readFileSync = origRead }
  assert.ok(readBoomCount >= 1, '模拟读取失败必须发生')
  assert.ok(fs.existsSync(path.join(dir, batchName)), '读取失败的批次必须保留')
  assert.equal(calls.length, 0)
  assert.match(fs.readFileSync(HELD_ERRORS, 'utf8'), /inbox-batch-read/)
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /批次读取失败要重试/)
  assert.equal(batchFiles().length, 0)

  // B) prompt 拒绝 + batch unlink EBUSY 一次：保留 active，下一轮判 interrupted 不重投
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const endB = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: endB - 1000, at: endB }) }))
  let promptAttempts = 0
  promptHook = async (a) => { if (String(a.content && a.content[0] && a.content[0].text || '').includes('unlink 失败')) { promptAttempts++; throw new Error('模拟 prompt 拒绝') } }
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('bu1', 'unlink 失败', 'owner-to-alice', '主人', iso())) + '\n')
  const origUnlink = fs.unlinkSync
  let unlinkBoomCount = 0
  fs.unlinkSync = function (p, ...rest) {
    if (typeof p === 'string' && p.includes('inbox.jsonl.batch-') && !p.includes('.tmp-')) { unlinkBoomCount++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origUnlink.call(fs, p, ...rest)
  }
  const deadline = Date.now() + 5000
  try {
    while (unlinkBoomCount === 0 && Date.now() < deadline) await sleep(50)
  } finally { fs.unlinkSync = origUnlink }
  assert.ok(unlinkBoomCount >= 1, '模拟 unlink 失败必须发生')
  assert.equal(promptAttempts, 1, '第一轮只尝试一次 prompt')
  assert.equal(batchFiles().length, 1, '移出失败批次保留')
  const prog1 = readJson(INBOX_PROGRESS)
  assert.equal(Object.keys(prog1.active).length, 1, '处理中标记必须保留')
  promptHook = null
  await sleep(1800)
  assert.equal(promptAttempts, 1, '下一轮不能再次 prompt')
  assert.equal(calls.length, 0)
  assert.equal(batchFiles().length, 0)
  assert.equal(Object.keys(readJson(INBOX_PROGRESS).active).length, 0)
  const rs = readReceipts().filter((r) => r.id === 'bu1')
  assert.ok(rs.some((r) => r.unknown === true && r.reason === 'interrupted'), '移出失败后按中断记 unknown')
  assert.match(fs.readFileSync(HELD_ERRORS, 'utf8'), /batch-unlink/)

  // C) batch-*.tmp-* 不处理
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const endC = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: endC - 1000, at: endC }) }))
  const tmpBatch = path.join(dir, 'inbox.jsonl.batch-zz.tmp-manual')
  fs.writeFileSync(tmpBatch, JSON.stringify(inboxEntry('bt1', '临时批次不应处理', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.ok(fs.existsSync(tmpBatch), 'tmp 批次不处理也不删')
})

test('旧版已释放过的 idle 升级：不再重复释放旧条；新周期仍正常释放', async () => {
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const oldStart = Date.now() - 5000, oldEnd = Date.now() - 3000
  writeJson(WORK, workDoc({ alice: { state: 'idle', since: iso(oldEnd), updatedAt: iso(oldEnd), keys: ['id:alice', 'session:s-alice'], label: null, leases: [] } }))
  const oldItem = {
    id: 'old-idle-one', heldAt: iso(oldEnd - 1000), at: iso(oldEnd - 1000), account: 'alice', scope: 'dm', room: 'owner-to-alice', roomName: '私聊', from: '主人', text: '旧版已放一条后剩下的', hops: 0,
    member: { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home },
    inbox: { id: 'old-idle-in1', room: 'owner-to-alice', from: '主人', text: '旧版已放一条后剩下的', at: iso(oldEnd - 1000) },
  }
  writeJson(HELD, { version: 1, updatedAt: iso(), working: { alice: false }, items: [oldItem] })
  await sleep(1800)
  assert.equal(calls.length, 0, '旧版已释放过的 idle 升级后不能再放一条')
  assert.equal(heldItems().length, 1)
  // 新一轮 working→idle：正常释放剩下的
  const nstart = Date.now() - 100
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 2, at: Date.now() - 10, intervals: [{ cycle: 1, startedAt: iso(oldStart), endedAt: iso(oldEnd) }, { cycle: 2, startedAt: iso(nstart), endedAt: iso(Date.now() - 10) }] }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /旧版已放一条后剩下的/)
  assert.equal(heldItems().length, 0)
  assert.equal(readJson(HELD).cycleSeen.alice, 2)
})

test('释放不被无关账号阻塞：Bob 连续来件/挂起时 Alice 仍按时释放，且同账号同批顺序不乱', async () => {
  // A) 连续 5 个 tick 给 Bob 即时来件，Alice 第一轮就释放到
  resetAll()
  const twoRooms = { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] }
  writeJson(ROOMS, twoRooms)
  const a0 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0 }) }))
  fs.writeFileSync(INBOX, [inboxEntry('iso-a1', 'Alice第一条', 'owner-to-alice', '主人', iso()), inboxEntry('iso-a2', 'Alice第二条', 'owner-to-alice', '主人', iso())].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 2)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0, at: Date.now() }) }))
  for (let k = 0; k < 5; k++) {
    fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('iso-b' + (k + 1), 'Bob即时来件' + (k + 1), 'owner-to-bob', '主人', iso())) + '\n')
    await sleep(1600)
  }
  const bobCalls = calls.filter((a) => a.sessionId === 's-bob')
  const aliceCalls = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(bobCalls.length, 5, 'Bob 来件都即时投递')
  assert.equal(aliceCalls.length, 1, 'Alice 不应被 Bob 的连续来件阻塞')
  assert.match(aliceCalls[0].content[0].text, /Alice第一条/)
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].text, 'Alice第二条')

  // B) Bob prompt 挂起：Alice 仍按时释放
  resetAll()
  writeJson(ROOMS, twoRooms)
  const b0 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: b0 }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('iso-h1', 'Alice挂起场景第一条', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: b0, at: Date.now() }) }))
  let releaseBob = null
  promptHook = async (a) => { if (a.sessionId === 's-bob') await new Promise((r) => { releaseBob = r }) }
  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('iso-bh1', 'Bob挂起来件', 'owner-to-bob', '主人', iso())) + '\n')
  await sleep(1800)
  const aliceCalls2 = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(aliceCalls2.length, 1, 'Bob 挂起不能阻塞 Alice 释放')
  assert.equal(heldItems().length, 0)
  if (releaseBob) releaseBob()
  await sleep(300)
  promptHook = null
})


test('未锁 session 的 DSH 私聊：按房间账号复查 working（空闲直投与 force 释放都不打断）', async () => {
  const dyn = { kind: 'session', sessionId: 's-dynamic', label: 'Alice', cwd: home }
  const keysOnly = ['id:alice', 'ws:' + path.resolve(home).toLowerCase()]
  // A) 空闲直投 sc.create await 中 start（work-state keys 没有 session 强标识）
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [dyn] }] })
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('r5u-d1', '未锁session直投', 'owner-to-alice', '主人', iso(), { expected: { room: 'owner-to-alice', account: 'alice', member: dyn } })) + '\n')
  let createEntered = null, leaveCreate = null
  const createHit = new Promise((r) => { createEntered = r })
  ctx.sessionController.create = async () => { createEntered(); await new Promise((r) => { leaveCreate = r }) }
  await Promise.race([createHit, sleep(4000).then(() => { throw new Error('direct dispatch did not call sc.create') })])
  const w0 = Date.now() - 10
  writeJson(WORK, workDoc({ alice: working('alice', keysOnly, { cycle: 1, startedAt: w0 }) }))
  leaveCreate()
  await sleep(500)
  assert.equal(calls.length, 0, 'sc.create await 中 start 后不能再 prompt')
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].account, 'alice')
  assert.equal(heldItems()[0].expected.member.sessionId, 's-dynamic')
  delete ctx.sessionController.create
  // B) force 释放的 sc.create await 中再 start（keys 仍只有 id/工作区）→ deferred 保留原条
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [dyn] }] })
  writeJson(WORK, workDoc({ alice: idle('alice', keysOnly, { cycle: 1, startedAt: Date.now() - 1000, at: Date.now() - 500 }) }))
  const hItem = heldItem('r5u-h1', '未锁session释放', { at: iso(Date.now() - 800), inboxId: 'r5u-h1-in', cycle: 1, member: dyn })
  writeJson(HELD, heldDoc([hItem], { alice: false }, { alice: 0 }))
  let createEntered2 = null, leaveCreate2 = null
  const createHit2 = new Promise((r) => { createEntered2 = r })
  ctx.sessionController.create = async () => { createEntered2(); await new Promise((r) => { leaveCreate2 = r }) }
  await Promise.race([createHit2, sleep(4000).then(() => { throw new Error('release dispatch did not call sc.create') })])
  const w2 = Date.now() - 10
  writeJson(WORK, workDoc({ alice: working('alice', keysOnly, { cycle: 2, startedAt: w2 }) }))
  leaveCreate2()
  await sleep(500)
  assert.equal(calls.length, 0, 'force 释放也不能在 working 时 prompt')
  assert.equal(heldItems().length, 1, '原暂存条保留')
  assert.equal(heldItems()[0].status, 'held')
  delete ctx.sessionController.create
})

test('直投转暂存写 held 失败：保留批次，恢复后只入队一次', async () => {
  resetAll()
  const aliceMember = { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [aliceMember] }] })
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('r5hf-1', '暂存写失败要保留', 'owner-to-alice', '主人', iso(), { expected: { room: 'owner-to-alice', account: 'alice', member: aliceMember } })) + '\n')
  let createEntered = null, leaveCreate = null
  const createHit = new Promise((r) => { createEntered = r })
  ctx.sessionController.create = async () => { createEntered(); await new Promise((r) => { leaveCreate = r }) }
  await Promise.race([createHit, sleep(4000).then(() => { throw new Error('did not call sc.create') })])
  const w0 = Date.now() - 10
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: w0 }) }))
  const origRename = fs.renameSync
  let heldRenameFailed = false
  fs.renameSync = function (src, dst) {
    if (!heldRenameFailed && String(dst) === HELD) { heldRenameFailed = true; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  leaveCreate()
  await sleep(500)
  fs.renameSync = origRename
  delete ctx.sessionController.create
  assert.equal(heldRenameFailed, true)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 0)
  assert.equal(batchFiles().length, 1, '暂存写失败的行保留在 batch')
  assert.equal(Object.keys(readJson(INBOX_PROGRESS).active).length, 0)
  await sleep(1800)
  assert.equal(calls.length, 0)
  const h = heldItems()
  assert.equal(h.length, 1, '恢复后只入队一次')
  assert.equal(h[0].text, '暂存写失败要保留')
  assert.equal(batchFiles().length, 0)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: w0, at: Date.now() }) }))
  await sleep(1800)
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /暂存写失败要保留/)
  assert.equal(heldItems().length, 0)
})

test('同周期最早一条：同步登记全部批次账号；较旧批次在前有慢批/读失败时也不先放较新', async () => {
  const aliceKeys = ['id:alice', 'session:s-alice']
  // A) Bob batch 名排在前（prompt 挂起），Alice 较早条在其后 batch → 释放要先放较早条
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] })
  const a0 = Date.now() - 5000
  writeJson(WORK, workDoc({ alice: working('alice', aliceKeys, { cycle: 1, startedAt: a0 }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('r5o-new', '本周期较新', 'owner-to-alice', '主人', iso(a0 + 2000))) + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].text, '本周期较新')
  const idleAt = Date.now()
  writeJson(WORK, workDoc({ alice: idle('alice', aliceKeys, { cycle: 1, at: idleAt, intervals: [{ cycle: 1, startedAt: iso(a0), endedAt: iso(idleAt) }] }) }))
  let releaseBob = null
  promptHook = async (a) => { if (a.sessionId === 's-bob') await new Promise((r) => { releaseBob = r }) }
  fs.writeFileSync(path.join(dir, 'inbox.jsonl.batch-000-bob'), JSON.stringify(inboxEntry('r5o-b1', 'Bob 前排慢批', 'owner-to-bob', '主人', iso())) + '\n')
  fs.writeFileSync(path.join(dir, 'inbox.jsonl.batch-001-alice'), JSON.stringify(inboxEntry('r5o-old', '同周期较早', 'owner-to-alice', '主人', iso(a0 + 100))) + '\n')
  await sleep(1800)
  await sleep(1800)
  const aliceCalls = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(aliceCalls.length, 1, '较早条应被释放')
  assert.match(aliceCalls[0].content[0].text, /同周期较早/)
  assert.deepEqual(heldItems().map((x) => x.text), ['本周期较新'], '较新条留到下一周期')
  if (releaseBob) releaseBob()
  await sleep(300)
  promptHook = null

  // B) 较早 batch 首次读 EBUSY：本轮暂缓释放，恢复后先放较早
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] })
  const b0 = Date.now() - 5000
  writeJson(WORK, workDoc({ alice: working('alice', aliceKeys, { cycle: 1, startedAt: b0 }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('r5o2-new', '读失败场景较新', 'owner-to-alice', '主人', iso(b0 + 2000))) + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1)
  const idleAt2 = Date.now()
  writeJson(WORK, workDoc({ alice: idle('alice', aliceKeys, { cycle: 1, at: idleAt2, intervals: [{ cycle: 1, startedAt: iso(b0), endedAt: iso(idleAt2) }] }) }))
  const oldBatchName = 'inbox.jsonl.batch-001-alice-early'
  fs.writeFileSync(path.join(dir, oldBatchName), JSON.stringify(inboxEntry('r5o2-old', '读失败场景较早', 'owner-to-alice', '主人', iso(b0 + 100))) + '\n')
  const origRead = fs.readFileSync
  let readFails = 0
  fs.readFileSync = function (p, ...rest) {
    if (typeof p === 'string' && p.endsWith(oldBatchName)) { readFails++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRead.call(fs, p, ...rest)
  }
  try { await sleep(1800) } finally { fs.readFileSync = origRead }
  assert.ok(readFails >= 1)
  assert.equal(calls.length, 0, '较早批次读不到时本轮不能先放较新')
  assert.equal(heldItems().length, 1)
  await sleep(1800)
  await sleep(1800)
  const ac = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(ac.length, 1)
  assert.match(ac[0].content[0].text, /读失败场景较早/)
  assert.deepEqual(heldItems().map((x) => x.text), ['读失败场景较新'])
})

test('跨账号独立：混合批次 A 行完成后不被 B 慢 prompt 阻塞；多账号释放互不等待，在途 releasing 不误判', async () => {
  // A) 同一批：第1行 Alice 暂存，第2行 Bob 直投挂起；Alice end 后 5 个 tick 内释放
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] })
  const a0 = Date.now() - 100
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0 }) }))
  let releaseBob = null
  promptHook = async (a) => { if (a.sessionId === 's-bob') await new Promise((r) => { releaseBob = r }) }
  fs.writeFileSync(INBOX, [
    inboxEntry('r5x-a1', '混合批Alice行', 'owner-to-alice', '主人', iso()),
    inboxEntry('r5x-b1', '混合批Bob慢行', 'owner-to-bob', '主人', iso()),
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(heldItems().length, 1, 'A 行已暂存')
  assert.equal(heldItems()[0].text, '混合批Alice行')
  assert.ok(releaseBob, 'Bob prompt 应已挂起')
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0, at: Date.now() }) }))
  for (let k = 0; k < 5; k++) await sleep(1600)
  const aliceCalls = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(aliceCalls.length, 1, 'Alice 行完成后不应被同批 B 的挂起 prompt 阻塞')
  assert.match(aliceCalls[0].content[0].text, /混合批Alice行/)
  assert.equal(heldItems().length, 0)
  if (releaseBob) releaseBob()
  await sleep(300)
  promptHook = null

  // B) B、A 都有暂存且都 idle，B 释放 prompt 挂起；A 正常释放；本实例在途 releasing 保留，重启残留 releasing → unknown
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
    { id: 'owner-to-carol', name: '私聊', members: [{ kind: 'session', sessionId: 's-carol', label: 'Carol', cwd: home }] },
  ] })
  const endAt = Date.now() - 1000
  const mkIdle = (id, sid) => idle(id, ['id:' + id, 'session:' + sid], { cycle: 1, at: endAt, intervals: [{ cycle: 1, startedAt: iso(endAt - 1000), endedAt: iso(endAt) }] })
  writeJson(WORK, workDoc({ bob: mkIdle('bob', 's-bob'), alice: mkIdle('alice', 's-alice'), carol: mkIdle('carol', 's-carol') }))
  const oldAt = iso(endAt - 500)
  const mkItem = (id, acct, sid, text, status) => heldItem(id, text, {
    account: acct, room: 'owner-to-' + acct, at: oldAt, inboxId: id + '-in', cycle: 1, status,
    member: { kind: 'session', sessionId: sid, label: acct, cwd: home },
    inbox: { id: id + '-in', room: 'owner-to-' + acct, from: '主人', text, at: oldAt },
  })
  writeJson(HELD, heldDoc([
    mkItem('r5x-hb', 'bob', 's-bob', 'Bob 排前挂起', 'held'),
    mkItem('r5x-ha', 'alice', 's-alice', 'Alice 不等 Bob', 'held'),
    mkItem('r5x-hc', 'carol', 's-carol', '重启残留 releasing', 'releasing'),
  ], { bob: false, alice: false, carol: false }, { bob: 0, alice: 0, carol: 0 }))
  let releaseBob2 = null
  promptHook = async (a) => { if (a.sessionId === 's-bob') await new Promise((r) => { releaseBob2 = r }) }
  await sleep(1800)
  assert.ok(releaseBob2, 'Bob 释放 prompt 应挂起')
  await sleep(1800)
  const aliceCalls2 = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(aliceCalls2.length, 1, 'A 释放不应被 B 的挂起 prompt 阻塞')
  assert.match(aliceCalls2[0].content[0].text, /Alice 不等 Bob/)
  const hMap = new Map(heldItems().map((x) => [x.id, x]))
  assert.ok(hMap.has('r5x-hb'))
  assert.equal(hMap.get('r5x-hb').status, 'releasing', '本实例在途 releasing 不能被误判 unknown')
  assert.ok(hMap.has('r5x-hc'))
  assert.equal(hMap.get('r5x-hc').status, 'unknown', '重启残留 releasing 要转 unknown')
  assert.ok(!hMap.has('r5x-ha'))
  if (releaseBob2) releaseBob2()
  await sleep(400)
  assert.ok(!heldItems().some((x) => x.id === 'r5x-hb'), '放行后 Bob 条成功移除')
  promptHook = null
})


test('暂存决定跨写入失败持久化：同周期 A1/A2 只放最早一条（不因恢复滑成直投）', async () => {
  resetAll()
  const aliceMember = { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [aliceMember] }] })
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('r6p-a1', 'A1 先到', 'owner-to-alice', '主人', iso(Date.now() - 20), { expected: { room: 'owner-to-alice', account: 'alice', member: aliceMember } })) + '\n')
  let createEntered = null, leaveCreate = null
  const createHit = new Promise((r) => { createEntered = r })
  ctx.sessionController.create = async () => { createEntered(); await new Promise((r) => { leaveCreate = r }) }
  await Promise.race([createHit, sleep(4000).then(() => { throw new Error('did not call sc.create') })])
  const w0 = Date.now() - 10
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: w0 }) }))
  const origRename = fs.renameSync
  let failedHeldRename = false
  fs.renameSync = function (src, dst) {
    if (!failedHeldRename && String(dst) === HELD) { failedHeldRename = true; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  leaveCreate()
  await sleep(500)
  fs.renameSync = origRename
  delete ctx.sessionController.create
  assert.equal(failedHeldRename, true)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 0)
  assert.equal(batchFiles().length, 1)
  const bLine = JSON.parse(fs.readFileSync(path.join(dir, batchFiles()[0]), 'utf8').trim().split('\n')[0])
  assert.ok(bLine.__holdPending && bLine.__holdPending.account === 'alice' && bLine.__holdPending.cycle === 1, '待暂存决定随行持久化')
  assert.equal(bLine.__holdPending.expected.member.sessionId, 's-alice')
  // 工作期间 A2 入队，下一 tick 前 end
  const a2At = Date.now()
  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('r6p-a2', 'A2 工作中到', 'owner-to-alice', '主人', iso(a2At))) + '\n')
  const endAt = Date.now() + 5
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: endAt, intervals: [{ cycle: 1, startedAt: iso(w0), endedAt: iso(endAt) }] }) }))
  await sleep(1800)
  await sleep(1800)
  const ac = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(ac.length, 1, '同周期只放一条')
  assert.match(ac[0].content[0].text, /A1 先到/)
  const hh = heldItems()
  assert.equal(hh.length, 1)
  assert.equal(hh[0].text, 'A2 工作中到')
  assert.equal(hh[0].cycle, 1)
  assert.equal(readJson(HELD).cycleSeen.alice, 1)
  assert.equal(batchFiles().length, 0)
})

test('取件前 I/O 故障：inbox rename / 目录 readdir EBUSY 本轮暂缓释放，恢复后先放较早', async () => {
  const setupNewerHeld = () => {
    resetAll()
    writeJson(ROOMS, roomOwneralice())
    const t0 = Date.now() - 4000
    const endAt = Date.now() - 1500
    writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: endAt, intervals: [{ cycle: 1, startedAt: iso(t0), endedAt: iso(endAt) }] }) }))
    const newer = heldItem('r6io-new', '较新已held', { at: iso(t0 + 2000), heldAt: iso(t0 + 2100), inboxId: 'r6io-new-in', cycle: 1 })
    writeJson(HELD, heldDoc([newer], { alice: false }, { alice: 0 }))
    return { olderAt: iso(t0 + 100) }
  }
  // A) inbox.jsonl rename EBUSY
  let { olderAt } = setupNewerHeld()
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('r6io-ren-old', '较早-rename', 'owner-to-alice', '主人', olderAt)) + '\n')
  const origRename = fs.renameSync
  let renameFailCount = 0
  fs.renameSync = function (src, dst) {
    if (String(src) === INBOX) { renameFailCount++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  try { await sleep(1800) } finally { fs.renameSync = origRename }
  assert.ok(renameFailCount >= 1)
  assert.equal(calls.length, 0, 'inbox 取件失败本轮不能先放较新')
  assert.equal(heldItems().length, 1)
  await sleep(1800)
  await sleep(1800)
  const acA = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(acA.length, 1)
  assert.match(acA[0].content[0].text, /较早-rename/)
  assert.deepEqual(heldItems().map((x) => x.text), ['较新已held'])
  // B) 目录 readdirSync EBUSY
  ;({ olderAt } = setupNewerHeld())
  const oldBatch = path.join(dir, 'inbox.jsonl.batch-001-alice-old')
  fs.writeFileSync(oldBatch, JSON.stringify(inboxEntry('r6io-dir-old', '较早-readdir', 'owner-to-alice', '主人', olderAt)) + '\n')
  const origReaddir = fs.readdirSync
  let readdirFailCount = 0
  fs.readdirSync = function (p, ...rest) {
    if (typeof p === 'string' && path.resolve(p).toLowerCase() === path.resolve(dir).toLowerCase()) { readdirFailCount++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origReaddir.call(fs, p, ...rest)
  }
  try { await sleep(1800) } finally { fs.readdirSync = origReaddir }
  assert.ok(readdirFailCount >= 1)
  assert.equal(calls.length, 0, '目录读失败本轮不能先放较新')
  assert.equal(heldItems().length, 1)
  await sleep(1800)
  await sleep(1800)
  const acB = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(acB.length, 1)
  assert.match(acB[0].content[0].text, /较早-readdir/)
  assert.deepEqual(heldItems().map((x) => x.text), ['较新已held'])
})

test('outbox 在途点名纳入账号排序：@bob0、@alice1 与 /api/say @alice2 同周期先放 1', async () => {
  resetAll()
  writeJson(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'bob', cwd: home },
    { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'alice', cwd: home },
  ] }] })
  const a0 = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0 }) }))
  const at1 = iso(a0 + 100), at2 = iso(a0 + 200)
  fs.writeFileSync(path.join(dir, 'outbox.jsonl'), [
    { id: 'r6ob-b0', room: 'default', from: '阿衡', text: '@bob 0', at: at1 },
    { id: 'r6ob-a1', room: 'default', from: '阿衡', text: '@alice 1', at: at2 },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '@alice 2', from: '阿衡' })
  const endAt = Date.now()
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: endAt, intervals: [{ cycle: 1, startedAt: iso(a0), endedAt: iso(endAt) }] }) }))
  await sleep(1800)
  await sleep(1800)
  const aliceCalls = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(aliceCalls.length, 1, '同周期只放最早一条（@alice 1）')
  assert.match(aliceCalls[0].content[0].text, /@alice 1/)
  const bobCalls = calls.filter((a) => a.sessionId === 's-bob')
  assert.equal(bobCalls.length, 1)
  const hh = heldItems()
  assert.equal(hh.length, 1)
  assert.match(hh[0].text, /@alice 2/)
})

test('同批按账号分开处理：B1 挂起时 A2 仍入队并释放旧 A1；新空闲消息持续到来也不饿死旧 A1', async () => {
  // A) 同批 B1(prompt 挂起) + A2；A1 已暂存；A 在 working 时进批、后 end
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] })
  const a0 = Date.now() - 4000
  const endAt = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: endAt, intervals: [{ cycle: 1, startedAt: iso(a0), endedAt: iso(endAt) }] }) }))
  writeJson(HELD, heldDoc([heldItem('r6x-a1', 'A1 旧暂存', { at: iso(a0 + 50), heldAt: iso(a0 + 60), inboxId: 'r6x-a1-in', cycle: 1 })], { alice: false }, { alice: 0 }))
  let releaseBob = null
  promptHook = async (a) => { if (a.sessionId === 's-bob') await new Promise((r) => { releaseBob = r }) }
  fs.writeFileSync(INBOX, [
    inboxEntry('r6x-b1', 'B1 挂起', 'owner-to-bob', '主人', iso()),
    inboxEntry('r6x-a2', 'A2 工作中来', 'owner-to-alice', '主人', iso(a0 + 200)),
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.ok(releaseBob, 'B1 prompt 应已挂起')
  const aliceCalls = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(aliceCalls.length, 1, 'A2 不能被同批 B1 的挂起阻塞，A1 应被释放')
  assert.match(aliceCalls[0].content[0].text, /A1 旧暂存/)
  assert.equal(heldItems().length, 1)
  assert.equal(heldItems()[0].text, 'A2 工作中来')
  if (releaseBob) releaseBob()
  await sleep(300)
  promptHook = null

  // B) 每 tick 给 A 一条新空闲消息（连续 6 tick 直投 6 条），旧 A1 不能等空 tick
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const b0 = Date.now() - 4000, endB = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: endB, intervals: [{ cycle: 1, startedAt: iso(b0), endedAt: iso(endB) }] }) }))
  writeJson(HELD, heldDoc([heldItem('r6x-old', 'A1 旧暂存', { at: iso(b0 + 100), heldAt: iso(b0 + 110), inboxId: 'r6x-old-in', cycle: 1 })], { alice: false }, { alice: 0 }))
  for (let k = 1; k <= 6; k++) {
    fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('r6x-new' + k, '新空闲消息' + k, 'owner-to-alice', '主人', iso())) + '\n')
    await sleep(1600)
  }
  const ac = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(ac.length, 7, '6 条新消息 + 旧 A1 都应在 6 个 tick 内送出')
  assert.ok(ac.some((a) => /A1 旧暂存/.test(a.content[0].text)), '旧 A1 不能等到空 tick')
  assert.equal(heldItems().length, 0)
})


test('直接取件暂存写失败也持久化待暂存决定（取件前已 start，非 sc.create 路径）', async () => {
  resetAll()
  const aliceMember = { kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }
  writeJson(ROOMS, { rooms: [{ id: 'owner-to-alice', name: '私聊', members: [aliceMember] }] })
  const startAt = Date.now() - 500
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: startAt }) }))
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('r7d-a1', 'A1 取件前已start', 'owner-to-alice', '主人', iso(startAt - 500), { expected: { room: 'owner-to-alice', account: 'alice', member: aliceMember } })) + '\n')
  const origRename = fs.renameSync
  let failedCount = 0
  fs.renameSync = function (src, dst) {
    if (String(dst) === HELD) { failedCount++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  try { await sleep(1800) } finally { fs.renameSync = origRename }
  assert.ok(failedCount >= 1)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 0)
  assert.equal(batchFiles().length, 1)
  const bLine = JSON.parse(fs.readFileSync(path.join(dir, batchFiles()[0]), 'utf8').trim().split('\n')[0])
  assert.ok(bLine.__holdPending && bLine.__holdPending.account === 'alice' && bLine.__holdPending.cycle === 1, '直接取件暂存失败应保留待暂存决定')
  assert.equal(bLine.__holdPending.expected.member.sessionId, 's-alice')
  const a2At = Date.now() - 5
  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('r7d-a2', 'A2 工作中到', 'owner-to-alice', '主人', iso(a2At))) + '\n')
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: Date.now(), intervals: [{ cycle: 1, startedAt: iso(startAt), endedAt: iso(Date.now()) }] }) }))
  await sleep(1800)
  await sleep(1800)
  const ac = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(ac.length, 1)
  assert.match(ac[0].content[0].text, /A1 取件前已start/)
  const hh = heldItems()
  assert.equal(hh.length, 1)
  assert.equal(hh[0].text, 'A2 工作中到')
})

test('outbox 可恢复：读临时文件 EBUSY 不丢；暂存写失败只重入队列不重复群记录；慢 Bob 不阻塞 Alice', async () => {
  const groupRooms = { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'g', name: '群聊', members: [
      { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'bob', cwd: home },
      { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'alice', cwd: home },
    ] },
  ] }
  const putOutbox = (id, text, at) => fs.appendFileSync(path.join(dir, 'outbox.jsonl'), JSON.stringify({ id, room: 'g', from: 'carol', text, at }) + '\n')
  // A) outbox .take 读 EBUSY
  resetAll()
  writeJson(ROOMS, groupRooms)
  const a0 = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: a0 }) }))
  putOutbox('r7o-read', '@alice 读恢复', iso(a0 + 100))
  const origRead = fs.readFileSync
  let readFails = 0
  fs.readFileSync = function (p, ...rest) {
    if (typeof p === 'string' && p.includes('outbox.jsonl.take-')) { readFails++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRead.call(fs, p, ...rest)
  }
  try { await sleep(1800) } finally { fs.readFileSync = origRead }
  assert.ok(readFails >= 1)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 0, '读失败尚未入队')
  await sleep(1800)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 1, '恢复后暂存一次')
  assert.match(heldItems()[0].text, /读恢复/)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: Date.now(), intervals: [{ cycle: 1, startedAt: iso(a0), endedAt: iso(Date.now()) }] }) }))
  await sleep(1800)
  const acA = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(acA.length, 1)
  assert.match(acA[0].content[0].text, /读恢复/)
  assert.equal(heldItems().length, 0)

  // B) outbox 已落群记录，但 held.json rename EBUSY：只重入暂存，不重复写群记录
  resetAll()
  writeJson(ROOMS, groupRooms)
  const b0 = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: b0 }) }))
  putOutbox('r7o-hold', '@alice 暂存恢复', iso(b0 + 100))
  const origRename = fs.renameSync
  let holdFails = 0
  fs.renameSync = function (src, dst) {
    if (String(dst) === HELD) { holdFails++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  try { await sleep(1800) } finally { fs.renameSync = origRename }
  assert.ok(holdFails >= 1)
  assert.equal(calls.length, 0)
  assert.equal(heldItems().length, 0)
  assert.equal(fs.existsSync(path.join(dir, 'outbox-pending.json')), true, '已落群但暂存失败的目标要持久化')
  await sleep(1800)
  assert.equal(calls.length, 0)
  const hh = heldItems()
  assert.equal(hh.length, 1, '恢复后只入队一次')
  assert.match(hh[0].text, /暂存恢复/)
  const msgCount = fs.readFileSync(MSGS, 'utf8').trim().split('\n').filter((l) => l.includes('暂存恢复')).length
  assert.equal(msgCount, 1, '群记录不能重复写')
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: Date.now(), intervals: [{ cycle: 1, startedAt: iso(b0), endedAt: iso(Date.now()) }] }) }))
  await sleep(1800)
  const acB = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(acB.length, 1)
  assert.match(acB[0].content[0].text, /暂存恢复/)
  assert.equal(heldItems().length, 0)

  // C) 同 outbox 慢 Bob 不阻塞 Alice 暂存/释放
  resetAll()
  writeJson(ROOMS, groupRooms)
  const c0 = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: c0 }) }))
  putOutbox('r7o-bob', '@bob slow', iso(c0 + 100))
  putOutbox('r7o-alice', '@alice earlier', iso(c0 + 200))
  let releaseBob = null, bobStarted = false
  promptHook = async (a) => { if (a.sessionId === 's-bob') { bobStarted = true; await new Promise((r) => { releaseBob = r }) } }
  await sleep(1800)
  assert.equal(bobStarted, true, 'Bob prompt 应已挂起')
  assert.equal(calls.filter((a) => a.sessionId === 's-alice').length, 0, 'Alice 工作期间先暂存')
  assert.equal(heldItems().length, 1)
  assert.match(heldItems()[0].text, /earlier/)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: Date.now(), intervals: [{ cycle: 1, startedAt: iso(c0), endedAt: iso(Date.now()) }] }) }))
  await sleep(1800)
  const acC = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(acC.length, 1, 'Bob 挂起不能阻塞 Alice 释放')
  assert.match(acC[0].content[0].text, /earlier/)
  if (releaseBob) releaseBob()
  await sleep(300)
  promptHook = null
})


test('outbox 同批同目标串行/跨目标并行、chain 不回写、桥冷却生效', async () => {
  const groupRooms = { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'g', name: '群聊', members: [
      { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'bob', cwd: home },
      { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'alice', cwd: home },
    ] },
  ] }
  const outbox = path.join(dir, 'outbox.jsonl')
  const putOutbox = (id, text, at) => fs.appendFileSync(outbox, JSON.stringify({ id, room: 'g', from: 'carol', text, at }) + '\n')
  // A) 同目标顺序：同批两条 @alice，第一条 sc.create 慢 → 不能后条先投
  resetAll()
  fs.writeFileSync(outbox, '')
  writeJson(ROOMS, groupRooms)
  let createCount = 0, enter = null, leave = null
  const createHit = new Promise((r) => { enter = r })
  ctx.sessionController.create = async () => { createCount++; if (createCount === 1) { enter(); await new Promise((r) => { leave = r }) } }
  putOutbox('r8s-first', '@alice first', iso())
  putOutbox('r8s-second', '@alice second', iso())
  await Promise.race([createHit, sleep(4000).then(() => { throw new Error('did not call sc.create') })])
  assert.equal(createCount, 1, '同目标第二条要等第一条完成')
  assert.equal(calls.length, 0)
  leave()
  await sleep(400)
  delete ctx.sessionController.create
  const acA = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(acA.length, 2)
  assert.ok(acA[0].content[0].text.includes('first') && acA[1].content[0].text.includes('second'), '同目标按群历史顺序投递')

  // B) 慢目标不回写 chain 导致 hops 回退
  resetAll()
  fs.writeFileSync(outbox, '')
  writeJson(ROOMS, groupRooms)
  writeJson(path.join(dir, 'chain.json'), { g: { hops: 3, at: Date.now() } })
  let releaseBob = null, bobStarted = false
  promptHook = async (a) => { if (a.sessionId === 's-bob') { bobStarted = true; await new Promise((r) => { releaseBob = r }) } }
  putOutbox('r8h-bob', '@bob fourth', iso())
  putOutbox('r8h-alice', '@alice fifth', iso())
  await sleep(1800)
  assert.equal(bobStarted, true)
  await sleep(200)
  releaseBob()
  await sleep(400)
  promptHook = null
  assert.equal(readJson(path.join(dir, 'chain.json')).g.hops, 5, '完成时不能把 hops 回写成 4')
  putOutbox('r8h-sixth', '@alice sixth', iso())
  await sleep(1800)
  const agentHops = fs.readFileSync(MSGS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.kind === 'agent').map((m) => m.hops)
  assert.deepEqual(agentHops, [4, 5, 6])
  assert.equal(calls.filter((a) => a.sessionId === 's-alice').length, 1, '第6跳应被跳数上限拦住')
  assert.ok(fs.readFileSync(MSGS, 'utf8').includes('链太长'))

  // C) 同批同桥目标遵守冷却（不双调 runner）
  resetAll()
  fs.writeFileSync(outbox, '')
  const bridge = await import('../lib/codex-bridge.mjs')
  let codexRuns = 0
  bridge.setCodexRunner(async () => { codexRuns++; return { stdout: 'Queued message aaaaaaaa-1111-4111-8111-111111111111 for thread 22222222-3333-4444-8555-666666666666', stderr: '' } })
  writeJson(ROOMS, { rooms: [{ id: 'g', name: '群聊', members: [{ kind: 'codex', target: 'primary', alias: 'GPT', label: 'GPT' }] }] })
  fs.writeFileSync(path.join(dir, 'codex.json'), JSON.stringify({ enabled: true, allowAgents: true, agentCooldownMs: 60000, targets: { primary: { threadId: '22222222-3333-4444-8555-666666666666', exe: process.execPath } } }))
  putOutbox('r8c-first', '@GPT first', iso())
  putOutbox('r8c-second', '@GPT second', iso())
  await sleep(1800)
  assert.equal(codexRuns, 1, '同批同桥目标第二次应被冷却拦住')
  const sys = fs.readFileSync(MSGS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.kind === 'system' && /限流/.test(m.text))
  assert.ok(sys.length >= 1)
})

test('outbox 清理失败不先处理；pending 清理失败靠 sourceKey 去重只暂存一次', async () => {
  const groupRooms = { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'g', name: '群聊', members: [
      { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'bob', cwd: home },
      { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'alice', cwd: home },
    ] },
  ] }
  const outbox = path.join(dir, 'outbox.jsonl')
  // A) .take unlink EBUSY：本轮不处理，恢复后恰好一次
  resetAll()
  fs.writeFileSync(outbox, '')
  writeJson(ROOMS, groupRooms)
  fs.appendFileSync(outbox, JSON.stringify({ id: 'r8u-once', room: 'g', from: 'carol', text: '@alice cleanup once', at: iso() }) + '\n')
  const origUnlink = fs.unlinkSync
  let unlinkFails = 0
  fs.unlinkSync = function (p, ...rest) {
    if (typeof p === 'string' && p.includes('outbox.jsonl.take-')) { unlinkFails++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origUnlink.apply(fs, arguments)
  }
  try { await sleep(1800) } finally { fs.unlinkSync = origUnlink }
  assert.ok(unlinkFails >= 1)
  assert.equal(calls.length, 0, '清理失败前不能先投递')
  assert.equal(fs.readFileSync(MSGS, 'utf8').trim(), '', '清理失败前不能先写群记录')
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('outbox.jsonl.take-')))
  await sleep(1800)
  const ac = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(ac.length, 1)
  assert.match(ac[0].content[0].text, /cleanup once/)
  const agentMsgs = fs.readFileSync(MSGS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.kind === 'agent' && /cleanup once/.test(m.text))
  assert.equal(agentMsgs.length, 1)

  // B) pending 清理 rename EBUSY：held 已写入但 pending 还在；下轮/重启不再重复暂存
  resetAll()
  fs.writeFileSync(outbox, '')
  writeJson(ROOMS, groupRooms)
  const w0 = Date.now() - 500
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: w0 }) }))
  fs.appendFileSync(outbox, JSON.stringify({ id: 'r8u-saveonce', room: 'g', from: 'carol', text: '@alice save-once', at: iso(w0 + 100) }) + '\n')
  const origRename = fs.renameSync
  let heldFails = 0
  fs.renameSync = function (src, dst) {
    if (String(dst) === HELD) { heldFails++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  try { await sleep(1800) } finally { fs.renameSync = origRename }
  assert.ok(heldFails >= 1)
  const pendingFile = path.join(dir, 'outbox-pending.json')
  assert.equal(fs.existsSync(pendingFile), true)
  assert.equal(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).items.length, 1)
  let pendingFails = 0
  fs.renameSync = function (src, dst) {
    if (String(dst) === pendingFile) { pendingFails++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  try { await sleep(1800) } finally { fs.renameSync = origRename }
  assert.ok(pendingFails >= 1)
  assert.equal(heldItems().length, 1, '恢复写入 held 一次')
  assert.equal(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).items.length, 1, '清理 pending 失败保留原记录')
  await sleep(1800)
  assert.equal(heldItems().length, 1, 'sourceKey 去重：不能重复暂存')
  assert.equal(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).items.length, 0)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: Date.now(), intervals: [{ cycle: 1, startedAt: iso(w0), endedAt: iso(Date.now()) }] }) }))
  await sleep(1800)
  const acB = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(acB.length, 1)
  assert.match(acB[0].content[0].text, /save-once/)
})

test('较早 pending 群投保留账号释放额度，优先于较晚已 held 私聊', async () => {
  resetAll()
  const groupRooms = { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'g', name: '群聊', members: [
      { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'bob', cwd: home },
      { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'alice', cwd: home },
    ] },
  ] }
  writeJson(ROOMS, groupRooms)
  const outbox = path.join(dir, 'outbox.jsonl')
  fs.writeFileSync(outbox, '')
  const from = Date.now() - 4000
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: from }) }))
  fs.appendFileSync(INBOX, JSON.stringify(inboxEntry('r8p-later', 'later', 'owner-to-alice', '主人', iso(from + 300))) + '\n')
  await sleep(1800)
  assert.deepEqual(heldItems().map((x) => x.text), ['later'])
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: Date.now(), intervals: [{ cycle: 1, startedAt: iso(from), endedAt: iso(Date.now()) }] }) }))
  fs.appendFileSync(outbox, JSON.stringify({ id: 'r8p-earlier', room: 'g', from: 'carol', text: '@alice earlier', at: iso(from + 200) }) + '\n')
  const origRename = fs.renameSync
  let holdFails = 0
  fs.renameSync = function (src, dst) {
    if (String(dst) === HELD) { holdFails++; const e = new Error('simulated EBUSY'); e.code = 'EBUSY'; throw e }
    return origRename.apply(fs, arguments)
  }
  try { await sleep(1800) } finally { fs.renameSync = origRename }
  assert.ok(holdFails >= 1)
  assert.equal(calls.length, 0, '较早 pending 未恢复前不能先放较晚 held')
  assert.deepEqual(heldItems().map((x) => x.text), ['later'])
  await sleep(1800)
  const ac = calls.filter((a) => a.sessionId === 's-alice')
  assert.equal(ac.length, 1)
  assert.match(ac[0].content[0].text, /earlier/)
  assert.deepEqual(heldItems().map((x) => x.text), ['later'])
})


test('群聊释放接力消息不回写 chain（主人主动发言仍可重置）', async () => {
  const groupRooms = { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'g', name: '群聊', members: [
      { kind: 'session', sessionId: 's-bob', label: 'Bob', alias: 'bob', cwd: home },
      { kind: 'session', sessionId: 's-alice', label: 'Alice', alias: 'alice', cwd: home },
    ] },
  ] }
  resetAll()
  writeJson(ROOMS, groupRooms)
  const outbox = path.join(dir, 'outbox.jsonl')
  fs.writeFileSync(outbox, '')
  const chainFile = path.join(dir, 'chain.json')
  writeJson(chainFile, { g: { hops: 3, at: Date.now() } })
  const from = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: working('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: from }) }))
  fs.appendFileSync(outbox, JSON.stringify({ id: 'r9-relay-4', room: 'g', from: 'carol', text: '@alice fourth', at: iso(from + 100) }) + '\n')
  await sleep(1800)
  assert.deepEqual(heldItems().map((x) => x.text), ['@alice fourth'])
  fs.appendFileSync(outbox, JSON.stringify({ id: 'r9-relay-5', room: 'g', from: 'carol', text: '@bob fifth', at: iso(from + 200) }) + '\n')
  await sleep(1800)
  assert.equal(readJson(chainFile).g.hops, 5)
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, at: Date.now(), intervals: [{ cycle: 1, startedAt: iso(from), endedAt: iso(Date.now()) }] }) }))
  await sleep(1800)
  assert.deepEqual(heldItems(), [])
  assert.equal(readJson(chainFile).g.hops, 5, '释放第四跳不能把 chain 从 5 退回 4')
  fs.appendFileSync(outbox, JSON.stringify({ id: 'r9-relay-6', room: 'g', from: 'carol', text: '@bob sixth', at: iso(from + 300) }) + '\n')
  await sleep(1800)
  const agentMsgs = fs.readFileSync(MSGS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.kind === 'agent')
  assert.deepEqual(agentMsgs.map((m) => m.hops), [4, 5, 6])
  assert.ok(fs.readFileSync(MSGS, 'utf8').includes('链太长'), '第 6 跳应被跳数上限拦住')
  const promptEnds = calls.map((a) => a.content[0].text.split('\n')[0].split(' ').at(-1))
  assert.deepEqual(promptEnds, ['fifth', 'fourth'])
})

test('重启恢复：逐条记处理中/终态；已解决行移出批次，中断行写 unknown 不回投', async () => {
  resetAll()
  writeJson(ROOMS, roomOwneralice())
  const dEnd = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: dEnd - 1000, at: dEnd }) }))
  let hangCount = 0
  promptHook = async () => {
    hangCount++
    if (hangCount === 2) await new Promise(() => { })
  }
  fs.writeFileSync(INBOX, [inboxEntry('r1', '重启第一条', 'owner-to-alice', '主人', iso()), inboxEntry('r2', '重启第二条', 'owner-to-alice', '主人', iso())].map((x) => JSON.stringify(x)).join('\n') + '\n')
  await sleep(1800)
  assert.equal(calls.length, 1, '第一条已发放')
  assert.equal(hangCount, 2, '第二条处理中（prompt 挂起）')
  const files1 = batchFiles()
  assert.equal(files1.length, 1)
  const left = fs.readFileSync(path.join(dir, files1[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(left.map((x) => x.id), ['r2'], '已解决的第一条已移出批次')
  const prog1 = readJson(INBOX_PROGRESS)
  assert.equal(Object.keys(prog1.active).length, 1)
  assert.equal(prog1.active[Object.keys(prog1.active)[0]].id, 'r2')
  // 停掉旧插件（模拟 DSH 重启），加载全新模块实例
  for (const d of disposers.splice(0)) { try { d() } catch { } }
  promptHook = null
  const newCalls = []
  const newDisposers = []
  const ctx2 = {
    get: () => ({ requestRejection: () => undefined }),
    webServer: { register: () => () => {} },
    sessionController: { async prompt(a) { newCalls.push(a) } },
    effect: (fn) => { const dd = fn(); if (typeof dd === 'function') newDisposers.push(dd); return dd },
  }
  const fresh = (await import(new URL('../lib/index.js?restart=' + Date.now(), import.meta.url).href)).default
  fresh.apply(ctx2)
  await sleep(1800)
  assert.equal(newCalls.length, 0, '重启后不能再次调用 prompt')
  assert.equal(batchFiles().length, 0, '中断行不留在批次反复重试')
  assert.equal(Object.keys(readJson(INBOX_PROGRESS).active).length, 0)
  const rs = readReceipts().filter((r) => r.id === 'r2')
  assert.ok(rs.some((r) => r.unknown === true && r.reason === 'interrupted'), 'r2 记 unknown 中断')
  assert.equal(readReceipts().filter((r) => r.id === 'r1' && r.ok === true).length, 1)
  assert.ok(fs.readFileSync(HELD_ERRORS, 'utf8').includes('inbox-interrupted'))
  for (const d of newDisposers) { try { d() } catch { } }
})

test('交错批次重启：A 完成后不能清掉 B 的进度；重启时 B 记 unknown 不重投', async () => {
  resetAll()
  writeJson(ROOMS, { rooms: [
    { id: 'owner-to-alice', name: '私聊', members: [{ kind: 'session', sessionId: 's-alice', label: 'Alice', cwd: home }] },
    { id: 'owner-to-bob', name: '私聊', members: [{ kind: 'session', sessionId: 's-bob', label: 'Bob', cwd: home }] },
  ] })
  const end = Date.now() - 1000
  writeJson(WORK, workDoc({ alice: idle('alice', ['id:alice', 'session:s-alice'], { cycle: 1, startedAt: end - 1000, at: end }) }))
  const makeCtx = (prompt) => {
    const ds = []
    const c = {
      get: () => ({ requestRejection: () => undefined }),
      webServer: { register: () => () => {} },
      sessionController: { prompt },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') ds.push(d); return d },
    }
    return { ctx: c, dispose: () => { for (const d of ds.splice(0)) { try { d() } catch { } } } }
  }
  let resolveA = null, resolveB = null
  const promptsA = []
  const bootA = makeCtx(async (a) => {
    promptsA.push(a)
    const text = String(a.content && a.content[0] && a.content[0].text || '')
    if (text.includes('批次AA')) await new Promise((r) => { resolveA = r })
    else if (text.includes('批次BB')) await new Promise((r) => { resolveB = r })
  })
  const modA = await import(new URL('../lib/index.js?interleave=' + Date.now(), import.meta.url).href)
  modA.default.apply(bootA.ctx)
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('il-a1', '批次AA消息', 'owner-to-alice', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(promptsA.length, 1, 'A 批开始处理并挂起')
  fs.writeFileSync(INBOX, JSON.stringify(inboxEntry('il-b1', '批次BB消息', 'owner-to-bob', '主人', iso())) + '\n')
  await sleep(1800)
  assert.equal(promptsA.length, 2, 'B 批也开始处理并挂起')
  const progBoth = readJson(INBOX_PROGRESS)
  assert.equal(Object.keys(progBoth.active).length, 2, 'A/B 都在处理中')
  resolveA()
  await sleep(500)
  const progAfterA = readJson(INBOX_PROGRESS)
  assert.equal(Object.keys(progAfterA.active).length, 1, 'A 完成后不能清掉 B 的进度')
  assert.equal(Object.values(progAfterA.active)[0].id, 'il-b1')
  assert.equal(batchFiles().length, 1, '只剩 B 的批次')
  // 模拟重启：新模块实例恢复，B 处理中 → unknown，不再次 prompt
  bootA.dispose()
  const newCalls = []
  const bootB = makeCtx(async (a) => { newCalls.push(a) })
  const modB = await import(new URL('../lib/index.js?interleave=' + (Date.now() + 1), import.meta.url).href)
  modB.default.apply(bootB.ctx)
  await sleep(1800)
  assert.equal(newCalls.length, 0, '重启后 B 不重投')
  assert.equal(batchFiles().length, 0)
  assert.equal(Object.keys(readJson(INBOX_PROGRESS).active).length, 0)
  const rsB = readReceipts().filter((r) => r.id === 'il-b1')
  assert.ok(rsB.some((r) => r.unknown === true && r.reason === 'interrupted'), 'B 记 unknown interrupted')
  const rsA = readReceipts().filter((r) => r.id === 'il-a1')
  assert.ok(rsA.some((r) => r.ok === true), 'A 已成功')
  bootB.dispose()
})
