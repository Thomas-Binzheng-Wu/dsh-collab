/**
 * serve.mjs —— 群聊的浏览器入口（独立进程，127.0.0.1:47832）
 *
 * 为什么不在 DSH 里出页面：DSH 的信任栅栏会 403 掉所有非应用内请求
 * （dsh-bili-whale 的 settings.html 就是这么废掉的）。
 * 所以页面单独跑，数据仍然走同一个文件目录：
 *   人说  → 写 inbox.jsonl  → DSH 插件取件 → prompt() 进各会话
 *   AI 说 → 写 outbox.jsonl → DSH 插件取件 → messages.jsonl → 本服务轮询显示
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'collab')
const ROOMS = path.join(DIR, 'rooms.json')
const MSGS = path.join(DIR, 'messages.jsonl')
const INBOX = path.join(DIR, 'inbox.jsonl')
const PAGE = path.join(HERE, 'lib', 'page.html')
const PORT = Number(process.env.COLLAB_PORT || 47832)

const ensure = () => { try { fs.mkdirSync(DIR, { recursive: true }) } catch {} }
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)) }
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    try {
      const html = fs.readFileSync(PAGE, 'utf8')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
    } catch { res.writeHead(500); res.end('page.html 缺失') }
    return
  }
  if (url.pathname === '/api/state') { ensure(); json(res, 200, { ok: true, ...readJSON(ROOMS, { rooms: [] }) }); return }
  if (url.pathname === '/api/messages') {
    ensure()
    const room = url.searchParams.get('room') || ''
    const since = Number(url.searchParams.get('since') || 0)
    let all = []
    try {
      all = fs.readFileSync(MSGS, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch {}
    const out = all.filter((m) => m.seq > since && (!room || m.room === room))
    json(res, 200, { ok: true, messages: out.slice(-200), latest: all.length ? all[all.length - 1].seq : since })
    return
  }
  if (url.pathname === '/api/say' && req.method === 'POST') {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {}
      const text = String(body.text ?? '').trim()
      if (!text) { json(res, 400, { ok: false, error: '正文为空' }); return }
      ensure()
      const rooms = readJSON(ROOMS, { rooms: [{ id: 'default', name: '群聊', members: [] }] })
      const roomId = body.room || rooms.rooms?.[0]?.id || 'default'
      // 人的话：直接落进消息表（AI 侧由插件取 inbox 投递）
      const seq = nextSeq()
      const msg = { seq, room: roomId, from: '主人', kind: 'human', text: text.slice(0, 20000), at: new Date().toISOString() }
      fs.appendFileSync(MSGS, JSON.stringify(msg) + '\n')
      fs.appendFileSync(INBOX, JSON.stringify({ id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), room: roomId, text: msg.text, at: msg.at }) + '\n')
      json(res, 200, { ok: true, message: msg })
    })
    return
  }
  json(res, 404, { ok: false, error: 'not found' })
})

function nextSeq() {
  try {
    const lines = fs.readFileSync(MSGS, 'utf8').trim().split('\n').filter(Boolean)
    const last = JSON.parse(lines[lines.length - 1])
    return (last.seq ?? 0) + 1
  } catch { return 1 }
}

server.listen(PORT, '127.0.0.1', () => console.log('[collab] http://127.0.0.1:' + PORT + '/  (数据目录 ' + DIR + ')'))
