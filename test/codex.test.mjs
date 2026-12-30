import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 2026-12-23：Codex（GPT）桥接的路由 / 失败 / 边界测试
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-codex-'))
process.env.DSH_HOME = home
const DIR = path.join(home, 'collab')
fs.mkdirSync(DIR, { recursive: true })

const THREAD = '22222222-3333-4444-8555-666666666666'
const FAKE_EXE = process.execPath
const MESSAGE_ID = 'aaaaaaaa-1111-4111-8111-111111111111'

const rooms = { rooms: [{ id: 'default', name: '群聊', members: [
  { kind: 'session', sessionId: 'bili-whale', label: '鱼', alias: '鱼', cwd: 'C:/x' },
  { kind: 'session', sessionId: 'lead-session', label: '阿衡', alias: '阿衡', cwd: 'C:/y' },
  { kind: 'session', sessionId: 'akan-session', label: '阿勘', alias: '阿勘', cwd: 'E:/z' },
  { kind: 'codex', alias: 'GPT', label: 'GPT', target: 'primary' },
] }] }
fs.writeFileSync(path.join(DIR, 'rooms.json'), JSON.stringify(rooms))

function writeCfg(over = {}) {
  fs.writeFileSync(path.join(DIR, 'codex.json'), JSON.stringify({
    enabled: true,
    targets: { primary: { threadId: THREAD, exe: FAKE_EXE } },
    allowAgents: false, agentCooldownMs: 0, timeoutMs: 15000, maxChars: 8000,
    ...over,
  }))
}
writeCfg()

const plugin = (await import('../lib/index.js')).default
const bridge = await import('../lib/codex-bridge.mjs')

let codexCalls = []
let codexMode = 'ok'
bridge.setCodexRunner(async (exe, args, opts) => {
  codexCalls.push({ exe, args, opts })
  if (codexMode === 'ok') return { stdout: 'Queued message ' + MESSAGE_ID + ' for thread ' + THREAD + '.\n', stderr: '' }
  if (codexMode === 'fail') { const e = new Error('Command failed: codex queue ...'); e.code = 1; e.stderr = 'thread not found'; throw e }
  if (codexMode === 'timeout') { const e = new Error('Command timed out'); e.killed = true; e.signal = 'SIGTERM'; throw e }
  if (codexMode === 'garbage') return { stdout: 'ok', stderr: '' }
  if (codexMode === 'wrong') return { stdout: 'Queued message ' + MESSAGE_ID + ' for thread 99999999-9999-4999-8999-999999999999.\n', stderr: '' }
  throw new Error('bad mode')
})

let disposer = null
function boot() {
  try { disposer?.() } catch {}
  const calls = []; const routes = new Map()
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
async function say(routes, text) {
  const r = mkres()
  await routes.get('/dsh-collab/api/say').handler(mkreq('POST', { room: 'default', text }), r)
  return JSON.parse(r.body || '{}')
}
function msgs() {
  try { return fs.readFileSync(path.join(DIR, 'messages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const OUTBOX = path.join(DIR, 'outbox.jsonl')
const out = (obj) => fs.appendFileSync(OUTBOX, JSON.stringify(obj) + '\n')

function reset() { codexCalls = []; codexMode = 'ok'; writeCfg() }

test('主人 @GPT → 只投固定 Codex 会话，sessionController 0 次', async () => {
  reset()
  const { calls, routes } = boot()
  const d = await say(routes, '@GPT 你好')
  assert.equal(d.ok, true)
  assert.equal(calls.length, 0, '不该 call sessionController')
  assert.equal(codexCalls.length, 1)
  const c = codexCalls[0]
  assert.equal(c.exe, FAKE_EXE)
  assert.deepEqual(c.args.slice(0, 4), ['queue', '--thread', THREAD, '--message'])
  assert.match(c.args[4], /@GPT 你好/)
  assert.equal(c.opts.shell, false)
  assert.equal(d.results.length, 1)
  assert.equal(d.results[0].ok, true)
  assert.equal(d.results[0].messageId, MESSAGE_ID)
  assert.equal(d.results[0].threadId, THREAD)
})

test('主人没点名 → 三位 DSH 成员照旧全员，GPT 不收', async () => {
  reset()
  const { calls, routes } = boot()
  await say(routes, '开会了，都看一下')
  assert.equal(calls.length, 3)
  assert.equal(codexCalls.length, 0)
})

test('只在正文提到 GPT → 仍是 DSH 全员，GPT 不收', async () => {
  reset()
  const { calls, routes } = boot()
  await say(routes, '刚才那句 GPT 说得不错')
  assert.equal(calls.length, 3)
  assert.equal(codexCalls.length, 0)
})

test('@GPT @鱼 你好 → 只投 GPT，第二个名字只是正文', async () => {
  reset()
  const { calls, routes } = boot()
  const d = await say(routes, '@GPT @鱼 你好')
  assert.equal(calls.length, 0)
  assert.equal(codexCalls.length, 1)
  assert.equal(d.results[0].ok, true)
})

test('边界：@GPT2 / @GPT你好 不误认 → 提示加空格，不静默广播', async () => {
  reset()
  const { calls, routes } = boot()
  const a = await say(routes, '@GPT2 你好')
  const b = await say(routes, '@GPT你好')
  assert.equal(codexCalls.length, 0)
  assert.equal(calls.length, 0, '不能兜底广播给全员')
  assert.deepEqual(a.results, [])
  assert.deepEqual(b.results, [])
  assert.ok(msgs().some((m) => m.kind === 'system' && /空格/.test(m.text)))
})

test('桥接关闭 → 明确“没送到”，绝不改投 DSH 全员', async () => {
  reset()
  writeCfg({ enabled: false })
  const { calls, routes } = boot()
  const d = await say(routes, '@GPT 你好')
  assert.equal(codexCalls.length, 0)
  assert.equal(calls.length, 0)
  assert.equal(d.results[0].ok, false)
  assert.match(d.results[0].error, /未投递/)
  assert.ok(msgs().some((m) => m.kind === 'system' && /没送到 GPT/.test(m.text)))
  writeCfg()
})

test('CLI 失败 → 未投递，不广播', async () => {
  reset(); codexMode = 'fail'
  const { calls, routes } = boot()
  const d = await say(routes, '@GPT 你好')
  assert.equal(calls.length, 0)
  assert.equal(d.results[0].ok, false)
  assert.match(msgs().at(-1).text, /未投递/)
})

test('CLI 超时 → 状态未知，不广播', async () => {
  reset(); codexMode = 'timeout'
  const { calls, routes } = boot()
  const d = await say(routes, '@GPT 超时测试')
  assert.equal(calls.length, 0)
  assert.equal(d.results[0].ok, false)
  assert.match(msgs().at(-1).text, /状态未知/)
})

test('回执不明 / threadId 对不上 → 状态未知', async () => {
  reset(); codexMode = 'garbage'
  let { routes } = boot()
  await say(routes, '@GPT 乱回执')
  assert.match(msgs().at(-1).text, /状态未知/)
  codexMode = 'wrong'
  routes = boot().routes
  await say(routes, '@GPT 错线程')
  assert.match(msgs().at(-1).text, /状态未知/)
})

test('AI 点名 GPT 默认不放行（allowAgents=false）→ 没送到，不广播', async () => {
  reset()
  const { calls } = boot()
  out({ room: 'default', from: '鱼', text: '@GPT 你好' })
  await wait(1700)
  assert.equal(codexCalls.length, 0)
  assert.equal(calls.length, 0)
  assert.ok(msgs().some((m) => m.kind === 'system' && /allowAgents/.test(m.text)))
})

test('允许来源（allowAgents=true）→ AI 点名也只投 GPT，沿用跳数', async () => {
  reset(); writeCfg({ allowAgents: true })
  const { calls } = boot()
  out({ room: 'default', from: '阿衡', text: '@GPT 帮我看看' })
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(codexCalls.length, 1)
  assert.equal(msgs().filter((m) => m.kind === 'agent').at(-1).hops <= 5, true)
  writeCfg()
})

test('GPT 自己发 @GPT → 不唤醒自己', async () => {
  reset(); writeCfg({ allowAgents: true })
  boot()
  out({ room: 'default', from: 'GPT', text: '@GPT 自说自话' })
  await wait(1700)
  assert.equal(codexCalls.length, 0)
  writeCfg()
})

test('同 id 的 outbox 行重复 → 只投一次', async () => {
  reset(); writeCfg({ allowAgents: true })
  boot()
  out({ id: 'dup-1', room: 'default', from: '阿衡', text: '@GPT 只该一次' })
  out({ id: 'dup-1', room: 'default', from: '阿衡', text: '@GPT 只该一次' })
  await wait(1700)
  assert.equal(codexCalls.length, 1)
  writeCfg()
})

test('enqueueCodex：超长/空文本拒绝；回执解析', async () => {
  await assert.rejects(bridge.enqueueCodex({ exe: FAKE_EXE, threadId: THREAD, prompt: 'x'.repeat(9000), maxChars: 8000 }), /过长/)
  await assert.rejects(bridge.enqueueCodex({ exe: FAKE_EXE, threadId: THREAD, prompt: '   ' }), /为空/)
  const r = bridge.parseQueueReceipt('Queued message ' + MESSAGE_ID + ' for thread ' + THREAD + '.')
  assert.equal(r.messageId, MESSAGE_ID)
  assert.equal(r.threadId, THREAD)
})

test('独立页 inbox 的 @GPT → 同样只投 Codex', async () => {
  reset()
  const { calls } = boot()
  fs.appendFileSync(path.join(DIR, 'inbox.jsonl'), JSON.stringify({ id: 'inbox-gpt-1', room: 'default', text: '@GPT 独立页来的一条', at: new Date().toISOString() }) + '\n')
  await wait(1700)
  assert.equal(calls.length, 0)
  assert.equal(codexCalls.length, 1)
  assert.match(codexCalls[0].args[4], /独立页来的一条/)
})

test('配置缺失 → 没送到，不广播', async () => {
  reset()
  fs.rmSync(path.join(DIR, 'codex.json'), { force: true })
  const { calls, routes } = boot()
  const d = await say(routes, '@GPT 你好')
  assert.equal(calls.length, 0)
  assert.equal(codexCalls.length, 0)
  assert.equal(d.results[0].ok, false)
  writeCfg()
})
