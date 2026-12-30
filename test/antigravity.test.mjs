import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-12-30：Gemini（Antigravity CLI / agy）桥的路由 / 固定会话 / 回退隔离 / 自动回传 / 失败边界
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-antigravity-'))
process.env.DSH_HOME = home
const DIR = path.join(home, 'collab')
fs.mkdirSync(DIR, { recursive: true })
const WS = path.join(home, 'ws')
fs.mkdirSync(WS, { recursive: true })
const FAKE_AGY = path.join(home, 'fake-agy.exe')
const FAKE_AGENTS_CLI = path.join(home, 'fake-agents-cli.mjs')
const FAKE_COLLAB_CLI = path.join(home, 'fake-collab-cli.mjs')
for (const f of [FAKE_AGY, FAKE_AGENTS_CLI, FAKE_COLLAB_CLI]) fs.writeFileSync(f, '// fake\n')

const geminiMember = { kind: 'antigravity', alias: 'Gemini', label: 'Gemini', target: 'primary' }
const rooms = { rooms: [
  { id: 'default', name: '群聊', members: [
    { kind: 'session', sessionId: 'fish', label: '鱼', alias: '鱼', cwd: '/x' },
    { kind: 'session', sessionId: 'lead', label: '阿衡', alias: '阿衡', cwd: '/y' },
    geminiMember,
  ] },
  { id: 'owner-to-gemini', name: '私聊', members: [geminiMember] },
] }
fs.writeFileSync(path.join(DIR, 'rooms.json'), JSON.stringify(rooms))

function writeAgCfg({ target: tOver = {}, ...over } = {}) {
  fs.writeFileSync(path.join(DIR, 'antigravity.json'), JSON.stringify({
    version: 1, enabled: true,
    targets: { primary: {
      workspace: WS, exe: FAKE_AGY,
      model: 'gemini-helium-high', dangerouslySkipPermissions: true, timeoutMs: 5000, maxChars: 12000, maxReplyChars: 8000,
      accountId: 'gemini', agentName: 'Gemini', agentsFrontCli: FAKE_AGENTS_CLI,
      ...tOver,
    } },
    allowAgents: true, agentCooldownMs: 0,
    ...over,
  }))
}
writeAgCfg()

const plugin = (await import('../lib/index.js')).default
const bridge = await import('../lib/antigravity-bridge.mjs')

let agyCalls = []
let replyCalls = []
let agyMode = 'ok'
let agyReplyText = 'GEMINI_OK'
function convArg(args) { const i = args.indexOf('--conversation'); return i >= 0 ? args[i + 1] : null }
bridge.setAntigravityRunner(async (exe, args, opts) => {
  if (exe === FAKE_AGY) {
    agyCalls.push({ exe, args, opts })
    const prev = convArg(args)
    if (agyMode === 'timeout') { const e = new Error('Command timed out'); e.killed = true; e.signal = 'SIGTERM'; throw e }
    if (agyMode === 'spawn') { const e = new Error('Command failed'); e.code = 1; e.stderr = 'boom'; throw e }
    const cid = prev || ('conv-' + agyCalls.length)
    if (agyMode === 'error') return { stdout: JSON.stringify({ conversation_id: cid, status: 'FAILED', error: 'agy error' }), stderr: '' }
    if (agyMode === 'garbage') return { stdout: 'not json', stderr: '' }
    if (agyMode === 'empty') return { stdout: JSON.stringify({ conversation_id: cid, status: 'SUCCESS', response: '' }), stderr: '' }
    return { stdout: JSON.stringify({ conversation_id: cid, status: 'SUCCESS', response: agyReplyText, num_turns: prev ? 2 : 1, usage: { input_tokens: 100, output_tokens: 5 } }), stderr: '' }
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
const statePath = path.join(DIR, 'antigravity-sessions.json')
function reset() { agyCalls = []; replyCalls = []; agyMode = 'ok'; agyReplyText = 'GEMINI_OK' }
const privateText = (from, text) => '@Gemini 【' + (from === '主人' ? '主人私聊 · 主人' : '成员私聊 · 来自 ' + from) + '】' + text + '\n\n（' + (from === '主人' ? '回主人' : '回 ' + from) + '：node "C:\\fake\\AgentsFront\\agent.mjs" ' + (from === '主人' ? 'to-owner' : 'dm-to ' + from) + ' --as gemini "<你的回复>"。这是私聊，不要用 collab.mjs say。）'

test('主人 @Gemini → 只投 Antigravity CLI（--no-server/-p/JSON/模型/跳过权限），sessionController 0 次，自动回群', async () => {
  reset()
  const { calls, routes } = boot()
  const d = await say(routes, '@Gemini 你好')
  assert.equal(d.ok, true)
  assert.equal(calls.length, 0, '不该 call sessionController')
  assert.equal(agyCalls.length, 1)
  const c = agyCalls[0]
  assert.equal(c.opts.cwd, WS)
  assert.ok(c.args.includes('--no-server'))
  assert.ok(c.args.includes('-p') && c.args.includes('--output-format'))
  assert.equal(c.args[c.args.indexOf('--output-format') + 1], 'json')
  assert.equal(c.args[c.args.indexOf('--model') + 1], 'gemini-helium-high')
  assert.ok(c.args.includes('--dangerously-skip-permissions'))
  const prompt = c.args[c.args.indexOf('-p') + 1]
  assert.match(prompt, /你好/); assert.match(prompt, /不要调用 to-owner/); assert.match(prompt, /Antigravity CLI/)
  assert.equal(convArg(c.args), null, '首轮不应带 --conversation')
  assert.ok(c.opts.env && c.opts.env.USERPROFILE, '要补 USERPROFILE 给 agy')
  assert.equal(d.results.length, 1); assert.equal(d.results[0].ok, true); assert.equal(d.results[0].kind, 'antigravity')
  assert.equal(replyCalls.length, 1)
  assert.deepEqual(replyCalls[0].args.slice(1, 4), ['say', '--room', 'default'])
  assert.equal(replyCalls[0].args[replyCalls[0].args.indexOf('--from') + 1], 'Gemini')
  assert.match(replyCalls[0].args[replyCalls[0].args.indexOf('--text') + 1], /GEMINI_OK/)
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(st.sessions['room:default'].sessionId, 'conv-1')
})

test('没点名 → 只投 DSH 成员；@Gemini你好 不误认 → 提示加空格，不广播', async () => {
  reset()
  const { calls, routes } = boot()
  await say(routes, '大家好')
  assert.equal(calls.length, 2)
  assert.equal(agyCalls.length, 0)
  const d = await say(routes, '@Gemini你好 你好')
  assert.equal(calls.length, 2)
  assert.equal(agyCalls.length, 0)
  assert.deepEqual(d.results, [])
  assert.ok(msgs().some((m) => m.kind === 'system' && /空格/.test(m.text)))
})

test('主人私聊（inbox owner-to-gemini）→ agy + to-owner 自动回主人；第二轮 --conversation 同一会话', async () => {
  reset(); fs.rmSync(statePath, { force: true })
  const { calls } = boot()
  inbox({ id: 'g-owner-1', room: 'owner-to-gemini', text: privateText('主人', '只回复测试'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(agyCalls.length, 1)
  assert.equal(convArg(agyCalls[0].args), null)
  assert.equal(replyCalls.length, 1)
  assert.equal(replyCalls[0].args[0], FAKE_AGENTS_CLI)
  assert.deepEqual(replyCalls[0].args.slice(1, 2), ['to-owner'])
  assert.match(replyCalls[0].args[2], /GEMINI_OK/)
  assert.equal(replyCalls[0].args[replyCalls[0].args.indexOf('--as') + 1], 'gemini')
  assert.ok(replyCalls[0].args.includes('--urgent'))
  const state1 = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(state1.sessions['dm:owner-to-gemini:主人'].sessionId, 'conv-1')
  inbox({ id: 'g-owner-2', room: 'owner-to-gemini', text: privateText('主人', '第二轮'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(agyCalls.length, 2)
  assert.equal(convArg(agyCalls[1].args), 'conv-1')
})

test('成员私聊（from 阿衡）→ 独立会话，dm-to 自动回阿衡（不带 --urgent）', async () => {
  reset(); fs.rmSync(statePath, { force: true })
  const { calls } = boot()
  inbox({ id: 'g-owner-x', room: 'owner-to-gemini', text: privateText('主人', '主人会话'), at: new Date().toISOString() })
  await wait(1700)
  inbox({ id: 'g-akan-1', room: 'owner-to-gemini', from: '阿衡', text: privateText('阿衡', '阿衡的问题'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(agyCalls.length, 2)
  assert.equal(convArg(agyCalls[0].args), null)
  assert.equal(convArg(agyCalls[1].args), null, '成员第一轮应是新会话')
  // 找成员那次：state 里应有 dm:owner-to-gemini:阿衡
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.ok(st.sessions['dm:owner-to-gemini:阿衡'], '成员私聊应单独存会话')
  assert.notEqual(st.sessions['dm:owner-to-gemini:阿衡'].sessionId, st.sessions['dm:owner-to-gemini:主人'].sessionId)
  const lastReply = replyCalls.at(-1)
  assert.deepEqual(lastReply.args.slice(1, 3), ['dm-to', '阿衡'])
  assert.equal(lastReply.args[lastReply.args.indexOf('--as') + 1], 'gemini')
  assert.ok(!lastReply.args.includes('--urgent'))
})

test('AI 点名 Gemini（allowAgents=false → 没送到；true → 投；非主人限流）', async () => {
  reset()
  writeAgCfg({ allowAgents: false })
  const { calls } = boot()
  outbox({ room: 'default', from: '阿衡', text: '@Gemini 帮我看看' })
  await wait(1700)
  assert.equal(calls.length, 0); assert.equal(agyCalls.length, 0)
  assert.ok(msgs().some((m) => m.kind === 'system' && /allowAgents/.test(m.text)))
  writeAgCfg()
  outbox({ room: 'default', from: '阿衡', text: '@Gemini 帮我看看' })
  await wait(1700)
  assert.equal(agyCalls.length, 1)
  assert.ok(msgs().filter((m) => m.kind === 'agent').at(-1).hops <= 5)
  writeAgCfg({ agentCooldownMs: 60000 })
  outbox({ room: 'default', from: '阿衡', text: '@Gemini 再来一次' })
  await wait(1700)
  assert.equal(agyCalls.length, 1, '冷却期内不该再调 agy')
  assert.ok(msgs().some((m) => m.kind === 'system' && /限流/.test(m.text)))
  writeAgCfg()
})

test('配置关闭 / 缺失 → 没送到，不广播', async () => {
  reset()
  writeAgCfg({ enabled: false })
  const { calls, routes } = boot()
  let d = await say(routes, '@Gemini 你好')
  assert.equal(calls.length, 0); assert.equal(agyCalls.length, 0)
  assert.equal(d.results[0].ok, false); assert.match(d.results[0].error, /未投递/)
  fs.rmSync(path.join(DIR, 'antigravity.json'), { force: true })
  d = await say(routes, '@Gemini 再试')
  assert.equal(agyCalls.length, 0)
  assert.equal(d.results[0].ok, false)
  writeAgCfg()
})

test('报错 / 坏 JSON / 无文字 → 失败回执 + 系统消息', async () => {
  for (const mode of ['error', 'garbage', 'empty']) {
    reset(); agyMode = mode
    const { routes } = boot()
    const d = await say(routes, '@Gemini 出错测试')
    assert.equal(d.results[0].ok, false, mode)
    assert.equal(replyCalls.length, 0, mode)
  }
  assert.ok(msgs().some((m) => m.kind === 'system' && /报告失败/.test(m.text)))
  assert.ok(msgs().some((m) => m.kind === 'system' && /不是可解析的 JSON/.test(m.text)))
  assert.ok(msgs().some((m) => m.kind === 'system' && /没有返回文字/.test(m.text)))
})

test('超时（主人私聊）→ 状态未知 + 给主人一条失败提示', async () => {
  reset(); agyMode = 'timeout'
  const { calls } = boot()
  inbox({ id: 'g-owner-timeout', room: 'owner-to-gemini', text: privateText('主人', '超时测试'), at: new Date().toISOString() })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(agyCalls.length, 1)
  assert.ok(msgs().some((m) => m.kind === 'system' && /状态未知/.test(m.text)))
  assert.equal(replyCalls.length, 1)
  assert.deepEqual(replyCalls[0].args.slice(1, 2), ['to-owner'])
  assert.match(replyCalls[0].args[2], /基米自动桥/)
})

test('固定 target.sessionId：群聊 / 主人私聊 / 成员私聊都 --conversation 同一条，不写 antigravity-sessions.json', async () => {
  reset()
  const PIN = '11111111-2222-4333-8444-555555555555'
  writeAgCfg({ target: { sessionId: PIN } })
  fs.rmSync(statePath, { force: true })
  try {
    const { routes } = boot()
    const d = await say(routes, '@Gemini 群聊也走同一条')
    assert.equal(d.results[0].ok, true)
    assert.equal(convArg(agyCalls[0].args), PIN)
    inbox({ id: 'g-pin-owner', room: 'owner-to-gemini', text: privateText('主人', '私聊也走同一条'), at: new Date().toISOString() })
    await wait(1700)
    assert.equal(convArg(agyCalls[1].args), PIN)
    inbox({ id: 'g-pin-member', room: 'owner-to-gemini', from: '阿衡', text: privateText('阿衡', '成员私聊也走同一条'), at: new Date().toISOString() })
    await wait(1700)
    assert.equal(convArg(agyCalls[2].args), PIN)
    assert.equal(agyCalls.length, 3)
    assert.equal(fs.existsSync(statePath), false, '固定会话时不该再写 antigravity-sessions.json')
  } finally { writeAgCfg() }
})

test('解析：JSON / 日志行夹杂 JSON / FAILED / 空 / 垃圾', () => {
  const ok = bridge.parseAntigravityOutput(JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: '收到\n', usage: { input_tokens: 10 } }))
  assert.equal(ok.ok, true); assert.equal(ok.text, '收到'); assert.equal(ok.sessionId, 'c1')
  const noisy = bridge.parseAntigravityOutput('some log line\n' + JSON.stringify({ conversation_id: 'c2', status: 'SUCCESS', response: 'hi' }) + '\ntrailing')
  assert.equal(noisy.ok, true); assert.equal(noisy.sessionId, 'c2'); assert.equal(noisy.text, 'hi')
  const failed = bridge.parseAntigravityOutput(JSON.stringify({ conversation_id: 'c3', status: 'FAILED', error: 'boom' }))
  assert.equal(failed.ok, false); assert.match(failed.error, /boom/)
  assert.equal(bridge.parseAntigravityOutput('').ok, false)
  assert.equal(bridge.parseAntigravityOutput('not json').ok, false)
  assert.equal(bridge.parseAntigravityOutput(JSON.stringify({ status: 'SUCCESS', response: '   ' })).ok, false)
})

test('buildAntigravityPrompt：私聊/群聊语气与安全提示；cleanAntigravityReply 安全截断；会话 key', () => {
  const g = bridge.buildAntigravityPrompt({ roomId: 'default', roomName: '群聊', from: '阿衡', text: '@Gemini 讲个笑话', privateRoom: false })
  assert.match(g, /外部内容/); assert.match(g, /不要调用 to-owner/); assert.match(g, /Antigravity CLI/)
  const p = bridge.buildAntigravityPrompt({ roomId: 'owner-to-gemini', roomName: '私聊', from: '主人', text: '你好', privateRoom: true })
  assert.match(p, /私聊：只回答发信人/)
  const clipped = bridge.cleanAntigravityReply('😀'.repeat(10), 3)
  assert.equal(Array.from(clipped).slice(0, 3).join(''), '😀😀😀')
  assert.match(clipped, /已截断/)
  assert.equal(bridge.antigravitySessionKey({ roomId: 'owner-to-gemini', from: '主人' }), 'dm:owner-to-gemini:主人')
  assert.equal(bridge.antigravitySessionKey({ roomId: 'owner-to-gemini', from: '阿衡' }), 'dm:owner-to-gemini:阿衡')
  assert.equal(bridge.antigravitySessionKey({ roomId: 'default', from: '阿衡' }), 'room:default')
})

test('deliverAntigravityReply 路由（owner / member / group）', async () => {
  reset()
  await bridge.deliverAntigravityReply({ node: process.execPath, agentsFrontCli: FAKE_AGENTS_CLI, collabCli: FAKE_COLLAB_CLI, accountId: 'gemini', agentName: 'Gemini', roomId: 'owner-to-gemini', from: '主人', text: '主人回复', privateRoom: true })
  await bridge.deliverAntigravityReply({ node: process.execPath, agentsFrontCli: FAKE_AGENTS_CLI, collabCli: FAKE_COLLAB_CLI, accountId: 'gemini', agentName: 'Gemini', roomId: 'owner-to-gemini', from: '阿衡', text: '成员回复', privateRoom: true })
  await bridge.deliverAntigravityReply({ node: process.execPath, agentsFrontCli: FAKE_AGENTS_CLI, collabCli: FAKE_COLLAB_CLI, accountId: 'gemini', agentName: 'Gemini', roomId: 'default', from: '阿衡', text: '群回复', privateRoom: false })
  assert.equal(replyCalls.length, 3)
  assert.equal(replyCalls[0].args[0], FAKE_AGENTS_CLI)
  assert.deepEqual(replyCalls[0].args.slice(1, 2), ['to-owner'])
  assert.equal(replyCalls[0].args[replyCalls[0].args.indexOf('--as') + 1], 'gemini')
  assert.ok(replyCalls[0].args.includes('--urgent'))
  assert.deepEqual(replyCalls[1].args.slice(1, 3), ['dm-to', '阿衡'])
  assert.equal(replyCalls[2].args[0], FAKE_COLLAB_CLI)
  assert.deepEqual(replyCalls[2].args.slice(1, 2), ['say'])
  assert.equal(replyCalls[2].args[replyCalls[2].args.indexOf('--from') + 1], 'Gemini')
})

test('runAntigravityTurn：超长拒绝；exe/工作区缺失报错', async () => {
  reset()
  await assert.rejects(() => bridge.runAntigravityTurn({ dir: DIR, target: { workspace: WS, exe: FAKE_AGY }, roomId: 'owner-to-gemini', roomName: '私聊', from: '主人', text: 'x'.repeat(20000), privateRoom: true, maxChars: 1000 }), /过长/)
  await assert.rejects(() => bridge.runAntigravityTurn({ dir: DIR, target: { workspace: WS, exe: path.join(home, 'nope.exe') }, roomId: 'default', roomName: '群聊', from: '阿衡', text: 'hi' }), /不存在/)
  await assert.rejects(() => bridge.runAntigravityTurn({ dir: DIR, target: { workspace: path.join(home, 'nows'), exe: FAKE_AGY }, roomId: 'default', roomName: '群聊', from: '阿衡', text: 'hi' }), /工作区不存在/)
})

test('安全默认：省略 dangerouslySkipPermissions 时不加跳过权限；显式 true 才加', async () => {
  reset()
  await bridge.runAntigravityTurn({ dir: DIR, target: { workspace: WS, exe: FAKE_AGY }, roomId: 'owner-to-gemini', roomName: '私聊', from: '主人', text: '你好', privateRoom: true })
  assert.equal(agyCalls.length, 1)
  assert.equal(agyCalls[0].args.includes('--dangerously-skip-permissions'), false)
  reset()
  await bridge.runAntigravityTurn({ dir: DIR, target: { workspace: WS, exe: FAKE_AGY, dangerouslySkipPermissions: false }, roomId: 'owner-to-gemini', roomName: '私聊', from: '主人', text: '你好', privateRoom: true })
  assert.equal(agyCalls[0].args.includes('--dangerously-skip-permissions'), false)
  reset()
  await bridge.runAntigravityTurn({ dir: DIR, target: { workspace: WS, exe: FAKE_AGY, dangerouslySkipPermissions: true }, roomId: 'owner-to-gemini', roomName: '私聊', from: '主人', text: '你好', privateRoom: true })
  assert.equal(agyCalls[0].args.includes('--dangerously-skip-permissions'), true)
})
