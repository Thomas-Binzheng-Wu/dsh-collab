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
fs.writeFileSync(INBOX, '')
fs.writeFileSync(MSGS, '')
fs.writeFileSync(ROOMS, JSON.stringify({ rooms: [] }))

const calls = []
let promptHook = null
const routes = new Map()
const ctx = {
  get: () => ({ requestRejection: () => undefined }),
  webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
  sessionController: { async prompt(a) { if (promptHook) await promptHook(a); calls.push(a) } },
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
  for (const p of [INBOX, RECEIPTS, HELD, WORK, HELD_ERRORS]) { try { fs.unlinkSync(p) } catch { } }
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
  assert.ok(!readJson(HELD).cycleSeen.alice < 1)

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
