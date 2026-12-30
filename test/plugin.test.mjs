import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-e2e-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', '--C-Users-x--', 'bili-whale'), { recursive: true })
fs.writeFileSync(path.join(home, 'sessions', '--C-Users-x--', 'bili-whale', 'session.v4.jsonl.zstd'), 'x')

const plugin = (await import('../lib/index.js')).default
const CLI = path.join(import.meta.dirname, '..', 'bin', 'collab.mjs')

function boot() {
  const routes = new Map(); const calls = []
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
    sessionController: { async prompt(a) { calls.push(a) } },
    effect: (fn) => fn(),
  }
  plugin.apply(ctx)
  return { routes, calls }
}
const req = (method, body, host = '127.0.0.1:1', url = '/') => ({
  method, url, headers: { host },
  async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) },
})
function res() { return { statusCode: 200, body: '', writeHead(s, h) { this.statusCode = s }, end(b) { this.body = b ?? '' } } }
const call = async (route, method, body, search = '') => { const r = res(); await route.handler(req(method, body, '127.0.0.1:1', '/x' + search), r); return { status: r.statusCode, data: JSON.parse(r.body || '{}') } }

test('默认房间存在，且能列出会话', async () => {
  const { routes } = boot()
  const { data } = await call(routes.get('/dsh-collab/api/state'), 'GET')
  assert.equal(data.ok, true)
  assert.equal(data.rooms[0].id, 'default')
  assert.ok(data.sessions.some((s) => s.sessionId === 'bili-whale'))
})

test('加成员后有人在群里说话会投递到那个会话', async () => {
  const { routes, calls } = boot()
  await call(routes.get('/dsh-collab/api/member'), 'POST', { room: 'default', sessionId: 'bili-whale', label: '鱼' })
  const { data } = await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '@鱼 你在吗' })
  assert.equal(data.ok, true)
  assert.equal(data.results.length, 1)
  assert.equal(data.results[0].ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'bili-whale')
  assert.match(calls[0].content[0].text, /@鱼 你在吗/)
  assert.match(calls[0].content[0].text, /collab\.mjs/)
})

test('AI 用 CLI 说话 → 插件取件 → 网页能看到', async () => {
  const { routes } = boot()
  execFileSync(process.execPath, [CLI, 'say', '--text', '我在。刚看完晒秋。'], { env: { ...process.env, DSH_HOME: home } })
  const { data } = await call(routes.get('/dsh-collab/api/messages'), 'GET', undefined, '?room=default&since=0')
  const texts = data.messages.map((m) => m.text)
  assert.ok(texts.some((t) => t.includes('刚看完晒秋')), '取件后消息里应该有 AI 那句')
})

test('取件是幂等的：同一批不会被读两遍', async () => {
  const { routes } = boot()
  execFileSync(process.execPath, [CLI, 'say', '--text', '只说一次'], { env: { ...process.env, DSH_HOME: home } })
  const a = await call(routes.get('/dsh-collab/api/messages'), 'GET', undefined, '?room=default&since=0')
  const b = await call(routes.get('/dsh-collab/api/messages'), 'GET', undefined, '?room=default&since=0')
  assert.equal(a.data.messages.filter((m) => m.text === '只说一次').length >= 1, true)
  assert.equal(b.data.messages.filter((m) => m.text === '只说一次').length, a.data.messages.filter((m) => m.text === '只说一次').length)
})

test('移除成员后不再投递', async () => {
  const { routes, calls } = boot()
  await call(routes.get('/dsh-collab/api/member'), 'POST', { room: 'default', sessionId: 'bili-whale', label: '鱼' })
  await call(routes.get('/dsh-collab/api/member'), 'POST', { room: 'default', sessionId: 'bili-whale', remove: true })
  const { data } = await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '没人听' })
  assert.equal(data.results.length, 0)
  assert.equal(calls.length, 0)
})

test('空消息与非回环被挡', async () => {
  const { routes } = boot()
  const a = await call(routes.get('/dsh-collab/api/say'), 'POST', { room: 'default', text: '   ' })
  assert.equal(a.status, 400)
  const r = res(); await routes.get('/dsh-collab/api/say').handler(req('POST', { room: 'default', text: 'x' }, '10.0.0.5:1'), r)
  assert.equal(r.statusCode, 403)
})
