// test/auto-hooks.test.mjs —— 自动工作钩子（隔离：stub AgentsFront CLI，不碰真实数据/网络）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAutoHooks, mapAccounts } from '../lib/auto-hooks.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor (fn, ms = 4000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await fn()) return true
    await sleep(10)
  }
  return false
}

const ACCOUNTS = [
  { id: 'owner', nickname: '主人', kind: 'owner' },
  { id: 'aheng', nickname: '阿衡', workspace: 'C:/ws/aheng', transport: { kind: 'dsh' }, sessionId: 's-aheng' },
  { id: 'yu', nickname: '蓝色大肥鱼', aliases: ['鱼'], workspace: 'C:/ws/yu', sessionId: 'bili-whale', transport: { kind: 'dsh' } },
  { id: 'bailong', nickname: '白龙', aliases: ['白龙'], transport: { kind: 'codex', target: 'primary' } },
  { id: 'qwen', nickname: '千问', transport: { kind: 'qwen', target: 'primary' } },
  { id: 'gemini', nickname: '基米', aliases: ['Gemini'], transport: { kind: 'antigravity', target: 'primary' } },
  { id: 'wechat', nickname: '微信机器人', kind: 'bridge' },
  { id: 'akan', nickname: '阿勘', workspace: 'E:/ws/akan' },
  { id: 'dup1', nickname: '重名一', sessionId: 's-dup' },
  { id: 'dup2', nickname: '重名二', sessionId: 's-dup' },
  { id: 'amb1', nickname: '同名', sessionId: 's-amb1' },
  { id: 'amb2', nickname: '同名', sessionId: 's-amb2' },
]

const STUB_CLI = `import fs from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
const action = args[2] || ''
const get = (name) => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : null }
const record = {
  action, as: get('--as'), label: get('--label'), ttl: get('--ttl'), lease: args[3] && !args[3].startsWith('--') ? args[3] : null,
  json: args.includes('--json'), collab: process.env.AGENTS_FRONT_COLLAB_DIR, data: process.env.AGENTS_FRONT_DATA,
  electron: process.env.ELECTRON_RUN_AS_NODE, at: Date.now(),
}
fs.appendFileSync(path.join(process.env.AGENTS_FRONT_DATA, 'calls.jsonl'), JSON.stringify(record) + '\\n')
if (process.env.STUB_FAIL === '1') { console.error('stub fail'); process.exit(1) }
if (action === 'start') console.log(JSON.stringify({ ok: true, action: 'hook.start', lease: { id: 'stub-' + get('--as') } }))
else if (action === 'heartbeat') console.log(JSON.stringify({ ok: true, action: 'hook.heartbeat' }))
else if (action === 'end') console.log(JSON.stringify({ ok: true, action: 'hook.end' }))
else console.log(JSON.stringify({ ok: false }))
`

function makeEnv () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hooks-'))
  const root = path.join(dir, 'agentsFront')
  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  fs.writeFileSync(path.join(root, 'agent.mjs'), STUB_CLI)
  fs.writeFileSync(path.join(root, 'data', 'accounts.json'), JSON.stringify({ version: 1, accounts: ACCOUNTS }))
  const roomsPath = path.join(dir, 'rooms.json')
  fs.writeFileSync(roomsPath, JSON.stringify({ rooms: [] }))
  const writeConfig = (obj) => fs.writeFileSync(path.join(dir, 'work-hooks.json'), JSON.stringify(obj))
  writeConfig({ enabled: true, agentsFront: root, ttlMs: 300000, heartbeatMs: 120, labels: { qwen: 'Qwen 回合', dsh: 'DSH 回合', codex: 'Codex 回合' } })
  const calls = () => {
    try { return fs.readFileSync(path.join(root, 'data', 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
  }
  const hooks = createAutoHooks({ dir, roomsPath })
  return { dir, root, roomsPath, writeConfig, hooks, calls }
}

test('mapAccounts：成员过滤、dsh sessionId、桥 kind+target、rooms 按昵称补充；歧义/重名跳过', () => {
  const rooms = { rooms: [
    { id: 'g', members: [
      { kind: 'session', alias: '阿勘', label: '阿勘', sessionId: 's-akan-room' },
      { kind: 'session', alias: '同名', label: '同名', sessionId: 's-amb-room' },
      { kind: 'session', alias: '微信机器人', label: '微信机器人', sessionId: 's-wechat' },
      { kind: 'codex', alias: '白龙', target: 'primary' },
    ] },
  ] }
  const maps = mapAccounts(ACCOUNTS, rooms)
  assert.equal(maps.bySession.get('s-aheng'), 'aheng')
  assert.equal(maps.bySession.get('bili-whale'), 'yu')
  assert.equal(maps.bySession.get('s-akan-room'), 'akan')
  assert.equal(maps.bySession.get('s-dup'), undefined, '重复 sessionId 不映射')
  assert.equal(maps.bySession.get('s-amb-room'), undefined, '两个账号同名时 rooms 补充跳过')
  assert.equal(maps.bySession.get('s-wechat'), undefined, 'bridge 成员账号不参与')
  assert.equal(maps.byBridge.get('codex:primary'), 'bailong')
  assert.equal(maps.byBridge.get('qwen:primary'), 'qwen')
  assert.equal(maps.byBridge.get('antigravity:primary'), 'gemini')
  const ids = maps.members.map((a) => a.id)
  assert.ok(!ids.includes('owner') && !ids.includes('wechat'))
  assert.ok(ids.includes('akan') && ids.includes('qwen'))
})

test('桥回合：start（--json/--as/--label/--ttl）→ 心跳 → end；环境指向本插件 collab 与账号数据', async () => {
  const e = makeEnv()
  try {
    const entry = await e.hooks.startBridge({ kind: 'qwen', target: 'primary', alias: '千问' })
    assert.ok(entry && entry.accountId === 'qwen')
    assert.equal(entry.lease.leaseId, 'stub-qwen')
    let cs = e.calls()
    assert.equal(cs.length, 1)
    assert.equal(cs[0].action, 'start')
    assert.equal(cs[0].as, 'qwen')
    assert.equal(cs[0].label, 'Qwen 回合')
    assert.equal(cs[0].ttl, '300s')
    assert.equal(cs[0].json, true)
    assert.equal(cs[0].collab, e.dir)
    assert.equal(cs[0].data, path.join(e.root, 'data'))
    assert.equal(cs[0].electron, '1')
    // 心跳
    assert.ok(await waitFor(() => e.calls().some((c) => c.action === 'heartbeat')), '应发心跳')
    const hb = e.calls().find((c) => c.action === 'heartbeat')
    assert.equal(hb.as, 'qwen')
    assert.equal(hb.lease, entry.lease.leaseId)
    await e.hooks.endBridge(entry)
    cs = e.calls()
    assert.equal(cs[cs.length - 1].action, 'end')
    assert.equal(cs[cs.length - 1].as, 'qwen')
    assert.equal(cs[cs.length - 1].lease, entry.lease.leaseId)
    const n = cs.length
    await sleep(350)
    assert.equal(e.calls().length, n, 'end 之后不应再有心跳')
  } finally { fs.rmSync(e.dir, { recursive: true, force: true }) }
})

test('会话：agent/status running/idle 起止同账号 lease（end 等 start）；agent.id 亦可；无关会话不动', async () => {
  const e = makeEnv()
  try {
    e.hooks.onAgentStatus({ session: { id: 's-aheng' } }, 'running')
    e.hooks.onAgentStatus({ session: { id: 's-aheng' } }, 'idle')
    assert.ok(await waitFor(() => e.calls().some((c) => c.action === 'end' && c.as === 'aheng')))
    const cs = e.calls()
    const start = cs.find((c) => c.action === 'start' && c.as === 'aheng')
    const end = cs.find((c) => c.action === 'end' && c.as === 'aheng')
    assert.ok(start && start.label === 'DSH 回合' && start.ttl === '300s')
    assert.equal(end.lease, 'stub-aheng', 'end 必须用 start 返回的 lease id')
    assert.equal(cs.filter((c) => c.as === 'aheng').length, 2, '立即 idle：start 后直接 end，无心跳')
    // agent.id 回退 + agent/disposed
    e.hooks.onAgentStatus({ id: 'bili-whale' }, 'running')
    assert.ok(await waitFor(() => e.calls().some((c) => c.action === 'start' && c.as === 'yu')))
    e.hooks.onAgentDisposed({ id: 'bili-whale' })
    assert.ok(await waitFor(() => e.calls().some((c) => c.action === 'end' && c.as === 'yu' && c.lease === 'stub-yu')))
    // 无关会话（未映射）不调用
    const before = e.calls().length
    e.hooks.onAgentStatus({ session: { id: 's-not-an-account' } }, 'running')
    await sleep(150)
    assert.equal(e.calls().length, before)
  } finally { await e.hooks.dispose(); fs.rmSync(e.dir, { recursive: true, force: true }) }
})

test('dispose：结束仍在进行的会话/桥租约；CLI 失败只记日志不抛', async () => {
  const e = makeEnv()
  try {
    e.hooks.onAgentStatus({ session: { id: 's-aheng' } }, 'running')
    assert.ok(await waitFor(() => e.calls().some((c) => c.action === 'start' && c.as === 'aheng')))
    const bridge = await e.hooks.startBridge({ kind: 'codex', target: 'primary' })
    assert.ok(bridge)
    await e.hooks.dispose()
    assert.ok(await waitFor(() => {
      const cs = e.calls()
      return cs.some((c) => c.action === 'end' && c.as === 'aheng') && cs.some((c) => c.action === 'end' && c.as === 'bailong')
    }), 'dispose 应结束所有活动租约')
    // 失败路径
    const e2 = makeEnv()
    try {
      process.env.STUB_FAIL = '1'
      const none = await e2.hooks.startBridge({ kind: 'qwen', target: 'primary' })
      assert.equal(none, null)
      assert.ok(await waitFor(() => fs.existsSync(path.join(e2.dir, 'work-hooks.log')) && fs.readFileSync(path.join(e2.dir, 'work-hooks.log'), 'utf8').includes('start qwen 失败')))
      const active = e2.calls().some((c) => c.action === 'start')
      assert.ok(active, '失败前确实调用了 CLI')
    } finally { delete process.env.STUB_FAIL; await e2.hooks.dispose(); fs.rmSync(e2.dir, { recursive: true, force: true }) }
    // 未启用/未配置：不调用
    const e3 = makeEnv()
    try {
      e3.writeConfig({ enabled: false, agentsFront: e3.root })
      assert.equal(await e3.hooks.startBridge({ kind: 'qwen', target: 'primary' }), null)
      e3.hooks.onAgentStatus({ session: { id: 's-aheng' } }, 'running')
      await sleep(150)
      assert.equal(e3.calls().length, 0)
    } finally { await e3.hooks.dispose(); fs.rmSync(e3.dir, { recursive: true, force: true }) }
  } finally { fs.rmSync(e.dir, { recursive: true, force: true }) }
})

test('插件接线：apply 订阅 agent/status|agent/created|agent/disposed，并驱动自动钩子 start/end', async () => {
  // 复用 makeEnv 的 stub/账号，但把 collab 配置放到 DSH_HOME/collab（插件目录由 DSH_HOME 决定）
  const e = makeEnv()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hooks-home-'))
  const prevHome = process.env.DSH_HOME
  try {
    const collab = path.join(home, 'collab')
    fs.mkdirSync(collab, { recursive: true })
    fs.writeFileSync(path.join(collab, 'work-hooks.json'), fs.readFileSync(path.join(e.dir, 'work-hooks.json')))
    fs.writeFileSync(path.join(collab, 'rooms.json'), JSON.stringify({ rooms: [
      { id: 'owner-to-aheng', name: '私聊', members: [{ kind: 'session', sessionId: 's-aheng', label: '阿衡', cwd: home }] },
    ] }))
    process.env.DSH_HOME = home
    const listeners = {}
    const disposers = []
    const ctx = {
      get: () => ({ requestRejection: () => undefined }),
      webServer: { register: () => () => {} },
      sessionController: { prompt: async () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
      on: (name, fn) => { listeners[name] = fn; return () => { if (listeners[name] === fn) delete listeners[name] } },
    }
    const mod = await import(new URL('../lib/index.js?autohooktest=' + Date.now(), import.meta.url).href)
    mod.default.apply(ctx)
    assert.equal(typeof listeners['agent/status'], 'function')
    assert.equal(typeof listeners['agent/created'], 'function')
    assert.equal(typeof listeners['agent/disposed'], 'function')
    // running → start（等 start 完成再 idle，避免 start/end 之间的时序不确定）
    listeners['agent/status']({ agent: { session: { id: 's-aheng' } }, status: 'running' })
    assert.ok(await waitFor(() => e.calls().some((c) => c.action === 'start' && c.as === 'aheng')), 'running 应 start aheng')
    listeners['agent/status']({ agent: { session: { id: 's-aheng' } }, status: 'idle' })
    assert.ok(await waitFor(() => e.calls().some((c) => c.action === 'end' && c.as === 'aheng' && c.lease === 'stub-aheng')), 'idle 应 end aheng')
    // agent/created（已 running）+ agent/disposed
    listeners['agent/created']({ agent: { id: 's-aheng', status: 'running' } })
    assert.ok(await waitFor(() => e.calls().filter((c) => c.action === 'start' && c.as === 'aheng').length === 2), 'created 时已 running 应 start')
    listeners['agent/disposed']({ agent: { id: 's-aheng' } })
    assert.ok(await waitFor(() => e.calls().filter((c) => c.action === 'end' && c.as === 'aheng').length === 2), 'disposed 应 end')
    // 未知会话不触发
    const before = e.calls().length
    listeners['agent/status']({ agent: { id: 's-unknown' }, status: 'running' })
    await sleep(150)
    assert.equal(e.calls().length, before)
    for (const d of disposers.splice(0)) { try { d() } catch { } }
    await sleep(150)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(e.dir, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})
