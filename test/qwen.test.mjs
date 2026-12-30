import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-12-29：Qwen Code 桥（千问）的路由 / 固定会话 / 回退隔离 / 自动回传 / 失败边界
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-qwen-'))
process.env.DSH_HOME = home
const DIR = path.join(home, 'collab')
fs.mkdirSync(DIR, { recursive: true })
const WS = path.join(home, 'ws')
fs.mkdirSync(WS, { recursive: true })
const FAKE_ENTRY = path.join(home, 'fake-qwen-entry.js')
const FAKE_AGENTS_CLI = path.join(home, 'fake-agents-cli.mjs')
const FAKE_COLLAB_CLI = path.join(home, 'fake-collab-cli.mjs')
for (const f of [FAKE_ENTRY, FAKE_AGENTS_CLI, FAKE_COLLAB_CLI]) fs.writeFileSync(f, '// fake\n')

const qwenMember = { kind: 'qwen', alias: '千问', label: '千问', target: 'primary' }
const rooms = { rooms: [
  { id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 'fish', label: '鱼', alias: '鱼', cwd: '/x' },
    { kind: 'session', sessionId: 'lead', label: '阿衡', alias: '阿衡', cwd: '/y' },
    qwenMember,
  ] },
  { id: 'owner-to-qwen', name: '私聊', members: [qwenMember] },
] }
fs.writeFileSync(path.join(DIR, 'rooms.json'), JSON.stringify(rooms))

function writeQwenCfg(over = {}) {
  fs.writeFileSync(path.join(DIR, 'qwen.json'), JSON.stringify({
    version: 1, enabled: true,
    targets: { primary: {
      workspace: WS, node: process.execPath, entry: FAKE_ENTRY,
      model: 'qwen4-max', approvalMode: 'yolo', timeoutMs: 5000, maxChars: 12000, maxReplyChars: 8000,
      accountId: 'qwen', agentName: '千问', agentsFrontCli: FAKE_AGENTS_CLI,
    } },
    allowAgents: true, agentCooldownMs: 0,
    ...over,
  }))
}
writeQwenCfg()

const plugin = (await import('../lib/index.js')).default
const bridge = await import('../lib/qwen-bridge.mjs')

let qwenCalls = []
let replyCalls = []
let qwenMode = 'ok'
let qwenReplyText = 'QWEN_OK'
function sidArg(args) {
  const a = args.indexOf('--session-id')
  if (a >= 0) return { kind: 'new', id: args[a + 1] }
  const b = args.indexOf('--resume')
  if (b >= 0) return { kind: 'resume', id: args[b + 1] }
  return { kind: null, id: null }
}
bridge.setQwenRunner(async (exe, args, opts) => {
  if (args[0] === FAKE_ENTRY) {
    qwenCalls.push({ exe, args, opts })
    const sid = sidArg(args)
    if (qwenMode === 'timeout') { const e = new Error('Command timed out'); e.killed = true; e.signal = 'SIGTERM'; throw e }
    if (qwenMode === 'spawn') { const e = new Error('Command failed'); e.code = 1; e.stderr = 'boom'; throw e }
    if (qwenMode === 'error') return { stdout: JSON.stringify([{ type: 'system', session_id: sid.id }, { type: 'result', is_error: true, result: 'qwen error' }]), stderr: '' }
    if (qwenMode === 'garbage') return { stdout: 'not json', stderr: '' }
    if (qwenMode === 'assistant') return { stdout: JSON.stringify([{ type: 'system', session_id: sid.id }, { type: 'assistant', message: { content: [{ type: 'text', text: qwenReplyText }] } }]), stderr: '' }
    return { stdout: JSON.stringify([{ type: 'system', subtype: 'init', session_id: sid.id, model: 'qwen4-max' }, { type: 'assistant', message: { content: [{ type: 'text', text: qwenReplyText }] } }, { type: 'result', subtype: 'success', is_error: false, result: qwenReplyText }]), stderr: '' }
  }
  replyCalls.push({ exe, args, opts })
  return { stdout: 'ok\n', stderr: '' }
})

let disposer = null
function boot() {
  try { disposer?.() } catch {}
  const calls = []
  const routes = new Map()
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
    sessionController: { async prompt(a) { calls.push(a) }, async create() {} },
    effect: (fn) => { disposer = fn() },
  }
  plugin.apply(ctx)
  return { calls, routes }
}
const mkreq = (method, body) => ({ method, url: '/', headers: { host: '127.0.0.1:1' }, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } })
const mkres = () => ({ statusCode: 200, body: '', writeHead(s) { this.statusCode = s }, end(b) { this.body = b ?? '' } })
async function say(routes, text, room) {
  const r = mkres()
  const body = { text }
  if (room) body.room = room
  await routes.get('/dsh-collab/api/say').handler(mkreq('POST', body), r)
  return JSON.parse(r.body || '{}')
}
function msgs() {
  try { return fs.readFileSync(path.join(DIR, 'messages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const inbox = (obj) => fs.appendFileSync(path.join(DIR, 'inbox.jsonl'), JSON.stringify(obj) + '\n')
const outbox = (obj) => fs.appendFileSync(path.join(DIR, 'outbox.jsonl'), JSON.stringify(obj) + '\n')
function reset() { qwenCalls = []; replyCalls = []; qwenMode = 'ok'; qwenReplyText = 'QWEN_OK' }
const privateText = (from, text) => '@千问 【' + (from === '主人' ? '主人私聊 · 主人' : '成员私聊 · 来自 ' + from) + '】' + text + '\n\n（' + (from === '主人' ? '回主人' : '回 ' + from) + '：node "C:\\fake\\AgentsFront\\agent.mjs" ' + (from === '主人' ? 'to-owner' : 'dm-to ' + from) + ' --as qwen "<你的回复>"。这是私聊，不要用 collab.mjs say。）'

test('主人 @千问 → 只投 Qwen Code，sessionController 0 次，自动回群', async () => {
  reset()
  const { calls, routes } = boot()
  const d = await say(routes, '@千问 你好')
  assert.equal(d.ok, true)
  assert.equal(calls.length, 0, '不该 call sessionController')
  assert.equal(qwenCalls.length, 1)
  const c = qwenCalls[0]
  assert.equal(c.args[0], FAKE_ENTRY)
  assert.match(c.args[1], /你好/)
  assert.match(c.args[1], /不要调用 to-owner/)
  assert.ok(c.args.includes('--output-format') && c.args.includes('json'))
  assert.equal(c.args[c.args.indexOf('--approval-mode') + 1], 'yolo')
  assert.equal(c.args[c.args.indexOf('--model') + 1], 'qwen4-max')
  assert.equal(sidArg(c.args).kind, 'new')
  assert.equal(c.opts.cwd, WS)
  assert.equal(d.results.length, 1)
  assert.equal(d.results[0].ok, true)
  assert.equal(replyCalls.length, 1)
  assert.deepEqual(replyCalls[0].args.slice(1, 4), ['say', '--room', 'default'])
  assert.equal(replyCalls[0].args[replyCalls[0].args.indexOf('--from') + 1], '千问')
  assert.match(replyCalls[0].args[replyCalls[0].args.indexOf('--text') + 1], /QWEN_OK/)
})

test('主人没点名 → 只投 DSH 成员，千问不收', async () => {
  reset()
  const { calls, routes } = boot()
  await say(routes, '大家好')
  assert.equal(calls.length, 2)
  assert.equal(qwenCalls.length, 0)
})

test('边界：@千问你 不误认 → 提示加空格，不广播', async () => {
  reset()
  const { calls, routes } = boot()
  const d = await say(routes, '@千问你 你好')
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 0)
  assert.deepEqual(d.results, [])
  assert.ok(msgs().some((m) => m.kind === 'system' && /空格/.test(m.text)))
})

test('主人私聊（inbox owner-to-qwen）→ Qwen，to-owner 自动回主人；第二轮 --resume 同一会话', async () => {
  reset()
  const { calls } = boot()
  inbox({ id: 'q-owner-1', room: 'owner-to-qwen', text: privateText('主人', '只回复测试'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 1)
  const first = sidArg(qwenCalls[0].args)
  assert.equal(first.kind, 'new')
  assert.equal(replyCalls.length, 1)
  assert.equal(replyCalls[0].args[0], FAKE_AGENTS_CLI)
  assert.deepEqual(replyCalls[0].args.slice(1, 2), ['to-owner'])
  assert.match(replyCalls[0].args[2], /QWEN_OK/)
  assert.equal(replyCalls[0].args[replyCalls[0].args.indexOf('--as') + 1], 'qwen')
  assert.ok(replyCalls[0].args.includes('--urgent'))
  const state1 = JSON.parse(fs.readFileSync(path.join(DIR, 'qwen-sessions.json'), 'utf8'))
  assert.equal(state1.sessions['dm:owner-to-qwen:主人'].sessionId, first.id)
  inbox({ id: 'q-owner-2', room: 'owner-to-qwen', text: privateText('主人', '第二轮'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(qwenCalls.length, 2)
  const second = sidArg(qwenCalls[1].args)
  assert.equal(second.kind, 'resume')
  assert.equal(second.id, first.id)
})

test('成员私聊（from 阿衡）→ 独立会话，dm-to 自动回阿衡', async () => {
  reset()
  const { calls } = boot()
  inbox({ id: 'q-akan-1', room: 'owner-to-qwen', from: '阿衡', text: privateText('阿衡', '阿衡的问题'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 1)
  const s = sidArg(qwenCalls[0].args)
  assert.equal(s.kind, 'new')
  const ownerSid = JSON.parse(fs.readFileSync(path.join(DIR, 'qwen-sessions.json'), 'utf8')).sessions['dm:owner-to-qwen:主人'].sessionId
  assert.notEqual(s.id, ownerSid, '成员和主人不能共用同一 Qwen 会话')
  assert.equal(replyCalls.length, 1)
  assert.deepEqual(replyCalls[0].args.slice(1, 3), ['dm-to', '阿衡'])
  assert.equal(replyCalls[0].args[replyCalls[0].args.indexOf('--as') + 1], 'qwen')
  assert.ok(!replyCalls[0].args.includes('--urgent'))
})

test('AI 点名千问（allowAgents=false）→ 没送到，不广播', async () => {
  reset()
  writeQwenCfg({ allowAgents: false })
  const { calls } = boot()
  outbox({ room: 'default', from: '阿衡', text: '@千问 帮我看看' })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 0)
  assert.ok(msgs().some((m) => m.kind === 'system' && /allowAgents/.test(m.text)))
  writeQwenCfg()
})

test('允许来源（allowAgents=true）→ AI 点名也投千问，沿用跳数', async () => {
  reset()
  const { calls } = boot()
  outbox({ room: 'default', from: '阿衡', text: '@千问 帮我看看' })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 1)
  assert.ok(msgs().filter((m) => m.kind === 'agent').at(-1).hops <= 5)
})

test('千问自己 @千问 → 不唤醒自己', async () => {
  reset()
  boot()
  outbox({ room: 'default', from: '千问', text: '@千问 自说自话' })
  await wait(1700)
  assert.equal(qwenCalls.length, 0)
})

test('配置关闭 → 没送到，不广播', async () => {
  reset()
  const saved = fs.readFileSync(path.join(DIR, 'qwen.json'), 'utf8')
  writeQwenCfg({ enabled: false })
  const { calls, routes } = boot()
  const d = await say(routes, '@千问 你好')
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 0)
  assert.equal(d.results[0].ok, false)
  assert.match(d.results[0].error, /未投递/)
  fs.writeFileSync(path.join(DIR, 'qwen.json'), saved)
})

test('配置缺失 → 没送到，不广播', async () => {
  reset()
  const saved = fs.readFileSync(path.join(DIR, 'qwen.json'), 'utf8')
  fs.rmSync(path.join(DIR, 'qwen.json'), { force: true })
  const { calls, routes } = boot()
  const d = await say(routes, '@千问 你好')
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 0)
  assert.equal(d.results[0].ok, false)
  fs.writeFileSync(path.join(DIR, 'qwen.json'), saved)
})

test('Qwen 报错 → 失败回执 + 系统消息', async () => {
  reset(); qwenMode = 'error'
  const { routes } = boot()
  const d = await say(routes, '@千问 出错测试')
  assert.equal(d.results[0].ok, false)
  assert.match(msgs().at(-1).text, /Qwen Code 报告失败/)
  assert.equal(replyCalls.length, 0)
})

test('Qwen 超时（主人私聊）→ 状态未知 + 给主人一条失败提示', async () => {
  reset(); qwenMode = 'timeout'
  const { calls } = boot()
  inbox({ id: 'q-owner-timeout', room: 'owner-to-qwen', text: privateText('主人', '超时测试'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(qwenCalls.length, 1)
  assert.ok(msgs().some((m) => m.kind === 'system' && /状态未知/.test(m.text)))
  assert.equal(replyCalls.length, 1)
  assert.deepEqual(replyCalls[0].args.slice(1, 2), ['to-owner'])
  assert.match(replyCalls[0].args[2], /千问自动桥/)
})

test('无文字结果 → 失败（assistant-only 也能提取）', async () => {
  const ok = bridge.parseQwenOutput(JSON.stringify([{ type: 'system', session_id: 's1' }, { type: 'assistant', message: { content: [{ type: 'text', text: 'fallback' }] } }]))
  assert.equal(ok.ok, true)
  assert.equal(ok.text, 'fallback')
  assert.equal(ok.sessionId, 's1')
  const bad = bridge.parseQwenOutput(JSON.stringify([{ type: 'result', is_error: true, result: 'boom' }]))
  assert.equal(bad.ok, false)
  assert.match(bad.error, /boom/)
  const empty = bridge.parseQwenOutput('')
  assert.equal(empty.ok, false)
  const garbage = bridge.parseQwenOutput('not json')
  assert.equal(garbage.ok, false)
})

test('buildQwenPrompt：私聊/群聊语气与安全提示；cleanQwenReply 安全截断', () => {
  const g = bridge.buildQwenPrompt({ roomId: 'default', roomName: '群聊', from: '阿衡', text: '@千问 讲个笑话', privateRoom: false })
  assert.match(g, /外部内容/)
  assert.match(g, /不要调用 to-owner/)
  const p = bridge.buildQwenPrompt({ roomId: 'owner-to-qwen', roomName: '私聊', from: '主人', text: '你好', privateRoom: true })
  assert.match(p, /私聊：只回答发信人/)
  const clipped = bridge.cleanQwenReply('😀'.repeat(10), 3)
  assert.equal(Array.from(clipped).slice(0, 3).join(''), '😀😀😀')
  assert.match(clipped, /已截断/)
})

test('deliverQwenReply 路由（owner / member / group）', async () => {
  reset()
  await bridge.deliverQwenReply({ node: process.execPath, agentsFrontCli: FAKE_AGENTS_CLI, collabCli: FAKE_COLLAB_CLI, accountId: 'qwen', agentName: '千问', roomId: 'owner-to-qwen', from: '主人', text: '主人回复', privateRoom: true })
  await bridge.deliverQwenReply({ node: process.execPath, agentsFrontCli: FAKE_AGENTS_CLI, collabCli: FAKE_COLLAB_CLI, accountId: 'qwen', agentName: '千问', roomId: 'owner-to-qwen', from: '阿衡', text: '成员回复', privateRoom: true })
  await bridge.deliverQwenReply({ node: process.execPath, agentsFrontCli: FAKE_AGENTS_CLI, collabCli: FAKE_COLLAB_CLI, accountId: 'qwen', agentName: '千问', roomId: 'default', from: '阿衡', text: '群回复', privateRoom: false })
  assert.equal(replyCalls.length, 3)
  assert.equal(replyCalls[0].args[0], FAKE_AGENTS_CLI)
  assert.deepEqual(replyCalls[0].args.slice(1, 2), ['to-owner'])
  assert.equal(replyCalls[1].args[0], FAKE_AGENTS_CLI)
  assert.deepEqual(replyCalls[1].args.slice(1, 3), ['dm-to', '阿衡'])
  assert.equal(replyCalls[2].args[0], FAKE_COLLAB_CLI)
  assert.deepEqual(replyCalls[2].args.slice(1, 2), ['say'])
})

test('runQwenTurn：超长拒绝；会话 key 分离', async () => {
  reset()
  await assert.rejects(() => bridge.runQwenTurn({ dir: DIR, target: { workspace: WS, node: process.execPath, entry: FAKE_ENTRY }, roomId: 'owner-to-qwen', roomName: '私聊', from: '主人', text: 'x'.repeat(20000), privateRoom: true, maxChars: 1000 }), /过长/)
  assert.equal(bridge.qwenSessionKey({ roomId: 'owner-to-qwen', from: '主人' }), 'dm:owner-to-qwen:主人')
  assert.equal(bridge.qwenSessionKey({ roomId: 'owner-to-qwen', from: '阿衡' }), 'dm:owner-to-qwen:阿衡')
  assert.equal(bridge.qwenSessionKey({ roomId: 'default', from: '阿衡' }), 'room:default')
})

test('固定 target.sessionId：私聊/群聊/成员私聊都 --resume 同一条，不写 qwen-sessions.json', async () => {
  reset()
  const PIN = '11111111-2222-4333-8444-555555555555'
  const cfgPath = path.join(DIR, 'qwen.json')
  const savedCfg = fs.readFileSync(cfgPath, 'utf8')
  const statePath = path.join(DIR, 'qwen-sessions.json')
  let savedState = null
  try { savedState = fs.readFileSync(statePath, 'utf8') } catch { }
  const cfg = JSON.parse(savedCfg)
  cfg.targets.primary.sessionId = PIN
  fs.writeFileSync(cfgPath, JSON.stringify(cfg))
  fs.rmSync(statePath, { force: true })
  try {
    const { routes } = boot()
    const d = await say(routes, '@千问 群聊也走同一条')
    assert.equal(d.results[0].ok, true)
    const g = sidArg(qwenCalls[0].args)
    assert.equal(g.kind, 'resume')
    assert.equal(g.id, PIN)
    inbox({ id: 'q-pin-owner', room: 'owner-to-qwen', text: privateText('主人', '私聊也走同一条'), at: new Date().toISOString() })
    await wait(1700)
    const o = sidArg(qwenCalls[1].args)
    assert.equal(o.kind, 'resume')
    assert.equal(o.id, PIN)
    inbox({ id: 'q-pin-member', room: 'owner-to-qwen', from: '阿衡', text: privateText('阿衡', '成员私聊也走同一条'), at: new Date().toISOString() })
    await wait(1700)
    const m = sidArg(qwenCalls[2].args)
    assert.equal(m.kind, 'resume')
    assert.equal(m.id, PIN)
    assert.equal(qwenCalls.length, 3)
    assert.equal(fs.existsSync(statePath), false, '固定会话时不该再写 qwen-sessions.json')
  } finally {
    fs.writeFileSync(cfgPath, savedCfg)
    if (savedState !== null) fs.writeFileSync(statePath, savedState)
    else fs.rmSync(statePath, { force: true })
  }
})

test('安全默认：省略 approvalMode 时不自动审批（--approval-mode default）；显式 yolo 才传 yolo', async () => {
  reset()
  await bridge.runQwenTurn({ dir: DIR, target: { workspace: WS, node: process.execPath, entry: FAKE_ENTRY }, roomId: 'owner-to-qwen', roomName: '私聊', from: '主人', text: '你好', privateRoom: true })
  assert.equal(qwenCalls.length, 1)
  assert.equal(qwenCalls[0].args[qwenCalls[0].args.indexOf('--approval-mode') + 1], 'default')
  reset()
  await bridge.runQwenTurn({ dir: DIR, target: { workspace: WS, node: process.execPath, entry: FAKE_ENTRY, approvalMode: 'yolo' }, roomId: 'owner-to-qwen', roomName: '私聊', from: '主人', text: '你好', privateRoom: true })
  assert.equal(qwenCalls.length, 1)
  assert.equal(qwenCalls[0].args[qwenCalls[0].args.indexOf('--approval-mode') + 1], 'yolo')
})
