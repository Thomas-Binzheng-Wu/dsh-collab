/**
 * dsh-collab v0.2 —— 本机群聊（你 + 任意 DSH 会话）
 *
 * 方向 A（人 → AI）：网页里打字 → sessionController.prompt() 投递进各成员的会话
 * 方向 B（AI → 群）：agent 跑 bin/collab.mjs say "..." → 写进 outbox.jsonl
 *                   → 本插件每 1.5 秒取件 → 落进消息表 → 网页轮询看到
 *
 * 为什么用文件队列而不是 HTTP：DSH 的 Web 端口带鉴权，进程外调用会 401；
 * 而插件本身跑在宿主里，读文件零成本。
 *
 * 存储：~/.dsh/collab/{rooms.json, messages.jsonl, outbox.jsonl}
 */
import fs from 'node:fs'
import { gateStatus, GATE_UNAVAILABLE } from './gate.mjs'
import { readCodexConfig, buildCodexPrompt, enqueueCodex, findCodexExe } from './codex-bridge.mjs'
import { readQwenConfig, runQwenTurn, deliverQwenReply, qwenNodeExe } from './qwen-bridge.mjs'
import { readAntigravityConfig, runAntigravityTurn, deliverAntigravityReply, antigravityNodeExe } from './antigravity-bridge.mjs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = path.join(HOME, 'collab')
const ROOMS = path.join(DIR, 'rooms.json')
const MESSAGES = path.join(DIR, 'messages.jsonl')
const OUTBOX = path.join(DIR, 'outbox.jsonl')
const INBOX = path.join(DIR, 'inbox.jsonl')
const PAGE = path.join(HERE, 'page.html')
const CLI = path.join(HERE, '..', 'bin', 'collab.mjs')

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function ensureDir() {
  try { fs.mkdirSync(DIR, { recursive: true }) } catch { }
}

function readRooms() {
  ensureDir()
  try { return JSON.parse(fs.readFileSync(ROOMS, 'utf8')) } catch { return { rooms: [] } }
}
function writeRooms(v) { ensureDir(); fs.writeFileSync(ROOMS, JSON.stringify(v, null, 2)) }

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7)

function appendMessage(m) {
  ensureDir()
  fs.appendFileSync(MESSAGES, JSON.stringify(m) + '\n')
  return m
}

function readMessages(room, since = 0) {
  try {
    const lines = fs.readFileSync(MESSAGES, 'utf8').split('\n').filter(Boolean)
    const out = []
    for (const l of lines) {
      let m; try { m = JSON.parse(l) } catch { continue }
      if (m.seq > since && (!room || m.room === room)) out.push(m)
    }
    return out
  } catch { return [] }
}

function nextSeq() {
  try {
    const lines = fs.readFileSync(MESSAGES, 'utf8').trim().split('\n')
    const last = JSON.parse(lines[lines.length - 1])
    return (last.seq ?? 0) + 1
  } catch { return 1 }
}

const inboxBusyFiles = new Set()

export default {
  name: 'dsh-collab',
  inject: ['sessionController', 'webServer', 'connection'],
  apply(ctx) {
    // 2026-11-20：整个 apply 包在 try/catch 里 —— 插件坏了最多是它自己不工作，
    //   不能让一个可选插件把宿主拖下去（2026-11-19 崩过一次，代价是卸掉所有插件）。
    try {
    function isLoopback(req) {
      const host = String(req.headers?.host ?? '').toLowerCase().split(':')[0]
      return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
    }
    // 2026-12-13：admit() 内部要读 connection.authentication；从没声明它的上下文读会抛
    //   "cannot get property ... without inject"，栅栏把抛错当拒绝 → 每条 API 都 403。
    //   用一个声明了 connection + connection.authentication 的作用域来读（照 dshmarket）。
    let gateCtx
    try {
      ctx.inject(['connection', 'connection.authentication'], (scoped) => {
        gateCtx = scoped
        return () => { if (gateCtx === scoped) gateCtx = undefined }
      })
    } catch { gateCtx = undefined }
    const connectionForGate = () => {
      try {
        const scope = gateCtx ?? ctx
        return scope.get ? (scope.get('connection') || scope.connection) : undefined
      } catch { return undefined }
    }
    let gateErrLogged = false
    const logGateError = (err) => {
      if (gateErrLogged) return
      gateErrLogged = true
      try {
        ensureDir()
        fs.appendFileSync(path.join(DIR, 'plugin-error.log'),
          new Date().toISOString() + ' gate-error: ' + String(err && err.stack ? err.stack : err).slice(0, 400) + '\n')
      } catch {}
    }

    function rejected(req, res) {
      if (!isLoopback(req)) { json(res, 403, { ok: false, error: '只接受本机回环访问' }); return true }
      try {
        // 2026-12-13：DSH 0.2.3 起 requestRejection → admit，两代都认（见 lib/gate.mjs）
        const code = gateStatus(connectionForGate(), req, { onError: logGateError })
        if (code === undefined) return false
        if (code === GATE_UNAVAILABLE) {
          json(res, 503, { ok: false, error: '信任栅栏不可用，拒绝访问' }); return true
        }
        res.statusCode = code
        res.end()
        return true
      } catch { json(res, 503, { ok: false, error: '信任栅栏异常，拒绝访问' }); return true }
    }

    async function readBody(req, limit = 256 * 1024) {
      const chunks = []
      let n = 0
      for await (const c of req) { n += c.length; if (n > limit) throw new Error('请求体过大'); chunks.push(c) }
      return Buffer.concat(chunks).toString('utf8')
    }

    // 把 human 的话投递给房间里的每个会话成员
    // 2026-11-25 主人定：群里人多了，上限 3 → 5（第 6 跳被拦，hops 0–5 都能叫醒）
    const MAX_HOPS = 5

    // 链条状态（房间级）：最后一跳是第几跳 + 什么时候 → 空闲超过 CHAIN_IDLE 就自动归零
    const CHAIN_IDLE = 2 * 60 * 1000
    const CHAIN = path.join(DIR, 'chain.json')
    function readChain() { try { return JSON.parse(fs.readFileSync(CHAIN, 'utf8')) } catch { return {} } }
    function writeChain(v) { ensureDir(); try { fs.writeFileSync(CHAIN, JSON.stringify(v, null, 2)) } catch { } }
    const aliasOf = (m) => String(m.alias || m.label || m.sessionId)

    // 2026-11-25 主人定 + 三票表决：**只有开头是 @ 才叫醒**，且只认第一个名字。
    //   · 判断前先 trim 前导空白/换行，取第一个非空白字符（我们发消息常带空行）。
    //   · 正文中间出现的 @ 只是文字 —— 讨论语法、举例子都不会误触。
    //   · 只认第一个名字：「@鱼 阿勘 …」也只叫鱼；要叫两个人就分两条发。
    //   · 开头 @ 了不存在的名字 → 不命中（AI 侧只落库；人侧兜底全员）。
    const MENTION_TAIL = /^[\s，,。.:：;；、！!？?）)】\]」』"'"']/
    function sessionsOf(room) { return (room.members ?? []).filter((m) => m.kind === 'session') }
    // 2026-12-23：kind='codex' 的外部成员（GPT）也能被点名 —— 但它不在 DSH 的“全员广播”名单里。
    function nameablesOf(room) { return (room.members ?? []).filter((m) => m.kind === 'session' || m.kind === 'codex' || m.kind === 'qwen' || m.kind === 'antigravity') }
    function mentionOf(room, text) {
      const head = String(text ?? '').replace(/^\s+/, '')
      if (!head.startsWith('@')) return []
      const rest = head.slice(1)
      // 长名字优先，避免「阿衡2」被当成「阿衡」
      const sorted = nameablesOf(room).slice().sort((a, b) => aliasOf(b).length - aliasOf(a).length)
      for (const m of sorted) {
        const a = aliasOf(m)
        if (!a || !rest.startsWith(a)) continue
        const after = rest.slice(a.length)
        if (after === '' || MENTION_TAIL.test(after)) return [m]
      }
      return []
    }
    // 人说话：没点名 → 全员（房间默认行为）；点了名 → 只叫被点到的
    function targetsFor(room, text) {
      const hit = mentionOf(room, text)
      return hit.length ? hit : sessionsOf(room)
    }

    // 2026-12-23：'@GPT你好' / '@GPT2' 这种“像点名但没边界”的写法 → 不匹配，
    //   但不能静默兜底成全员广播；返回可疑的 alias 让 dispatch 给一句提示。
    function suspectGptName(room, text) {
      const head = String(text ?? '').replace(/^\s+/, '')
      if (!head.startsWith('@')) return null
      const rest = head.slice(1)
      for (const m of nameablesOf(room)) {
        if (m.kind !== 'codex' && m.kind !== 'qwen' && m.kind !== 'antigravity') continue
        const a = aliasOf(m)
        if (a && rest.length > a.length && rest.startsWith(a)) return a
      }
      return null
    }

    // ── 2026-12-23 · Codex（GPT）桥接 ─────────────────────────────
    //   @GPT → 固定 Codex thread（codex.exe queue）。不走 sessionController，
    //   也不在未点名时被广播（sessionsOf 里没有 kind='codex'）。
    let codexLastAt = new Map()
    let codexChain = Promise.resolve()

    async function dispatchCodex(room, member, text, { from, hops }) {
      const alias = aliasOf(member)
      const fail = (msg, status) => {
        const t = (status ? '[' + status + '] ' : '') + String(msg)
        try {
          appendMessage({ seq: nextSeq(), room: room.id, from: '系统', kind: 'system',
            text: '没送到 ' + alias + '：' + t.slice(0, 240), at: new Date().toISOString() })
        } catch { }
        return { kind: 'codex', alias, ok: false, status: status || null, error: t }
      }
      const cfg = readCodexConfig(DIR)
      if (!cfg || cfg.enabled !== true) return fail('codex 桥接没开（codex.json 的 enabled 不是 true）', '未投递')
      if (from !== '主人' && cfg.allowAgents !== true) return fail('这个来源还不能点名 GPT（codex.json 的 allowAgents 未开）', '未投递')
      const tname = member.target || 'primary'
      const t = cfg.targets && cfg.targets[tname]
      if (!t || !t.threadId) return fail('codex 目标配置缺失：' + tname, '未投递')
      if (from !== '主人') {
        const cool = Number(cfg.agentCooldownMs ?? 60000)
        const last = codexLastAt.get(alias) || 0
        if (cool > 0 && Date.now() - last < cool) return fail('限流：刚叫过 GPT，' + Math.ceil((cool - (Date.now() - last)) / 1000) + ' 秒后再试', '未投递')
      }
      let exe = t.exe
      if (!exe || !fs.existsSync(exe)) exe = findCodexExe() || exe
      if (!exe || !fs.existsSync(exe)) return fail('找不到 codex.exe（配置的路径不存在，也没有自动找到）', '未投递')
      const prompt = buildCodexPrompt({ roomId: room.id, roomName: room.name || room.id, from, text, cliPath: CLI })
      const timeoutMs = Number(cfg.timeoutMs ?? 15000)
      const maxChars = Number(cfg.maxChars ?? 8000)
      const task = codexChain.then(() => enqueueCodex({ exe, threadId: t.threadId, prompt, timeoutMs, maxChars }))
      codexChain = task.then(() => { }, () => { })
      try {
        const out = await task
        codexLastAt.set(alias, Date.now())
        const chain = readChain(); chain[room.id] = { hops, at: Date.now() }; writeChain(chain)
        return { kind: 'codex', alias, ok: true, messageId: out.messageId, threadId: out.threadId }
      } catch (e) {
        const status = e && e.status ? e.status : '未投递'
        return fail((e && e.message) || e, status)
      }
    }

    // ── 2026-12-29 · Qwen Code 桥接（千问；主人授权全自动，不走白龙复核） ─────────────
    //   @千问 / 私聊 owner-to-qwen → Qwen Code CLI（无界面、--output-format json、--approval-mode 由配置决定，默认 default）；
    //   会话按「私聊发信人 / 群聊房间」分开；最终文字由桥自动发回（主人→to-owner，成员→dm-to，群→collab say）。
    //   不在 sessionsOf 里，不会被未点名的全员广播。
    let qwenLastAt = new Map()
    let qwenChain = Promise.resolve()
    function qwenLog(line) {
      try { ensureDir(); fs.appendFileSync(path.join(DIR, 'qwen.log'), new Date().toISOString() + ' ' + line + '\n') } catch { }
    }
    async function dispatchQwen(room, member, text, { from, hops }) {
      const alias = aliasOf(member)
      const privateRoom = room.id === 'owner-dm' || String(room.id).startsWith('owner-to-')
      const fail = (msg, status) => {
        const t = (status ? '[' + status + '] ' : '') + String(msg)
        try {
          appendMessage({ seq: nextSeq(), room: room.id, from: '系统', kind: 'system',
            text: '没送到 ' + alias + '：' + t.slice(0, 240), at: new Date().toISOString() })
        } catch { }
        qwenLog('fail room=' + room.id + ' from=' + from + ' status=' + (status || '-') + ' err=' + String(msg).slice(0, 300))
        return { kind: 'qwen', alias, ok: false, status: status || null, error: t }
      }
      const cfg = readQwenConfig(DIR)
      if (!cfg || cfg.enabled !== true) return fail('qwen 桥接没开（qwen.json 的 enabled 不是 true）', '未投递')
      if (from !== '主人' && cfg.allowAgents !== true) return fail('这个来源还不能点名千问（qwen.json 的 allowAgents 未开）', '未投递')
      const tname = member.target || 'primary'
      const t = cfg.targets && cfg.targets[tname]
      if (!t) return fail('qwen 目标配置缺失：' + tname, '未投递')
      if (from !== '主人') {
        const cool = Number(cfg.agentCooldownMs ?? 60000)
        const last = qwenLastAt.get(alias) || 0
        if (cool > 0 && Date.now() - last < cool) return fail('限流：刚叫过千问，' + Math.ceil((cool - (Date.now() - last)) / 1000) + ' 秒后再试', '未投递')
      }
      const timeoutMs = Number(t.timeoutMs ?? cfg.timeoutMs ?? 180000)
      const maxChars = Number(t.maxChars ?? cfg.maxChars ?? 12000)
      const agentName = t.agentName || alias || '千问'
      const task = qwenChain.then(() => runQwenTurn({
        dir: DIR, target: t, roomId: room.id, roomName: room.name || room.id, from, text,
        agentName: alias || agentName, privateRoom, maxChars, timeoutMs,
      }))
      qwenChain = task.then(() => { }, () => { })
      let out
      try { out = await task } catch (e) {
        const status = e && e.status ? e.status : '未投递'
        const errMsg = (e && e.message) || String(e)
        if (from === '主人' && privateRoom) {
          try {
            await deliverQwenReply({
              node: qwenNodeExe(t), agentsFrontCli: t.agentsFrontCli, collabCli: CLI,
              accountId: t.accountId || 'qwen', agentName, roomId: room.id, from,
              text: '千问自动桥：这次没跑成功：' + String(errMsg).slice(0, 160), privateRoom, maxChars: 500,
            })
          } catch { }
        }
        return fail(errMsg, status)
      }
      try {
        await deliverQwenReply({
          node: qwenNodeExe(t), agentsFrontCli: t.agentsFrontCli, collabCli: CLI,
          accountId: t.accountId || 'qwen', agentName, roomId: room.id, from, text: out.text, privateRoom,
          maxChars: Number(t.maxReplyChars ?? 8000),
        })
      } catch (e) {
        return fail('千问已回答，但回复送达失败：' + ((e && e.message) || e), e && e.status ? e.status : '未投递')
      }
      qwenLastAt.set(alias, Date.now())
      const chain = readChain(); chain[room.id] = { hops, at: Date.now() }; writeChain(chain)
      qwenLog('ok room=' + room.id + ' from=' + from + ' session=' + (out.sessionId || '-') + ' resumed=' + !!out.resumed + ' chars=' + Array.from(String(out.text || '')).length)
      return { kind: 'qwen', alias, ok: true, sessionId: out.sessionId || null, resumed: !!out.resumed }
    }

    // ── 2026-12-30 · Gemini（Antigravity CLI / agy）桥接 ─────────────────────────────
    //   @基米（别名 Gemini）/ 私聊 owner-to-gemini → agy --no-server -p ... --output-format json（--conversation <id> 续聊）；
    //   最终文字由桥自动发回（主人→to-owner --as gemini --urgent；成员→dm-to；群→collab say --from 基米）。
    //   不在 sessionsOf 里，不会被未点名的全员广播。
    let antigravityLastAt = new Map()
    let antigravityChain = Promise.resolve()
    function antigravityLog(line) {
      try { ensureDir(); fs.appendFileSync(path.join(DIR, 'antigravity.log'), new Date().toISOString() + ' ' + line + '\n') } catch { }
    }
    async function dispatchAntigravity(room, member, text, { from, hops }) {
      const alias = aliasOf(member)
      const privateRoom = room.id === 'owner-dm' || String(room.id).startsWith('owner-to-')
      const fail = (msg, status) => {
        const t = (status ? '[' + status + '] ' : '') + String(msg)
        try {
          appendMessage({ seq: nextSeq(), room: room.id, from: '系统', kind: 'system',
            text: '没送到 ' + alias + '：' + t.slice(0, 240), at: new Date().toISOString() })
        } catch { }
        antigravityLog('fail room=' + room.id + ' from=' + from + ' status=' + (status || '-') + ' err=' + String(msg).slice(0, 300))
        return { kind: 'antigravity', alias, ok: false, status: status || null, error: t }
      }
      const cfg = readAntigravityConfig(DIR)
      if (!cfg || cfg.enabled !== true) return fail('antigravity 桥接没开（antigravity.json 的 enabled 不是 true）', '未投递')
      if (from !== '主人' && cfg.allowAgents !== true) return fail('这个来源还不能点名基米（antigravity.json 的 allowAgents 未开）', '未投递')
      const tname = member.target || 'primary'
      const t = cfg.targets && cfg.targets[tname]
      if (!t) return fail('antigravity 目标配置缺失：' + tname, '未投递')
      if (from !== '主人') {
        const cool = Number(cfg.agentCooldownMs ?? 60000)
        const last = antigravityLastAt.get(alias) || 0
        if (cool > 0 && Date.now() - last < cool) return fail('限流：刚叫过基米，' + Math.ceil((cool - (Date.now() - last)) / 1000) + ' 秒后再试', '未投递')
      }
      const timeoutMs = Number(t.timeoutMs ?? cfg.timeoutMs ?? 180000)
      const maxChars = Number(t.maxChars ?? cfg.maxChars ?? 12000)
      const agentName = t.agentName || alias || '基米'
      const task = antigravityChain.then(() => runAntigravityTurn({
        dir: DIR, target: t, roomId: room.id, roomName: room.name || room.id, from, text,
        agentName: alias || agentName, privateRoom, maxChars, timeoutMs,
      }))
      antigravityChain = task.then(() => { }, () => { })
      let out
      try { out = await task } catch (e) {
        const status = e && e.status ? e.status : '未投递'
        const errMsg = (e && e.message) || String(e)
        if (from === '主人' && privateRoom) {
          try {
            await deliverAntigravityReply({
              node: antigravityNodeExe(t), agentsFrontCli: t.agentsFrontCli, collabCli: CLI,
              accountId: t.accountId || 'gemini', agentName, roomId: room.id, from,
              text: '基米自动桥：这次没跑成功：' + String(errMsg).slice(0, 160), privateRoom, maxChars: 500,
            })
          } catch { }
        }
        return fail(errMsg, status)
      }
      try {
        await deliverAntigravityReply({
          node: antigravityNodeExe(t), agentsFrontCli: t.agentsFrontCli, collabCli: CLI,
          accountId: t.accountId || 'gemini', agentName, roomId: room.id, from, text: out.text, privateRoom,
          maxChars: Number(t.maxReplyChars ?? 8000),
        })
      } catch (e) {
        return fail('基米已回答，但回复送达失败：' + ((e && e.message) || e), e && e.status ? e.status : '未投递')
      }
      antigravityLastAt.set(alias, Date.now())
      const chain = readChain(); chain[room.id] = { hops, at: Date.now() }; writeChain(chain)
      antigravityLog('ok room=' + room.id + ' from=' + from + ' session=' + (out.sessionId || '-') + ' resumed=' + !!out.resumed + ' chars=' + Array.from(String(out.text || '')).length)
      return { kind: 'antigravity', alias, ok: true, sessionId: out.sessionId || null, resumed: !!out.resumed }
    }

    async function dispatch(room, text, opts = {}) {
      const sc = ctx.sessionController
      const from = opts.from || '主人'
      const hops = Number(opts.hops ?? 0)
      let targets = opts.targets
      if (!targets) {
        const hit = mentionOf(room, text)
        if (hit.length) targets = hit
        else {
          const suspect = suspectGptName(room, text)
          if (suspect) {
            appendMessage({ seq: nextSeq(), room: room.id, from: '系统', kind: 'system',
              text: '没送到：@' + suspect + ' 后面要跟空格或标点（例：@' + suspect + ' 你好）—— 这句没有投给任何人。', at: new Date().toISOString() })
            return []
          }
          targets = sessionsOf(room)
        }
      }
      const results = []
      const atMs = Number.isFinite(Number(opts.atMs)) ? Number(opts.atMs) : null
      for (const m of targets) {
        const headAlias = aliasOf(m)
        if (!opts.force) {
          // 每个目标发放前重新读 work-state（前面 await 期间别人可能刚进入/离开 working）
          const info = readWorkStateInfo()
          const cand = info.ok ? memberHoldCandidate(m, info, atMs, Date.now()) : null
          if (cand) {
            try {
              holdEntry({ account: cand.account, scope: 'group', room: room.id, roomName: room.name || room.id, from, text, hops, member: { ...m }, at: (atMs !== null ? new Date(atMs).toISOString() : new Date().toISOString()), cycle: cand.cycle, currentlyWorking: cand.currentlyWorking })
            } catch (e) {
              warnHeld('group-hold', e)
              results.push({ kind: m.kind || 'session', alias: headAlias, sessionId: m.sessionId || null, ok: false, error: '暂存队列不可用：' + String((e && e.message) || e).slice(0, 160) })
              continue
            }
            results.push({ kind: m.kind || 'session', alias: headAlias, sessionId: m.sessionId || null, held: true, account: cand.account, ok: false })
            continue
          }
        }
        if (m.kind === 'codex') {
          results.push(await dispatchCodex(room, m, text, { from, hops }))
          continue
        }
        if (m.kind === 'qwen') {
          results.push(await dispatchQwen(room, m, text, { from, hops }))
          continue
        }
        if (m.kind === 'antigravity') {
          results.push(await dispatchAntigravity(room, m, text, { from, hops }))
          continue
        }
        const alias = aliasOf(m)
        const hint = [
          '【群聊 · ' + room.name + '】' + from + '：' + text,
          '',
          '（这是本机协作台的群聊，不是日常会话。要回到群里说话，运行：',
          '  node "' + CLI.replace(/\\/g, '/') + '" say --room ' + room.id + ' --from ' + alias + ' --text "你要说的话"',
          '要叫醒谁，就把 @' + (room.members ?? []).filter((x) => aliasOf(x) !== alias).map(aliasOf).join(' 或 @') + ' 写在**开头**（@ 前面不能有别的字符）。',
          '只认开头第一个名字；正文中间的 @ 只是文字。叫两个人就分两条发；开头不写 @ 就只落库，不叫醒任何人。',
          '只发你要说的内容，不要复述这段说明，也不要调用 bili.mjs、不要写日记。）',
        ].join('\n')
        if (!sc || typeof sc.prompt !== 'function') { results.push({ sessionId: m.sessionId, ok: false, error: 'sessionController 不可用' }); continue }
        try { await sc.create({ sessionId: m.sessionId, cwd: m.cwd || os.homedir() }) } catch { }
        try {
          await sc.prompt({
            requestId: 'collab-' + newId(),
            sessionId: m.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: hint.toWellFormed ? hint.toWellFormed() : hint }],
          }, new AbortController().signal)
          const chain = readChain()
          chain[room.id] = { hops, at: Date.now() }
          writeChain(chain)
          results.push({ sessionId: m.sessionId, ok: true })
        } catch (e) {
          const msg = String(e?.message ?? e)
          results.push({ sessionId: m.sessionId, ok: false, error: msg })
          try {
            ensureDir()
            fs.appendFileSync(path.join(DIR, 'dispatch.log'), new Date().toISOString() + ' ' + m.sessionId + ' 投递失败: ' + msg + '\n')
            appendMessage({ seq: nextSeq(), room: room.id, from: '系统', kind: 'system',
              text: '没送到 ' + (m.label ?? m.sessionId) + '：' + msg.slice(0, 160), at: new Date().toISOString() })
          } catch { }
        }
      }
      return results
    }

    // 2026-12-23：队列原来的 read → writeFile('') 会吞掉并发追加的行。
    //   takeQueue: 先 rename 把文件整个“拿走”再读，读完用 wx 补一个空的占位文件。
    function takeQueue(file) {
      try {
        const tmp = file + '.take-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
        fs.renameSync(file, tmp)
        const raw = fs.readFileSync(tmp, 'utf8')
        try { fs.unlinkSync(tmp) } catch { }
        try { fs.writeFileSync(file, '', { flag: 'wx' }) } catch { }
        return raw
      } catch { return '' }
    }
    // 稳定的消息 id：同一条被取两次也只投一次（内存里记最近 2000 个）
    const seenQueueIds = new Set()
    function isDuplicateQueueId(m) {
      if (!m || !m.id) return false
      if (seenQueueIds.has(m.id)) return true
      seenQueueIds.add(m.id)
      if (seenQueueIds.size > 2000) { const it = seenQueueIds.values().next().value; seenQueueIds.delete(it) }
      return false
    }

    // 2026-12-28（白龙审查 P1-1 / P1-2）：inbox 消费回执 + 持久去重，给 Agents 前端「备忘录」这类发送方对账。
    //   回执只记 id / room / ok / 原因 / 收件目标数量，不写正文；ok=true 的 id 持久记住，重启后同 id 不再重复投。
    const RECEIPTS = path.join(DIR, 'inbox-receipts.jsonl')
    const RECEIPT_ERRORS = path.join(DIR, 'inbox-receipts-errors.log')
    function noteReceiptError(what, e) {
      try {
        ensureDir()
        fs.appendFileSync(RECEIPT_ERRORS, new Date().toISOString() + ' ' + what + ': ' + String((e && e.message) || e) + '\n')
      } catch { }
    }
    const seenInboxIds = new Set()
    const inFlightInboxIds = new Set()
    // 2026-12-28 第三轮复核：按 deliveryId 协调（成功过 / 在飞），避免同一条提醒被不同 attempt 重复分发
    const seenDeliveryOk = new Set()
    const inFlightDeliveryIds = new Set()
    let inboxReceiptsLoaded = false
    function loadInboxReceipts() {
      if (inboxReceiptsLoaded) return
      inboxReceiptsLoaded = true
      let raw
      try { raw = fs.readFileSync(RECEIPTS, 'utf8') } catch (e) {
        if (!(e && e.code === 'ENOENT')) noteReceiptError('read', e)
        return
      }
      for (const l of raw.split('\n')) {
        if (!l.trim()) continue
        try {
          const r = JSON.parse(l)
          if (r && r.ok === true) {
            if (r.id) seenInboxIds.add(String(r.id))
            const did0 = r.deliveryId || r.id
            if (did0) seenDeliveryOk.add(String(did0))
          }
        } catch (e) { noteReceiptError('parse-line', e) }
      }
      // 2026-12-28 第二轮复核：不再截断到 5000 个——全部成功 id 都留着，重启后同 id 不重投。
    }
    function writeInboxReceipt(id, patch) {
      try {
        ensureDir()
        fs.appendFileSync(RECEIPTS, JSON.stringify({ id: id || null, at: new Date().toISOString(), ...patch }) + '\n')
      } catch (e) { noteReceiptError('write', e) }
    }

    // ── 工作钩子（AgentsFront 写 work-state.json）+ 工作中暂存队列（本插件写 held.json）──
    //   收件人 working（有效 lease，且校验口径与 AgentsFront validateWorkState 一致）时不 dispatch、不叫醒；
    //   暂存消息按到达时间/工作周期归属；working→idle 只释放最早 1 条（周期进度持久化在 held.cycleSeen）。
    //   work-state / held.json 读不懂或坏数据：新消息照常直投、旧暂存不误释放、坏 held 拒写保原件并告警。
    const WORK_STATE = path.join(DIR, 'work-state.json')
    const HELD = path.join(DIR, 'held.json')
    const HELD_ERRORS = path.join(DIR, 'held-errors.log')
    const INBOX_BATCH_PREFIX = 'inbox.jsonl.batch-'
    const WORK_MAX_TTL_MS = 24 * 60 * 60 * 1000
    const HELD_STATUSES = ['held', 'releasing', 'failed', 'unknown']
    function warnHeld(what, e) {
      try {
        ensureDir()
        fs.appendFileSync(HELD_ERRORS, new Date().toISOString() + ' ' + what + ': ' + String((e && e.message) || e).slice(0, 400) + '\n')
      } catch { }
    }
    const ownKey = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k)
    const setOwnKey = (o, k, v) => { Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true }) }
    const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
    const validDateStr = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v))
    function normWorkPath(p) { try { return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase() } catch { return String(p ?? '').toLowerCase() } }

    // 与 AgentsFront core/presence.mjs validateWorkState 同一口径（少一个字段/坏 lease.id 都算无效记录）。
    function validateWorkRecord(rec) {
      if (!isPlainObj(rec)) return '记录不是对象'
      if (rec.state !== 'working' && rec.state !== 'idle') return 'state 不合法'
      if (!validDateStr(rec.since)) return 'since 不合法'
      if (!validDateStr(rec.updatedAt)) return 'updatedAt 不合法'
      if (!Array.isArray(rec.keys) || rec.keys.some((k) => typeof k !== 'string')) return 'keys 不合法'
      if (!Array.isArray(rec.leases)) return 'leases 不合法'
      if (rec.label !== undefined && rec.label !== null && typeof rec.label !== 'string') return 'label 不合法'
      if (!Number.isSafeInteger(rec.cycle) || rec.cycle < 0) return 'cycle 不合法'
      if (!Array.isArray(rec.intervals)) return 'intervals 不合法'
      for (const iv of rec.intervals) {
        if (!isPlainObj(iv)) return 'intervals 元素不合法'
        if (!Number.isSafeInteger(iv.cycle) || iv.cycle < 0) return 'interval.cycle 不合法'
        if (!validDateStr(iv.startedAt) || !validDateStr(iv.endedAt)) return 'interval 时间不合法'
        if (Date.parse(iv.startedAt) > Date.parse(iv.endedAt)) return 'interval 起止颠倒'
      }
      for (const l of rec.leases) {
        if (!isPlainObj(l)) return 'lease 不是对象'
        if (typeof l.id !== 'string' || !l.id) return 'lease.id 不合法'
        if (!validDateStr(l.startedAt) || !validDateStr(l.updatedAt) || !validDateStr(l.expiresAt)) return 'lease 时间不合法'
        if (!Number.isSafeInteger(l.ttlMs) || l.ttlMs <= 0 || l.ttlMs > WORK_MAX_TTL_MS) return 'lease.ttlMs 不合法'
        if (l.label !== undefined && l.label !== null && typeof l.label !== 'string') return 'lease.label 不合法'
      }
      if (rec.state === 'working' && rec.leases.length === 0) return 'working 却没有 lease'
      return null
    }
    function readWorkStateInfo(nowMs = Date.now()) {
      let raw
      try { raw = fs.readFileSync(WORK_STATE, 'utf8') }
      catch (e) {
        if (e && e.code === 'ENOENT') return { ok: true, exists: false, accounts: new Map() }
        return { ok: false, error: '读不了工作钩子状态文件', accounts: new Map() }
      }
      let j
      try { j = JSON.parse(raw) } catch { return { ok: false, error: '工作钩子状态文件不是合法 JSON', accounts: new Map() } }
      if (!isPlainObj(j) || j.version !== 1 || !isPlainObj(j.accounts)) return { ok: false, error: '工作钩子状态文件格式不对', accounts: new Map() }
      const accounts = new Map()
      for (const [id, rec] of Object.entries(j.accounts)) {
        const err = validateWorkRecord(rec)
        if (err) { accounts.set(id, { valid: false, error: err, working: false, keys: new Set(), cycle: 0, intervals: [], since: null, state: null }); continue }
        const active = rec.leases.filter((l) => Date.parse(l.expiresAt) > nowMs)
        const working = rec.state === 'working' && active.length > 0
        const maxExp = active.length ? Math.max(...active.map((l) => Date.parse(l.expiresAt))) : null
        accounts.set(id, {
          valid: true, state: rec.state, working, expired: rec.state === 'working' && active.length === 0,
          cycle: rec.cycle, since: rec.since, updatedAt: rec.updatedAt, keys: new Set(rec.keys),
          leases: active, maxExpiresAt: maxExp,
          intervals: rec.intervals.map((iv) => ({ cycle: iv.cycle, startedAt: Date.parse(iv.startedAt), endedAt: Date.parse(iv.endedAt) })),
        })
      }
      return { ok: true, exists: true, accounts }
    }
    function memberWorkKeys(m) {
      const keys = []
      if (!m || typeof m !== 'object') return keys
      if (m.kind === 'session') {
        const sid = typeof m.sessionId === 'string' ? m.sessionId.trim() : ''
        const cwd = typeof m.cwd === 'string' ? m.cwd.trim() : ''
        // 有 sessionId 就只认强标识，不拿工作区兜底（防止同工作区把别的会话也暂存）
        if (sid) keys.push('session:' + sid)
        else if (cwd) keys.push('ws:' + normWorkPath(cwd))
      } else if (m.kind === 'codex' || m.kind === 'qwen' || m.kind === 'antigravity') {
        keys.push('bridge:' + m.kind + ':' + String(m.target || 'primary'))
      }
      return keys
    }
    // 某条消息到达时刻/当前是否属于该账号的工作区间：当前有效 working，或到达时间落在已结束/已过期的工作区间里。
    function accountHoldsRecord(rec, atMs, nowMs) {
      if (!rec || !rec.valid) return false
      if (rec.working) return true
      if (!Number.isFinite(atMs)) return false
      for (const iv of rec.intervals) if (atMs >= iv.startedAt && atMs <= iv.endedAt) return true
      if (rec.state === 'working' && rec.maxExpiresAt !== null) {
        const st = Date.parse(rec.since)
        if (Number.isFinite(st) && atMs >= st && atMs <= rec.maxExpiresAt) return true
      }
      return false
    }
    function memberHoldCandidate(m, info, atMs, nowMs) {
      const keys = memberWorkKeys(m)
      if (!keys.length) return null
      const hits = []
      for (const [id, rec] of info.accounts) if (rec.valid && keys.some((k) => rec.keys.has(k))) hits.push(id)
      if (hits.length !== 1) return null
      const rec = info.accounts.get(hits[0])
      return accountHoldsRecord(rec, atMs, nowMs) ? { account: hits[0], cycle: rec.cycle, currentlyWorking: rec.working } : null
    }
    function inboxHoldTarget(room, info, atMs, nowMs) {
      if (!room || typeof room.id !== 'string' || !room.id.startsWith('owner-to-')) return null
      const acct = room.id.slice('owner-to-'.length)
      if (!acct || !info.ok) return null
      const rec = info.accounts.get(acct)
      if (!rec || !rec.valid || !accountHoldsRecord(rec, atMs, nowMs)) return null
      return { account: acct, cycle: rec.cycle, currentlyWorking: rec.working }
    }

    // ── held.json（version 1；只由本插件写；AgentsFront 只读显示）──
    //   working: 账号 → bool（最近观察到的 working，仅参考）；cycleSeen: 账号 → 已消费到的周期号；items: 暂存消息。
    function emptyHeldStore() { return { version: 1, working: {}, cycleSeen: {}, items: [] } }
    function validHeldShape(j) {
      if (!isPlainObj(j) || j.version !== 1 || !Array.isArray(j.items) || !isPlainObj(j.working) || !isPlainObj(j.cycleSeen)) return false
      if (Object.values(j.working).some((v) => typeof v !== 'boolean')) return false
      if (Object.values(j.cycleSeen).some((v) => !Number.isSafeInteger(v) || v < 0)) return false
      return j.items.every((it) => isPlainObj(it) && typeof it.id === 'string' && typeof it.account === 'string' && typeof it.text === 'string' && (it.status === undefined || HELD_STATUSES.includes(it.status)))
    }
    function readHeldStoreStrict() {
      let raw
      try { raw = fs.readFileSync(HELD, 'utf8') }
      catch (e) {
        if (e && e.code === 'ENOENT') return { ok: true, store: emptyHeldStore() }
        return { ok: false, error: '读不了 held.json：' + String((e && e.message) || e) }
      }
      let j
      try { j = JSON.parse(raw) } catch { return { ok: false, error: 'held.json 不是合法 JSON（保留原件，不覆盖）' } }
      if (!validHeldShape(j)) return { ok: false, error: 'held.json 格式或版本不支持（需要 version:1；保留原件，不覆盖）' }
      return { ok: true, store: { version: 1, working: { ...j.working }, cycleSeen: { ...j.cycleSeen }, items: j.items.map((x) => ({ ...x })) } }
    }
    function writeHeldStore(store) {
      ensureDir()
      // 坏文件/旧版本拒写保原件：写前确认现有文件可按 v1 解析
      const chk = readHeldStoreStrict()
      if (!chk.ok) throw new Error('held.json 不可用（' + chk.error + '），拒绝覆盖')
      const tmp = HELD + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
      try {
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), working: store.working || {}, cycleSeen: store.cycleSeen || {}, items: store.items || [] }, null, 2) + '\n')
        fs.renameSync(tmp, HELD)
      } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { } }
    }
    const newHeldId = () => 'held-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)
    function heldInboxMatch(st, id, did) {
      if (!st || !Array.isArray(st.items)) return false
      return st.items.some((x) => x.inbox && ((id && x.inbox.id && String(x.inbox.id) === id) || (did && x.inbox.deliveryId && String(x.inbox.deliveryId) === did)))
    }
    function holdEntry(item) {
      const r = readHeldStoreStrict()
      if (!r.ok) throw new Error(r.error)
      const st = r.store
      if (item.inbox && heldInboxMatch(st, item.inbox.id ? String(item.inbox.id) : null, item.inbox.deliveryId ? String(item.inbox.deliveryId) : null)) return { dup: true }
      const now = new Date().toISOString()
      const rec = {
        id: newHeldId(),
        heldAt: now,
        at: typeof item.at === 'string' && item.at ? item.at : now,
        account: item.account,
        scope: item.scope === 'group' ? 'group' : 'dm',
        room: item.room || '',
        roomName: item.roomName || '',
        from: item.from || '',
        text: item.text,
        hops: Number(item.hops || 0),
        member: item.member || null,
        inbox: item.inbox || null,
        status: 'held',
        cycle: Number.isSafeInteger(item.cycle) ? item.cycle : 0,
      }
      st.items.push(rec)
      setOwnKey(st.working, item.account, !!item.currentlyWorking)
      if (!ownKey(st.cycleSeen, item.account)) setOwnKey(st.cycleSeen, item.account, Math.max(0, rec.cycle - 1))
      writeHeldStore(st)
      return { item: rec }
    }

    // 取件：agent 写进 outbox 的话 → 消息表；带 @ 就继续往下传（有跳数上限）
    async function drainOutbox() {
      ensureDir()
      const raw = takeQueue(OUTBOX)
      if (!raw.trim()) return 0
      let n = 0
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        let m; try { m = JSON.parse(line) } catch { continue }
        if (isDuplicateQueueId(m)) continue
        const rooms = readRooms()
        const room = (rooms.rooms ?? []).find((r) => r.id === (m.room ?? rooms.rooms?.[0]?.id ?? 'default'))
        if (!room) continue
        const text = String(m.text ?? '').toWellFormed ? String(m.text ?? '').toWellFormed() : String(m.text ?? '')
        const sender = String(m.from ?? 'AI')
        // 这条回话对应第几跳：发件人上次被投递时记的跳数 + 1
        // 2026-11-20：按房间算 —— 上一跳之后 2 分钟内还有人来往才算同一条链，
        //   超过就当作"上一轮对话已经结束"，从 0 重新开始（主人要求）。
        const chain = readChain()
        const prev = chain[room.id]
        const fresh = !prev || Date.now() - (prev.at ?? 0) > CHAIN_IDLE
        const hops = fresh ? 0 : Number(prev.hops ?? 0) + 1
        chain[room.id] = { hops, at: Date.now() }
        writeChain(chain)
        const msg = appendMessage({ seq: nextSeq(), room: room.id, from: sender, kind: 'agent', text, at: new Date().toISOString(), hops })
        n++
        // 2026-12-23：自己 @ 自己不算叫醒（GPT 自己发 '@GPT' 不唤醒自己）
        const targets = mentionOf(room, text).filter((t) => aliasOf(t) !== sender)   // 开头不是 @ → 空数组
        if (!targets.length) continue                     // 只落库，不叫醒（避免互相刷）
        if (hops > MAX_HOPS) {
          appendMessage({ seq: nextSeq(), room: room.id, from: '系统', kind: 'system',
            text: '链太长（已经 ' + hops + ' 跳），这条没叫醒谁 —— 要接话请主人 @ 一下', at: new Date().toISOString() })
          continue
        }
        try { await dispatch(room, text, { from: sender, hops, targets, atMs: Number.isFinite(Date.parse(m.at ?? '')) ? Date.parse(m.at) : Number.isFinite(Date.parse(msg.at ?? '')) ? Date.parse(msg.at) : null }) } catch { }
      }
      return n
    }

    const disposers = []
    const route = (kind, pathname, handler) => {
      disposers.push(ctx.webServer.register({
        kind, path: pathname,
        handler: async (req, res) => {
          if (rejected(req, res)) return
          try { await handler(req, res) } catch (e) {
            try { json(res, 400, { ok: false, error: String(e?.message ?? e) }) } catch { }
          }
        },
      }))
    }

    // 页面（与 DSH 同源 → 浏览器已带鉴权）
    route('exact', '/dsh-collab/', (req, res) => {
      let html = '<!doctype html><meta charset="utf-8"><title>群聊</title><p>page.html 缺失</p>'
      try { html = fs.readFileSync(PAGE, 'utf8') } catch { }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
    })

    route('exact', '/dsh-collab/api/ping', (req, res) => {
      json(res, 200, { ok: true, name: 'dsh-collab', version: '0.2.0', dir: DIR, cli: CLI })
    })

    route('exact', '/dsh-collab/api/state', (req, res) => {
      drainOutbox()
      json(res, 200, { ok: true, ...readRooms(), sessions: listSessions() })
    })

    route('exact', '/dsh-collab/api/messages', (req, res) => {
      drainOutbox()
      const u = new URL(req.url, 'http://x')
      const room = u.searchParams.get('room') || ''
      const since = Number(u.searchParams.get('since') || 0)
      const all = readMessages(room, since)
      json(res, 200, { ok: true, messages: all.slice(-200), latest: all.length ? all[all.length - 1].seq : since })
    })

    route('exact', '/dsh-collab/api/say', async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false }); return }
      const body = JSON.parse(await readBody(req) || '{}')
      const text = String(body.text ?? '').trim()
      if (!text) { json(res, 400, { ok: false, error: '正文为空' }); return }
      const rooms = readRooms()
      const roomId = body.room || rooms.rooms?.[0]?.id
      const room = (rooms.rooms ?? []).find((r) => r.id === roomId)
      if (!room) { json(res, 404, { ok: false, error: '房间不存在' }); return }
      const msg = appendMessage({ seq: nextSeq(), room: room.id, from: '主人', kind: 'human', text: text.slice(0, 20000), at: new Date().toISOString() })
      const results = await dispatch(room, text, { atMs: Number.isFinite(Date.parse(msg.at ?? '')) ? Date.parse(msg.at) : null })
      json(res, 200, { ok: true, message: msg, results })
    })

    route('exact', '/dsh-collab/api/rooms', async (req, res) => {
      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}')
        const name = String(body.name ?? '').trim() || '新群'
        const rooms = readRooms()
        rooms.rooms = rooms.rooms ?? []
        const room = { id: newId(), name, members: body.sessionId ? [{ kind: 'session', sessionId: String(body.sessionId), label: String(body.label ?? body.sessionId) }] : [] }
        rooms.rooms.push(room)
        writeRooms(rooms)
        json(res, 200, { ok: true, room }); return
      }
      json(res, 200, { ok: true, ...readRooms() })
    })

    route('exact', '/dsh-collab/api/member', async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false }); return }
      const body = JSON.parse(await readBody(req) || '{}')
      const rooms = readRooms()
      const room = (rooms.rooms ?? []).find((r) => r.id === body.room)
      if (!room) { json(res, 404, { ok: false, error: '房间不存在' }); return }
      room.members = room.members ?? []
      if (body.remove) {
        // 2026-12-23：不能拿“缺失的 sessionId”删掉没有 sessionId 的 codex 成员
        if (body.sessionId) room.members = room.members.filter((m) => m.sessionId !== body.sessionId)
        else if (body.alias) room.members = room.members.filter((m) => aliasOf(m) !== String(body.alias))
        else { json(res, 400, { ok: false, error: 'remove 需要 sessionId 或 alias' }); return }
      } else if (body.sessionId && !room.members.some((m) => m.sessionId === body.sessionId)) {
        room.members.push({ kind: 'session', sessionId: String(body.sessionId), label: String(body.label ?? body.sessionId) })
      }
      writeRooms(rooms)
      json(res, 200, { ok: true, room })
    })

    // 取件（人的方向）：独立服务写的 inbox.jsonl → 投进各成员会话
    // 2026-12-28 第二轮复核：回执带 deliveryId；await 前占 inFlight（挂起时同 id 不重复分发）；
    // 透传 codex 的「状态未知」（回执 unknown:true，发送方不该自动重投）；成功 id 持久记住（不截断）。
    // ── inbox 批次（可恢复）：inbox.jsonl 整批 rename 成 batch 文件后再逐行处理；已解决的行才移出 batch ──
    function inboxBatchFiles() { try { return fs.readdirSync(DIR).filter((f) => f.startsWith(INBOX_BATCH_PREFIX)).sort() } catch { return [] } }
    function takeInboxBatch() {
      try {
        const target = path.join(DIR, INBOX_BATCH_PREFIX + Date.now().toString(36) + '-' + process.pid + '-' + Math.random().toString(36).slice(2, 6))
        fs.renameSync(INBOX, target)
        try { fs.writeFileSync(INBOX, '', { flag: 'wx' }) } catch { }
        return target
      } catch { return null }
    }
    function writeBatchFile(file, lines) {
      try {
        if (!lines.length) { try { fs.unlinkSync(file) } catch { }; return }
        const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
        fs.writeFileSync(tmp, lines.join('\n') + '\n')
        fs.renameSync(tmp, file)
      } catch (e) { warnHeld('batch-write', e) }
    }

    async function dispatchInboxEntry(m, room, from, { force = false, atMs = null } = {}) {
      const id = m && m.id ? String(m.id) : null
      const did = m && m.deliveryId ? String(m.deliveryId) : null
      const receipt = (patch) => writeInboxReceipt(id, { deliveryId: did, ...patch })
      if (!force) {
        const hs = readHeldStoreStrict()
        if (!hs.ok) {
          warnHeld('inbox-held-store', hs.error)
          receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: '暂存队列不可用，消息保留在待恢复批次' })
          return { delivered: false, outcome: 'error', error: 'held-store' }
        }
        if (heldInboxMatch(hs.store, id, did)) {
          receipt({ room: room.id, ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存（空闲后提醒第一条）' })
          return { held: true, outcome: 'held' }
        }
      }
      if (id) inFlightInboxIds.add(id)
      if (did) inFlightDeliveryIds.add(did)
      try {
        const results = await dispatch(room, String(m.text ?? ''), { from, hops: 0, force, atMs })
        const list = Array.isArray(results) ? results : []
        const heldRes = list.filter((r) => r && r.held)
        const actual = list.filter((r) => r && !r.held)
        if (!actual.length && heldRes.length) {
          receipt({ room: room.id, ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存（空闲后提醒第一条）' })
          return { held: true, outcome: 'held' }
        }
        if (!actual.length) {
          receipt({ room: room.id, ok: false, reason: 'no-target', error: '没有可投递的目标（点名没命中或房间成员为空）' })
          return { delivered: false, outcome: 'failed', error: '没有可投递的目标（点名没命中或房间成员为空）' }
        }
        const ok = actual.every((r) => r && r.ok)
        if (ok) {
          if (id) seenInboxIds.add(id)
          if (did) seenDeliveryOk.add(did)
          const patch = { room: room.id, ok: true, recipients: actual.length, detail: actual.map((r) => String((r && (r.alias || r.sessionId || r.kind)) || '?')).slice(0, 20) }
          if (heldRes.length) patch.held = heldRes.length
          receipt(patch)
          return { delivered: true, held: heldRes.length > 0, outcome: 'success' }
        }
        const failed = actual.filter((r) => !r || !r.ok)
        const unknown = failed.some((r) => r && (r.unknown === true || r.status === '状态未知'))
        const errs = failed.map((r) => String((r && (r.alias || r.sessionId)) || '') + '：' + String((r && r.error) || '未知错误')).join('；').slice(0, 400)
        if (unknown) receipt({ room: room.id, ok: false, unknown: true, reason: 'unknown', error: errs || '投递状态未知' })
        else receipt({ room: room.id, ok: false, reason: 'dispatch-failed', error: errs || '分发失败' })
        return { delivered: false, outcome: unknown ? 'unknown' : 'failed', error: errs || (unknown ? '投递状态未知' : '分发失败') }
      } catch (e) {
        receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: String((e && e.message) || e).slice(0, 400) })
        return { delivered: false, outcome: 'unknown', error: String((e && e.message) || e).slice(0, 400) }
      } finally {
        if (id) inFlightInboxIds.delete(id)
        if (did) inFlightDeliveryIds.delete(did)
      }
    }

    // 返回 { resolved }：resolved=false 的行留在可恢复批次，下一轮/重启后重试（坏 held 拒写保原件）。
    async function processInboxLine(m) {
      const id = m && m.id ? String(m.id) : null
      const did = m && m.deliveryId ? String(m.deliveryId) : null
      const receipt = (patch) => writeInboxReceipt(id, { deliveryId: did, ...patch })
      if (id && (seenInboxIds.has(id) || inFlightInboxIds.has(id))) return { resolved: true, outcome: 'dup' }
      if (did && seenDeliveryOk.has(did)) {
        if (id) seenInboxIds.add(id)
        receipt({ room: m.room ?? null, ok: false, reason: 'already-delivered', error: '同一 deliveryId 已有成功回执，跳过重复尝试' })
        return { resolved: true, outcome: 'already-delivered' }
      }
      if (did && inFlightDeliveryIds.has(did)) {
        if (id) seenInboxIds.add(id)
        receipt({ room: m.room ?? null, ok: false, unknown: true, reason: 'in-flight', error: '同一 deliveryId 的另一次尝试正在进行中，跳过重复尝试' })
        return { resolved: true, outcome: 'in-flight' }
      }
      const rooms = readRooms()
      const room = (rooms.rooms ?? []).find((r) => r.id === (m.room ?? rooms.rooms?.[0]?.id ?? 'default'))
      if (!room) {
        receipt({ room: m.room ?? null, ok: false, reason: 'no-room', error: '房间不存在：' + String(m.room ?? '') })
        return { resolved: true, outcome: 'no-room' }
      }
      const at = Date.parse(m.at ?? '')
      if (Number.isFinite(at) && Date.now() - at > 10 * 60 * 1000) {
        appendMessage({ seq: nextSeq(), room: room.id, from: '系统', kind: 'system',
          text: '这条没送到（等了 ' + Math.round((Date.now() - at) / 60000) + ' 分钟，超过 10 分钟）', at: new Date().toISOString() })
        receipt({ room: room.id, ok: false, reason: 'expired', error: '积压超过 10 分钟（等了 ' + Math.round((Date.now() - at) / 60000) + ' 分钟）' })
        return { resolved: true, outcome: 'expired' }
      }
      const from = (typeof m.from === 'string' && m.from.trim()) ? m.from.trim() : '主人'
      const hs = readHeldStoreStrict()
      if (!hs.ok) {
        warnHeld('inbox-held-store', hs.error)
        receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: '暂存队列不可用，消息保留在待恢复批次' })
        return { resolved: false, outcome: 'held-store-error' }
      }
      // 全局核对：同 id / deliveryId 已在暂存队列（哪怕这次是重试/其他路径）→ 不再直投
      if (heldInboxMatch(hs.store, id, did)) {
        receipt({ room: room.id, ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存（空闲后提醒第一条）' })
        return { resolved: true, outcome: 'held-dup' }
      }
      const now = Date.now()
      const info = readWorkStateInfo(now)
      if (info.ok) {
        const target = inboxHoldTarget(room, info, Number.isFinite(at) ? at : null, now)
        if (target) {
          try {
            holdEntry({ account: target.account, scope: 'dm', room: room.id, roomName: room.name || room.id, from, text: String(m.text ?? ''), hops: 0, at: (typeof m.at === 'string' && m.at ? m.at : ''), member: (room.members && room.members[0]) || null, inbox: m, cycle: target.cycle, currentlyWorking: target.currentlyWorking })
          } catch (e) {
            warnHeld('inbox-hold', e)
            receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: '暂存队列写入失败，消息保留在待恢复批次' })
            return { resolved: false, outcome: 'hold-failed' }
          }
          receipt({ room: room.id, ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存（空闲后提醒第一条）' })
          return { resolved: true, outcome: 'held' }
        }
      }
      const res = await dispatchInboxEntry(m, room, from, { force: false, atMs: Number.isFinite(at) ? at : null })
      return { resolved: true, outcome: res.outcome || (res.delivered ? 'delivered' : 'unknown') }
    }

    async function processInboxBatch(file) {
      let raw
      try { raw = fs.readFileSync(file, 'utf8') } catch { return 0 }
      const lines = raw.split('\n').filter((l) => l.trim())
      if (!lines.length) { try { fs.unlinkSync(file) } catch { }; return 0 }
      let delivered = 0
      const remaining = []
      for (const line of lines) {
        let m
        try { m = JSON.parse(line) } catch { warnHeld('bad-inbox-json', '跳过一行无法解析的 inbox 行'); continue }
        if (!m || typeof m !== 'object' || Array.isArray(m)) { warnHeld('bad-inbox-line', '跳过一行不是对象的 inbox 行'); continue }
        let res
        try { res = await processInboxLine(m) } catch (e) { warnHeld('inbox-line', e); remaining.push(line); continue }
        if (!(res && res.resolved)) remaining.push(line)
        else if (res.outcome === 'delivered') delivered++
      }
      if (remaining.length) writeBatchFile(file, remaining)
      else { try { fs.unlinkSync(file) } catch { } }
      return delivered
    }

    async function drainInbox() {
      ensureDir()
      loadInboxReceipts()
      takeInboxBatch()
      let n = 0
      for (const f of inboxBatchFiles()) {
        if (inboxBusyFiles.has(f)) continue
        inboxBusyFiles.add(f)
        try { n += await processInboxBatch(path.join(DIR, f)) } finally { inboxBusyFiles.delete(f) }
      }
      return n
    }

    function heldOrder(a, b) {
      const ta = Date.parse(a.at || a.heldAt || '') || 0
      const tb = Date.parse(b.at || b.heldAt || '') || 0
      if (ta !== tb) return ta - tb
      return (Date.parse(a.heldAt || '') || 0) - (Date.parse(b.heldAt || '') || 0)
    }
    // 释放前核对目标：session 按 sessionId 强标识（alias/cwd 改了也认）；桥按 kind+target+alias；私聊还要求房间账号与唯一成员。
    function sameTargetMember(orig, cur) {
      if (!orig || !cur || orig.kind !== cur.kind) return false
      if (cur.kind === 'session') {
        const aSid = typeof orig.sessionId === 'string' ? orig.sessionId.trim() : ''
        const bSid = typeof cur.sessionId === 'string' ? cur.sessionId.trim() : ''
        if (aSid || bSid) return aSid === bSid
        return String(orig.cwd || '') === String(cur.cwd || '') && aliasOf(orig) === aliasOf(cur)
      }
      if (cur.kind === 'codex' || cur.kind === 'qwen' || cur.kind === 'antigravity') {
        return String(orig.target || 'primary') === String(cur.target || 'primary') && aliasOf(orig) === aliasOf(cur)
      }
      return aliasOf(orig) === aliasOf(cur)
    }
    function validateHeldDmTarget(item, room) {
      if (!room) return '房间不存在：' + String(item.room || '')
      const rid = String(item.room || '')
      if (!rid.startsWith('owner-to-')) return '不是私聊房间：' + rid
      const acct = rid.slice('owner-to-'.length)
      if (acct !== item.account) return '房间账号与暂存目标不一致（' + acct + ' ≠ ' + String(item.account) + '）'
      const members = Array.isArray(room.members) ? room.members : []
      if (members.length !== 1) return '私聊房间当前成员不是唯一一个（' + members.length + ' 个），目标有歧义'
      if (!item.member || !sameTargetMember(item.member, members[0])) return '私聊目标已变化（原目标与当前唯一成员不一致）'
      return null
    }
    async function releaseHeldInbox(item) {
      const m = item.inbox
      if (!m || typeof m !== 'object') return { outcome: 'failed', error: '暂存项缺少原私聊记录' }
      const id = m.id ? String(m.id) : null
      const did = m.deliveryId ? String(m.deliveryId) : null
      loadInboxReceipts()
      if (id && seenInboxIds.has(id)) return { outcome: 'success' }
      if (did && seenDeliveryOk.has(did)) return { outcome: 'success' }
      if (id && inFlightInboxIds.has(id)) return { outcome: 'unknown', error: '同一消息正在投递中' }
      if (did && inFlightDeliveryIds.has(did)) return { outcome: 'unknown', error: '同一 deliveryId 正在投递中' }
      const rooms = readRooms()
      const room = (rooms.rooms ?? []).find((r) => r.id === (m.room ?? ''))
      const bad = validateHeldDmTarget(item, room)
      if (bad) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：' + bad }
      const from = (typeof m.from === 'string' && m.from.trim()) ? m.from.trim() : '主人'
      const parsedAt = Date.parse(m.at ?? '')
      const res = await dispatchInboxEntry(m, room, from, { force: true, atMs: Number.isFinite(parsedAt) ? parsedAt : null })
      if (res.outcome === 'success' || res.delivered) return { outcome: 'success' }
      if (res.outcome === 'held') return { outcome: 'failed', error: '强制释放仍被暂存' }
      if (res.outcome === 'unknown' || res.outcome === 'error') return { outcome: 'unknown', error: res.error || '投递结果未知' }
      return { outcome: 'failed', error: res.error || '投递失败' }
    }
    async function releaseHeldGroup(item) {
      const rooms = readRooms()
      const room = (rooms.rooms ?? []).find((r) => r.id === item.room)
      if (!room) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：房间不存在：' + String(item.room || '') }
      if (!item.member) return { outcome: 'blocked', warning: '释放失败（已保留）：暂存项缺少原目标成员' }
      const members = Array.isArray(room.members) ? room.members : []
      const hits = members.filter((x) => sameTargetMember(item.member, x))
      if (hits.length === 0) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：目标成员已不在房间（或身份已变化）' }
      if (hits.length > 1) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：目标成员在房间内不唯一' }
      let results
      try { results = await dispatch(room, String(item.text ?? ''), { from: item.from || '主人', hops: Number(item.hops || 0), targets: [hits[0]], force: true }) }
      catch (e) { return { outcome: 'unknown', error: '投递异常：' + String((e && e.message) || e).slice(0, 240) } }
      const list = Array.isArray(results) ? results : []
      if (!list.length) return { outcome: 'failed', error: '没有可投递的目标' }
      if (list.every((r) => r && r.ok)) return { outcome: 'success' }
      const unknown = list.some((r) => r && (r.unknown === true || r.status === '状态未知'))
      const errs = list.map((r) => String((r && (r.alias || r.sessionId || r.kind)) || '') + '：' + String((r && r.error) || '未知错误')).join('；').slice(0, 300)
      return unknown ? { outcome: 'unknown', error: errs || '投递结果未知' } : { outcome: 'failed', error: errs || '投递失败' }
    }
    let releasingHeld = false
    async function releaseHeldTick() {
      if (releasingHeld) return
      releasingHeld = true
      try { await releaseHeld() } catch { } finally { releasingHeld = false }
    }
    // 释放：只在观察到有效 work-state 的 working→idle（含过期）且持有未消费周期时，释放该账号最早 1 条；
    // 坏 work-state 一轮不当作 idle（不释放旧队列）；成功才清，确定失败保留可重试，未知/中断保留不盲重投。
    async function releaseHeld() {
      const info = readWorkStateInfo()
      if (!info.ok) return 0
      const rs = readHeldStoreStrict()
      if (!rs.ok) { warnHeld('release-held-store', rs.error); return 0 }
      let st = rs.store
      let dirty = false
      for (const it of st.items) {
        if (it.status === 'releasing') {
          it.status = 'unknown'
          it.error = '上次释放中断，结果未知；不自动重试'
          it.errorAt = new Date().toISOString()
          dirty = true
        }
      }
      if (dirty) { try { writeHeldStore(st) } catch (e) { warnHeld('release-normalize', e); return 0 } }
      const accounts = [...new Set(st.items.map((x) => x.account))]
      for (const acct of accounts) {
        const rec = info.accounts.get(acct)
        if (!rec || !rec.valid || !rec.working) continue
        if (!(ownKey(st.working, acct) && st.working[acct] === true)) {
          setOwnKey(st.working, acct, true)
          try { writeHeldStore(st) } catch (e) { warnHeld('release-mark', e); return 0 }
        }
      }
      let released = 0
      for (const acct of accounts) {
        let cur
        { const r = readHeldStoreStrict(); if (!r.ok) { warnHeld('release', r.error); break } cur = r.store }
        const infoNow = readWorkStateInfo()
        if (!infoNow.ok) break // 坏状态：本轮不做任何释放
        const rec = infoNow.accounts.get(acct)
        if (!rec || !rec.valid || rec.working) continue // 记录缺失/无效/仍在 working：不动旧队列
        const targetCycle = rec.cycle
        const seen = ownKey(cur.cycleSeen, acct) && Number.isSafeInteger(cur.cycleSeen[acct]) ? cur.cycleSeen[acct] : Math.max(0, targetCycle - 1)
        if (!(targetCycle > seen)) {
          if (!ownKey(cur.cycleSeen, acct)) { setOwnKey(cur.cycleSeen, acct, seen); try { writeHeldStore(cur) } catch (e) { warnHeld('release-cycle', e) } }
          continue
        }
        const items = cur.items.filter((x) => x.account === acct).sort(heldOrder)
        const eligible = items.filter((x) => x.status !== 'unknown' && x.status !== 'releasing')
        if (!eligible.length) {
          setOwnKey(cur.cycleSeen, acct, targetCycle)
          setOwnKey(cur.working, acct, false)
          try { writeHeldStore(cur) } catch (e) { warnHeld('release-cycle', e) }
          continue
        }
        const first = eligible[0]
        first.status = 'releasing'
        first.releaseStartedAt = new Date().toISOString()
        delete first.warning
        delete first.error
        setOwnKey(cur.cycleSeen, acct, Math.min(targetCycle, seen + 1))
        setOwnKey(cur.working, acct, false)
        try { writeHeldStore(cur) } catch (e) { warnHeld('release-mark-releasing', e); break }
        let out
        try {
          if (first.scope === 'dm') out = await releaseHeldInbox(first)
          else out = await releaseHeldGroup(first)
        } catch (e) { out = { outcome: 'unknown', error: String((e && e.message) || e).slice(0, 300) } }
        let fin
        { const r = readHeldStoreStrict(); if (!r.ok) { warnHeld('release-final', r.error); break } fin = r.store }
        const idx = fin.items.findIndex((x) => x.id === first.id)
        if (idx >= 0) {
          if (out && out.outcome === 'success') fin.items.splice(idx, 1)
          else if (out && out.outcome === 'blocked') {
            fin.items[idx].status = 'held'
            fin.items[idx].warning = out.warning || '目标已变化，保留暂存等待处理'
            fin.items[idx].warningAt = new Date().toISOString()
          } else if (out && out.outcome === 'failed') {
            fin.items[idx].status = 'failed'
            fin.items[idx].error = out.error || '投递失败'
            fin.items[idx].errorAt = new Date().toISOString()
          } else {
            fin.items[idx].status = 'unknown'
            fin.items[idx].error = (out && out.error) || '投递结果未知'
            fin.items[idx].errorAt = new Date().toISOString()
          }
        }
        try { writeHeldStore(fin) } catch (e) { warnHeld('release-final-write', e) }
        if (out && out.outcome === 'success') released++
      }
      return released
    }

    // 取件定时器
    let timer = null
    try {
      ensureDir()
      if (!fs.existsSync(ROOMS)) writeRooms({ rooms: [{ id: 'default', name: '群聊', members: [] }] })
      timer = setInterval(() => { drainOutbox().catch(() => { }); drainInbox().catch(() => { }); releaseHeldTick() }, 1500)
      if (timer.unref) timer.unref()
    } catch { }

    ctx.effect?.(() => () => {
      try { if (timer) clearInterval(timer) } catch { }
      for (const d of disposers) { try { d?.() } catch { } }
    })
    } catch (e) {
      try {
        const dir = path.join(HOME, 'collab')
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(path.join(dir, 'plugin-error.log'),
          new Date().toISOString() + ' apply failed: ' + String(e?.stack ?? e) + '\n')
      } catch { }
      try { console.warn('[collab] apply failed:', e) } catch { }
    }
  },
}

function listSessions() {
  const root = path.join(HOME, 'sessions')
  const out = []
  let dirs = []
  try { dirs = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    let subs = []
    try { subs = fs.readdirSync(path.join(root, d.name), { withFileTypes: true }) } catch { continue }
    for (const s of subs) {
      if (!s.isDirectory()) continue
      const log = path.join(root, d.name, s.name, 'session.v4.jsonl.zstd')
      let mtime = 0
      try { mtime = fs.statSync(log).mtimeMs } catch { }
      out.push({ sessionId: s.name, cwdSlug: d.name, mtime })
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 50)
}
