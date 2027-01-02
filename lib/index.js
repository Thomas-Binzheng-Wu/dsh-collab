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
import { createHash } from 'node:crypto'
import { gateStatus, GATE_UNAVAILABLE } from './gate.mjs'
import { readCodexConfig, buildCodexPrompt, enqueueCodex, findCodexExe } from './codex-bridge.mjs'
import { readQwenConfig, runQwenTurn, deliverQwenReply, qwenNodeExe } from './qwen-bridge.mjs'
import { readAntigravityConfig, runAntigravityTurn, deliverAntigravityReply, antigravityNodeExe } from './antigravity-bridge.mjs'
import { readOpenCodeConfig, runOpenCodeTurn, routeId } from './opencode-bridge.mjs'
import { createAutoHooks } from './auto-hooks.mjs'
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
// 按接收账号的 inbox 处理中计数：释放时只等“这个账号自己的”批次入队/处理完，不被无关账号（慢 prompt）阻塞
const inboxBusyAccounts = new Map()
// 本轮有批次读失败（归属未知）→ drainInbox 置 true，释放暂缓到下一轮
let inboxReleaseBlocked = false
const markInboxBusyAccounts = (accts) => { for (const a of accts) inboxBusyAccounts.set(a, (inboxBusyAccounts.get(a) || 0) + 1) }
const unmarkInboxBusyAccounts = (accts) => { for (const a of accts) { const n = (inboxBusyAccounts.get(a) || 0) - 1; if (n > 0) inboxBusyAccounts.set(a, n); else inboxBusyAccounts.delete(a) } }
const inboxAccountBusy = (a) => (inboxBusyAccounts.get(a) || 0) > 0

export default {
  name: 'dsh-collab',
  inject: ['sessionController', 'webServer', 'connection'],
  apply(ctx) {
    // 2026-11-20：整个 apply 包在 try/catch 里 —— 插件坏了最多是它自己不工作，
    //   不能让一个可选插件把宿主拖下去（2026-11-19 崩过一次，代价是卸掉所有插件）。
    try {
    const autoHooks = createAutoHooks({ dir: DIR, roomsPath: ROOMS })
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
    function nameablesOf(room) { return (room.members ?? []).filter((m) => m.kind === 'session' || m.kind === 'codex' || m.kind === 'qwen' || m.kind === 'antigravity' || m.kind === 'opencode') }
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
        if (m.kind !== 'codex' && m.kind !== 'qwen' && m.kind !== 'antigravity' && m.kind !== 'opencode') continue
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

    async function dispatchCodex(room, member, text, { from, hops, noChainWrite = false }) {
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
      const hook = await autoHooks.startBridge(member)
      try {
      const task = codexChain.then(() => enqueueCodex({ exe, threadId: t.threadId, prompt, timeoutMs, maxChars }))
      codexChain = task.then(() => { }, () => { })
      try {
        const out = await task
        codexLastAt.set(alias, Date.now())
        if (!noChainWrite) { const chain = readChain(); chain[room.id] = { hops, at: Date.now() }; writeChain(chain) }
        return { kind: 'codex', alias, ok: true, messageId: out.messageId, threadId: out.threadId }
      } catch (e) {
        const status = e && e.status ? e.status : '未投递'
        return fail((e && e.message) || e, status)
      }
      } finally {
        await autoHooks.endBridge(hook)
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
    async function dispatchQwen(room, member, text, { from, hops, noChainWrite = false }) {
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
      const hook = await autoHooks.startBridge(member)
      try {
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
      if (!noChainWrite) { const chain = readChain(); chain[room.id] = { hops, at: Date.now() }; writeChain(chain) }
      qwenLog('ok room=' + room.id + ' from=' + from + ' session=' + (out.sessionId || '-') + ' resumed=' + !!out.resumed + ' chars=' + Array.from(String(out.text || '')).length)
      return { kind: 'qwen', alias, ok: true, sessionId: out.sessionId || null, resumed: !!out.resumed }
      } finally {
        await autoHooks.endBridge(hook)
      }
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
    // 复用 dispatch 的目标锁、工作状态和通用文字回传；不把子进程错误或正文写进系统消息。
    const openCodeLastAt = new Map()
    async function dispatchOpenCode(room, member, text, { from, hops, noChainWrite }) {
      const alias = aliasOf(member)
      const privateRoom = room.id === 'owner-dm' || room.id.startsWith('owner-to-')
      const fail = (msg, status = '未投递') => {
        const error = '[' + status + '] ' + msg
        try {
          appendMessage({seq:nextSeq(), room:room.id, from:'系统', kind:'system',
            text:'没送到 ' + alias + '：' + error, at:new Date().toISOString()})
        } catch {}
        return {kind:'opencode',alias,ok:false,status,error,unknown:status === '结果未知'}
      }
      const cfg = readOpenCodeConfig(DIR)
      if (cfg?.enabled !== true) return fail('OpenCode 桥未启用')
      if (from !== '主人' && cfg.allowAgents !== true) return fail('OpenCode 未允许成员点名')
      const targetName = member.target || 'primary'
      const t = Object.hasOwn(cfg.targets || {},targetName) && cfg.targets[targetName]
      if (!t || (member.sessionId && member.sessionId !== routeId(t))) return fail('OpenCode 目标缺失或已变化')
      if (t.sessionId && Object.values(cfg.targets).filter(x => x?.sessionId === t.sessionId).length !== 1)
        return fail('OpenCode 会话绑定重复')
      const node = antigravityNodeExe(t)
      if (!node || !fs.existsSync(node) || (privateRoom && (!t.agentsFrontCli || !fs.existsSync(t.agentsFrontCli)))) return fail('OpenCode 回传程序配置不完整')
      const cooldown = Number(cfg.agentCooldownMs ?? 60000)
      if (from !== '主人' && Date.now() - (openCodeLastAt.get(targetName) || 0) < cooldown) return fail('OpenCode 限流，请稍后再试')
      const hook = await autoHooks.startBridge(member)
      try {
        let out
        try {
          out = await runOpenCodeTurn({dir:DIR, target:t, targetName, roomId:room.id, from, text, agentName:alias,
            maxChars:t.maxChars ?? cfg.maxChars, timeoutMs:t.timeoutMs ?? cfg.timeoutMs})
        } catch (e) {
          return e.status ? fail(e.message,e.status) : fail('OpenCode 运行异常','结果未知')
        }
        openCodeLastAt.set(targetName,Date.now())
        // 通知来源不是账号，不能给它发 DM。
        if (!(privateRoom && from === 'Agents 前端')) {
          try {
            await deliverQwenReply({node,agentsFrontCli:t.agentsFrontCli,collabCli:CLI,accountId:t.accountId,
              agentName:alias,roomId:room.id,from,text:out.text,privateRoom,maxChars:t.maxReplyChars ?? 8000})
          } catch { return fail('OpenCode 已回答，但回传失败','回复送达失败') }
        }
        if (!noChainWrite) { const chain = readChain(); chain[room.id] = {hops,at:Date.now()}; writeChain(chain) }
        return {kind:'opencode',alias,ok:true,resumed:out.resumed}
      } finally { await autoHooks.endBridge(hook) }
    }

    async function dispatchAntigravity(room, member, text, { from, hops, noChainWrite = false }) {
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
      const hook = await autoHooks.startBridge(member)
      try {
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
      if (!noChainWrite) { const chain = readChain(); chain[room.id] = { hops, at: Date.now() }; writeChain(chain) }
      antigravityLog('ok room=' + room.id + ' from=' + from + ' session=' + (out.sessionId || '-') + ' resumed=' + !!out.resumed + ' chars=' + Array.from(String(out.text || '')).length)
      return { kind: 'antigravity', alias, ok: true, sessionId: out.sessionId || null, resumed: !!out.resumed }
      } finally {
        await autoHooks.endBridge(hook)
      }
    }

    // 群聊/私聊通过 dispatch 暂存时统一走这里：记录入队/到达时的预期身份（发送方自带 expected 时优先）。
    function buildHoldForDispatch(room, m, text, opts, cand, from, hops) {
      const entry = opts && isPlainObj(opts.inbox) ? opts.inbox : null
      const dm = !!entry && typeof room.id === 'string' && room.id.startsWith('owner-to-')
      const expIn = entry && isPlainObj(entry.expected) && isPlainObj(entry.expected.member) ? entry.expected : null
      const expected = expIn && typeof expIn.room === 'string' && typeof expIn.account === 'string'
        ? { room: expIn.room, account: expIn.account, member: expIn.member }
        : { room: room.id, account: cand.account, member: enrichMemberIdentity({ ...m }) }
      const atMs = opts && Number.isFinite(Number(opts.atMs)) ? Number(opts.atMs) : null
      return {
        account: cand.account, scope: dm ? 'dm' : 'group', room: room.id, roomName: room.name || room.id,
        from, text, hops, member: { ...m }, expected, inbox: dm ? entry : null,
        at: atMs !== null ? new Date(atMs).toISOString() : new Date().toISOString(),
        cycle: cand.cycle, currentlyWorking: cand.currentlyWorking,
        sourceKey: (opts && typeof opts.sourceKey === 'string' && opts.sourceKey) ? opts.sourceKey : undefined,
      }
    }
    function holdForDispatch(room, m, text, opts, cand, from, hops) {
      return holdEntry(buildHoldForDispatch(room, m, text, opts, cand, from, hops))
    }
    function holdDecisionOf(payload) {
      if (!payload) return null
      return { account: payload.account, cycle: payload.cycle, room: payload.room, roomName: payload.roomName, scope: payload.scope, expected: payload.expected, member: payload.member, at: payload.at, sourceKey: payload.sourceKey }
    }

    // dispatch 复查的暂存候选：owner-to 私聊直接按房间账号查工作状态（hook 可能只有 id/工作区、没有锁定 session），
    // 群聊仍按成员的强身份 keys 匹配（不放宽）。
    function dispatchHoldCandidate(room, m, info, atMs, nowMs, opts) {
      if (opts && opts.inbox && room && typeof room.id === 'string' && room.id.startsWith('owner-to-')) {
        return inboxHoldTarget(room, info, atMs, nowMs)
      }
      return memberHoldCandidate(m, info, atMs, nowMs)
    }

    // 按目标串行：session 按 sessionId；桥按 kind+target；不同目标并行（同批同目标保持群历史顺序/冷却）
    function targetLockKey(m) {
      if (!m || typeof m !== 'object') return 'unknown'
      if (m.kind === 'session') {
        const sid = typeof m.sessionId === 'string' ? m.sessionId.trim() : ''
        return sid ? 'session:' + sid : 'session-alias:' + aliasOf(m)
      }
      if (m.kind === 'codex' || m.kind === 'qwen' || m.kind === 'antigravity' || m.kind === 'opencode') return 'bridge:' + m.kind + ':' + String(m.target || 'primary')
      return 'member:' + String(m.kind || '?') + ':' + aliasOf(m)
    }
    const targetLockTails = new Map()
    async function acquireTargetLock(m) {
      const key = targetLockKey(m)
      const prev = targetLockTails.get(key) || Promise.resolve()
      let release
      const mine = new Promise((r) => { release = r })
      const next = prev.catch(() => { }).then(() => mine)
      targetLockTails.set(key, next)
      await prev.catch(() => { })
      return () => {
        release()
        if (targetLockTails.get(key) === next) targetLockTails.delete(key)
      }
    }

    // 目标当前处于 working（例如桥正在跑回合）：在拿目标锁之前先判暂存，避免新消息排在目标锁后面等对方跑完才处理。
    function targetHoldIfWorking(room, m, text, opts, from, hops, results, atMs, headAlias) {
      const info = readWorkStateInfo()
      const cand = info.ok ? dispatchHoldCandidate(room, m, info, opts.force ? null : atMs, Date.now(), opts) : null
      if (!cand) return false
      if (opts.force) {
        results.push({ kind: m.kind || 'session', alias: headAlias, sessionId: m.sessionId || null, held: true, deferred: true, account: cand.account, ok: false, error: '收件人当前处于 working，保留等待新周期' })
        return true
      }
      let holdPayload = null
      try {
        holdPayload = buildHoldForDispatch(room, m, text, opts, cand, from, hops)
        holdEntry(holdPayload)
      } catch (e) {
        warnHeld('group-hold', e)
        results.push({ kind: m.kind || 'session', alias: headAlias, sessionId: m.sessionId || null, ok: false, holdFailed: true, holdDecision: holdDecisionOf(holdPayload), error: '暂存队列不可用：' + String((e && e.message) || e).slice(0, 160) })
        return true
      }
      results.push({ kind: m.kind || 'session', alias: headAlias, sessionId: m.sessionId || null, held: true, account: cand.account, ok: false })
      return true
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
        // 目标正在 working（如桥正在跑回合）时先暂存：不排在目标锁后面等它跑完才处理。
        if (targetHoldIfWorking(room, m, text, opts, from, hops, results, atMs, headAlias)) continue
        const releaseTarget = await acquireTargetLock(m)
        try {
        // 拿到锁后再查一次：等待锁期间目标可能刚进入 working；force（释放）也不能跳过“当前正在 working”的复查。
        if (targetHoldIfWorking(room, m, text, opts, from, hops, results, atMs, headAlias)) continue
        if (m.kind === 'codex') {
          results.push(await dispatchCodex(room, m, text, { from, hops, noChainWrite: !!opts.noChainWrite }))
          continue
        }
        if (m.kind === 'qwen') {
          results.push(await dispatchQwen(room, m, text, { from, hops, noChainWrite: !!opts.noChainWrite }))
          continue
        }
        if (m.kind === 'opencode') {
          results.push(await dispatchOpenCode(room, m, text, { from, hops, noChainWrite: !!opts.noChainWrite }))
          continue
        }
        if (m.kind === 'antigravity') {
          results.push(await dispatchAntigravity(room, m, text, { from, hops, noChainWrite: !!opts.noChainWrite }))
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
        {
          // 创建会话的 await 期间对方可能刚进入 working：实际发放前再查一次（force 也要查，deferred 保留原暂存条）
          const info2 = readWorkStateInfo()
          const cand2 = info2.ok ? dispatchHoldCandidate(room, m, info2, null, Date.now(), opts) : null
          if (cand2) {
            if (opts.force) {
              results.push({ sessionId: m.sessionId, held: true, deferred: true, account: cand2.account, ok: false, error: '收件人当前处于 working，保留等待新周期' })
              continue
            }
            let holdPayload2 = null
            try {
              holdPayload2 = buildHoldForDispatch(room, m, text, opts, { ...cand2, currentlyWorking: true }, from, hops)
              holdEntry(holdPayload2)
            } catch (e) {
              warnHeld('group-hold', e)
              results.push({ sessionId: m.sessionId, ok: false, holdFailed: true, holdDecision: holdDecisionOf(holdPayload2), error: '暂存队列不可用：' + String((e && e.message) || e).slice(0, 160) })
              continue
            }
            results.push({ sessionId: m.sessionId, held: true, account: cand2.account, ok: false })
            continue
          }
        }
        try {
          await sc.prompt({
            requestId: 'collab-' + newId(),
            sessionId: m.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: hint.toWellFormed ? hint.toWellFormed() : hint }],
          }, new AbortController().signal)
          if (!opts.noChainWrite) {
            const chain = readChain()
            chain[room.id] = { hops, at: Date.now() }
            writeChain(chain)
          }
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
        } finally { releaseTarget() }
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
      } catch (e) {
        if (!(e && e.code === 'ENOENT')) { warnHeld('queue-take', e); inboxReleaseBlocked = true }
        return ''
      }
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
    //   暂存消息按到达时间所在的“工作周期”归属；working→idle 只释放最早 1 条，每个周期额度最多用一次（不借到达前的空轮）。
    //   work-state / held.json 读不懂或坏数据：新消息照常直投、旧暂存不误释放、坏 held 拒写保原件并告警；已知旧格式无损迁移。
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

    // 与 AgentsFront core/presence.mjs validateWorkRecordStrict 同一口径（少一个字段/坏 lease.id 都算无效记录）。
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
    // 已知旧格式（1274f03：缺 cycle/intervals）无损迁移；其他缺字段仍算无效（按账号口径）。
    function inspectWorkRecord(rec) {
      if (!isPlainObj(rec)) return { ok: false, error: '记录不是对象' }
      const old = rec.cycle === undefined && rec.intervals === undefined
      const cand = old ? { ...rec, cycle: 1, intervals: [] } : rec
      const err = validateWorkRecord(cand)
      if (err) return { ok: false, error: err }
      return { ok: true, rec: cand, migrated: old }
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
      for (const [id, rawRec] of Object.entries(j.accounts)) {
        const ins = inspectWorkRecord(rawRec)
        if (!ins.ok) {
          accounts.set(id, { valid: false, error: ins.error, working: false, expired: false, keys: new Set(), cycle: 0, intervals: [], since: null, state: null, lastExpiresAt: null, maxExpiresAt: null, leases: [] })
          continue
        }
        const rec = ins.rec
        const allExpiry = rec.leases.map((l) => Date.parse(l.expiresAt)).filter((t) => Number.isFinite(t))
        const lastExpiresAt = allExpiry.length ? Math.max(...allExpiry) : null
        const active = rec.leases.filter((l) => Date.parse(l.expiresAt) > nowMs)
        const working = rec.state === 'working' && active.length > 0
        const maxExp = active.length ? Math.max(...active.map((l) => Date.parse(l.expiresAt))) : null
        accounts.set(id, {
          valid: true, state: rec.state, working, expired: rec.state === 'working' && active.length === 0, migrated: !!ins.migrated,
          cycle: rec.cycle, since: rec.since, updatedAt: rec.updatedAt, keys: new Set(rec.keys),
          leases: active, maxExpiresAt: maxExp, lastExpiresAt,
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
      } else if (m.kind === 'codex' || m.kind === 'qwen' || m.kind === 'antigravity' || m.kind === 'opencode') {
        keys.push('bridge:' + m.kind + ':' + String(m.target || 'primary'))
      }
      return keys
    }
    // 消息到达时刻落在哪个工作周期（最早可释放周期）：已结束区间按区间 cycle；当前 working（含已过期未 end）按 since..最后有效到期。
    function recordHoldingCycle(rec, atMs, nowMs) {
      if (!rec || !rec.valid) return null
      if (Number.isFinite(atMs)) {
        for (const iv of rec.intervals) if (atMs >= iv.startedAt && atMs <= iv.endedAt) return iv.cycle
        if (rec.state === 'working') {
          const st = Date.parse(rec.since)
          const end = rec.lastExpiresAt
          if (Number.isFinite(st) && atMs >= st && (end === null || atMs <= end)) return rec.cycle
        }
        // 取件时对方当前确实在 working（有效 lease）：即使消息到达时间在本次 start 之前，也按当前周期暂存
        if (rec.working) return rec.cycle
        return null
      }
      return rec.working ? rec.cycle : null
    }
    function accountHoldsRecord(rec, atMs, nowMs) {
      return recordHoldingCycle(rec, atMs, nowMs) !== null
    }
    function memberHoldCandidate(m, info, atMs, nowMs) {
      const keys = memberWorkKeys(m)
      if (!keys.length) return null
      const hits = []
      for (const [id, rec] of info.accounts) if (rec.valid && keys.some((k) => rec.keys.has(k))) hits.push(id)
      if (hits.length !== 1) return null
      const rec = info.accounts.get(hits[0])
      const cycle = recordHoldingCycle(rec, atMs, nowMs)
      return cycle !== null ? { account: hits[0], cycle, currentlyWorking: rec.working } : null
    }
    function inboxHoldTarget(room, info, atMs, nowMs) {
      if (!room || typeof room.id !== 'string' || !room.id.startsWith('owner-to-')) return null
      const acct = room.id.slice('owner-to-'.length)
      if (!acct || !info.ok) return null
      const rec = info.accounts.get(acct)
      if (!rec || !rec.valid) return null
      const cycle = recordHoldingCycle(rec, atMs, nowMs)
      return cycle !== null ? { account: acct, cycle, currentlyWorking: rec.working } : null
    }

    // ── 预期身份（入队时固定；释放前核对原始 room/account/唯一成员/真实 session 或 thread）──
    function currentBridgeIdentity(kind, target) {
      const tname = String(target || 'primary')
      try {
        if (kind === 'codex') {
          const cfg = readCodexConfig(DIR)
          const t = cfg && cfg.targets && cfg.targets[tname]
          return { threadId: (t && typeof t.threadId === 'string') ? t.threadId.trim() : '' }
        }
        if (kind === 'qwen') {
          const cfg = readQwenConfig(DIR)
          const t = cfg && cfg.targets && cfg.targets[tname]
          return { sessionId: (t && typeof t.sessionId === 'string') ? t.sessionId.trim() : '' }
        }
        if (kind === 'opencode') {
          const cfg = readOpenCodeConfig(DIR)
          const t = Object.hasOwn(cfg?.targets || {},tname) && cfg.targets[tname]
          return {sessionId:t ? routeId(t) : ''}
        }
        if (kind === 'antigravity') {
          const cfg = readAntigravityConfig(DIR)
          const t = cfg && cfg.targets && cfg.targets[tname]
          return { sessionId: (t && typeof t.sessionId === 'string') ? t.sessionId.trim() : '' }
        }
      } catch { }
      return {}
    }
    function enrichMemberIdentity(member) {
      if (!isPlainObj(member)) return member
      const m = { ...member }
      if (m.kind === 'codex') {
        if (typeof m.threadId !== 'string' || !m.threadId.trim()) {
          const cur = currentBridgeIdentity('codex', m.target || 'primary')
          if (cur.threadId) m.threadId = cur.threadId
        }
      } else if (m.kind === 'qwen' || m.kind === 'antigravity' || m.kind === 'opencode') {
        if (typeof m.sessionId !== 'string' || !m.sessionId.trim()) {
          const cur = currentBridgeIdentity(m.kind, m.target || 'primary')
          if (cur.sessionId) m.sessionId = cur.sessionId
        }
      }
      return m
    }
    function validateExpectedIdentity(expected, current) {
      if (!isPlainObj(expected) || !isPlainObj(current)) return '缺少原始/当前目标身份'
      if (!sameTargetMember(expected, current)) return '目标成员身份已变化'
      if (expected.kind === 'codex') {
        const want = typeof expected.threadId === 'string' ? expected.threadId.trim() : ''
        if (!want) return '缺少原始线程记录，无法核对'
        const cur = currentBridgeIdentity('codex', expected.target || 'primary')
        if (!cur.threadId) return '当前 codex 目标配置缺失，无法核对线程'
        if (want !== cur.threadId) return 'codex 线程已变化（' + want.slice(0, 8) + '… → ' + cur.threadId.slice(0, 8) + '…）'
      } else if (expected.kind === 'qwen' || expected.kind === 'antigravity' || expected.kind === 'opencode') {
        const want = typeof expected.sessionId === 'string' ? expected.sessionId.trim() : ''
        const cur = currentBridgeIdentity(expected.kind, expected.target || 'primary')
        if (want) {
          if (!cur.sessionId) return '当前 ' + expected.kind + ' 目标配置缺失，无法核对会话'
          if (want !== cur.sessionId) return expected.kind + ' 会话已变化（' + want.slice(0, 8) + '… → ' + cur.sessionId.slice(0, 8) + '…）'
        } else if (cur.sessionId) return expected.kind + ' 会话已变化（原未固定会话）'
      }
      return null
    }
    // 空闲直投前也核对发送方入队固定的 expected（room/account/唯一成员/真实 session 或 thread）。
    // 返回 { ok, error, member, account, legacy }；legacy=true 表示没有 expected（旧发送方），不校验。
    function validateInboxExpected(m, room) {
      const exp = isPlainObj(m.expected) && isPlainObj(m.expected.member) ? m.expected : null
      if (!exp) return { ok: true, legacy: true }
      const rid = String(room.id || '')
      if (typeof exp.room === 'string' && exp.room && exp.room !== rid) return { ok: false, error: '原始房间与当前房间不一致（' + exp.room + ' ≠ ' + rid + '）' }
      const members = Array.isArray(room.members) ? room.members : []
      if (rid.startsWith('owner-to-')) {
        const acct = rid.slice('owner-to-'.length)
        if (typeof exp.account === 'string' && exp.account !== acct) return { ok: false, error: '原始接收账号与当前房间账号不一致（' + exp.account + ' ≠ ' + acct + '）' }
        if (members.length !== 1) return { ok: false, error: '私聊房间当前成员不是唯一一个（' + members.length + ' 个），目标有歧义' }
        if (!sameTargetMember(exp.member, members[0])) return { ok: false, error: '私聊目标已变化（原目标与当前唯一成员不一致）' }
        const idErr = validateExpectedIdentity(exp.member, members[0])
        if (idErr) return { ok: false, error: idErr }
        return { ok: true, member: members[0], account: acct }
      }
      const hits = members.filter((x) => sameTargetMember(exp.member, x))
      if (hits.length !== 1) return { ok: false, error: hits.length ? '目标成员在当前房间内不唯一' : '目标成员已不在房间（或身份已变化）' }
      const idErr = validateExpectedIdentity(exp.member, hits[0])
      if (idErr) return { ok: false, error: idErr }
      return { ok: true, member: hits[0] }
    }
    function markHeldWarning(itemId, warning) {
      const r = readHeldStoreStrict()
      if (!r.ok) return false
      const it = r.store.items.find((x) => x.id === itemId)
      if (!it) return false
      it.status = 'held'
      it.warning = warning
      it.warningAt = new Date().toISOString()
      try { writeHeldStore(r.store); return true } catch (e) { warnHeld('held-warning', e); return false }
    }

    // ── held.json（version 1；只由本插件写；AgentsFront 只读显示）──
    //   working: 账号 → bool（最近观察到的 working，仅参考）；cycleSeen: 账号 → 已用到的周期号；items: 暂存消息。
    function emptyHeldStore() { return { version: 1, working: {}, cycleSeen: {}, items: [] } }
    // 已知旧格式（9579259：缺 cycleSeen / item.status / item.cycle）无损迁移；未知坏格式拒绝（保留原件）。
    function normalizeHeldStore(j) {
      if (!isPlainObj(j) || j.version !== 1 || !Array.isArray(j.items) || !isPlainObj(j.working)) return { ok: false, error: 'held.json 格式或版本不支持（需要 version:1；保留原件，不覆盖）' }
      if (Object.values(j.working).some((v) => typeof v !== 'boolean')) return { ok: false, error: 'held.json 的 working 不合法（保留原件，不覆盖）' }
      const legacy = j.cycleSeen === undefined
      const csIn = legacy ? {} : j.cycleSeen
      if (!isPlainObj(csIn) || Object.values(csIn).some((v) => !Number.isSafeInteger(v) || v < 0)) return { ok: false, error: 'held.json 的 cycleSeen 不合法（保留原件，不覆盖）' }
      const cycleSeen = {}
      for (const [k, v] of Object.entries(csIn)) setOwnKey(cycleSeen, k, v)
      const items = []
      for (const it of j.items) {
        if (!isPlainObj(it) || typeof it.id !== 'string' || typeof it.account !== 'string' || typeof it.text !== 'string') return { ok: false, error: 'held.json 的 items 条目不合法（保留原件，不覆盖）' }
        const status = it.status === undefined ? 'held' : it.status
        if (!HELD_STATUSES.includes(status)) return { ok: false, error: 'held.json 的 item.status 不合法（保留原件，不覆盖）' }
        const cycle = it.cycle === undefined ? 1 : it.cycle
        if (!Number.isSafeInteger(cycle) || cycle < 0) return { ok: false, error: 'held.json 的 item.cycle 不合法（保留原件，不覆盖）' }
        const item = { ...it, status, cycle }
        if (!isPlainObj(item.expected) && isPlainObj(item.member)) item.expected = { room: typeof item.room === 'string' ? item.room : '', account: item.account, member: item.member }
        items.push(item)
      }
      for (const it of items) {
        if (ownKey(cycleSeen, it.account)) continue
        // 旧格式（无 cycleSeen）迁移：旧 held.working=false 表示旧版这一轮 idle 已经释放过 1 条（旧版每轮 idle 只放 1 条）
        // → 已消费到周期 1，不能升级后再放一条；working=true/缺失表示还没到 idle（工作中升级的正例）。
        setOwnKey(cycleSeen, it.account, legacy && j.working[it.account] === false ? 1 : 0)
      }
      return { ok: true, store: { version: 1, working: { ...j.working }, cycleSeen, items }, migrated: legacy }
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
      const n = normalizeHeldStore(j)
      if (!n.ok) return n
      return { ok: true, store: n.store, migrated: !!n.migrated }
    }
    function writeHeldStore(store) {
      ensureDir()
      // 坏文件/旧版本拒写保原件：写前确认现有文件可按 v1 解析（旧格式允许迁移）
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
      if (typeof item.sourceKey === 'string' && item.sourceKey && st.items.some((x) => x && x.sourceKey === item.sourceKey)) return { dup: true }
      const now = new Date().toISOString()
      // 预期身份：发送方入队时固定（entry.expected，原样保留，连显式 sessionId:null 也不补）；
      // 只有缺 expected 的旧发送方/直接写 inbox 才回退到当前快照 + 当前配置里的真实身份。
      const expIn = isPlainObj(item.expected) && isPlainObj(item.expected.member) ? item.expected : null
      const member = expIn ? { ...expIn.member } : (isPlainObj(item.member) ? enrichMemberIdentity(item.member) : null)
      const expected = {
        room: expIn && typeof expIn.room === 'string' ? expIn.room : String(item.room || ''),
        account: expIn && typeof expIn.account === 'string' ? expIn.account : String(item.account || ''),
        member,
      }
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
        member: isPlainObj(item.member) ? item.member : member,
        expected,
        inbox: item.inbox || null,
        status: 'held',
        cycle: Number.isSafeInteger(item.cycle) ? item.cycle : 1,
        ...(typeof item.sourceKey === 'string' && item.sourceKey ? { sourceKey: item.sourceKey } : {}),
      }
      st.items.push(rec)
      setOwnKey(st.working, item.account, !!item.currentlyWorking)
      if (!ownKey(st.cycleSeen, item.account)) setOwnKey(st.cycleSeen, item.account, 0)
      writeHeldStore(st)
      return { item: rec }
    }

    // 取件：agent 写进 outbox 的话 → 消息表；带 @ 就继续往下传（有跳数上限）
    const OUTBOX_PENDING = path.join(DIR, 'outbox-pending.json')
    function outboxTakeTmpList() {
      try {
        return fs.readdirSync(DIR)
          .filter((f) => f.startsWith('outbox.jsonl.take-'))
          .map((f) => path.join(DIR, f))
          .sort((a, b) => { try { return fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs } catch { return 0 } })
      } catch (e) {
        if (e && e.code === 'ENOENT') return []
        warnHeld('outbox-take-list', e); inboxReleaseBlocked = true; return []
      }
    }
    // 可恢复地读取 outbox：先按 mtime 处理上次 rename 后没读出的 .take-* 残留，再取当前 outbox；
    // 任何非 ENOENT 读/rename 失败都保留文件并置本轮暂停释放，下一 tick 重试。
    function readOutboxInputs() {
      const raws = []
      for (const fp of outboxTakeTmpList()) {
        let raw
        try { raw = fs.readFileSync(fp, 'utf8') } catch (e) {
          if (e && e.code === 'ENOENT') continue
          warnHeld('outbox-take-read', e); inboxReleaseBlocked = true; return raws
        }
        try { fs.unlinkSync(fp) } catch (e) {
          if (!(e && e.code === 'ENOENT')) { warnHeld('outbox-take-cleanup', e); inboxReleaseBlocked = true; return raws }
        }
        raws.push(raw)
      }
      let exists = true
      try { fs.statSync(OUTBOX) } catch (e) {
        if (e && e.code === 'ENOENT') exists = false
        else { warnHeld('outbox-take', e); inboxReleaseBlocked = true; return raws }
      }
      if (!exists) return raws
      const tmp = path.join(DIR, 'outbox.jsonl.take-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6))
      try { fs.renameSync(OUTBOX, tmp) } catch (e) {
        if (e && e.code === 'ENOENT') return raws
        warnHeld('outbox-take', e); inboxReleaseBlocked = true; return raws
      }
      try { fs.writeFileSync(OUTBOX, '', { flag: 'wx' }) } catch { }
      let raw
      try { raw = fs.readFileSync(tmp, 'utf8') } catch (e) {
        warnHeld('outbox-take-read', e); inboxReleaseBlocked = true; return raws // tmp 保留，下一 tick 先读它
      }
      try { fs.unlinkSync(tmp) } catch (e) {
        if (!(e && e.code === 'ENOENT')) { warnHeld('outbox-take-cleanup', e); inboxReleaseBlocked = true; return raws } // tmp 保留，下轮先读它
      }
      raws.push(raw)
      return raws
    }
    // 该账号有已落群但暂存失败（待恢复）的 pending 目标：恢复前保留它的释放额度，不能被较晚暂存抢走
    function accountHasPendingOutboxHold(acct) {
      const r = readOutboxPending()
      if (!r.ok) return true
      return r.items.some((x) => x && x.account === acct)
    }
    function readOutboxPending() {
      let raw
      try { raw = fs.readFileSync(OUTBOX_PENDING, 'utf8') } catch (e) {
        if (e && e.code === 'ENOENT') return { ok: true, items: [] }
        return { ok: false, error: '读不了 outbox-pending.json：' + String((e && e.message) || e) }
      }
      let j
      try { j = JSON.parse(raw) } catch { return { ok: false, error: 'outbox-pending.json 不是合法 JSON（保留原件）' } }
      if (!isPlainObj(j) || j.version !== 1 || !Array.isArray(j.items)) return { ok: false, error: 'outbox-pending.json 格式不支持（保留原件）' }
      if (j.items.some((x) => !isPlainObj(x) || typeof x.account !== 'string' || !Number.isSafeInteger(x.cycle) || typeof x.text !== 'string')) return { ok: false, error: 'outbox-pending.json items 不合法（保留原件）' }
      return { ok: true, items: j.items.map((x) => ({ ...x })) }
    }
    function writeOutboxPending(items) {
      ensureDir()
      const chk = readOutboxPending()
      if (!chk.ok) throw new Error(chk.error)
      const tmp = OUTBOX_PENDING + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
      try {
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), items }, null, 2) + '\n')
        fs.renameSync(tmp, OUTBOX_PENDING)
      } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { } }
    }
    // 已落群记录但暂存写入失败（确定未投出）的目标：只重入暂存队列，不重复写群记录、不重复唤起其他目标
    function flushOutboxPending() {
      let r
      try { r = readOutboxPending() } catch { return }
      if (!r.ok) { warnHeld('outbox-pending', r.error); return }
      if (!r.items.length) return
      const keep = []
      for (const it of r.items) {
        try {
          holdEntry({
            account: it.account, scope: it.scope === 'group' ? 'group' : 'dm',
            room: it.room || '', roomName: it.roomName || '', from: it.from || '主人',
            text: String(it.text ?? ''), hops: Number(it.hops || 0),
            at: (typeof it.at === 'string' && it.at) ? it.at : new Date().toISOString(),
            member: isPlainObj(it.member) ? it.member : (isPlainObj(it.expected) && isPlainObj(it.expected.member) ? it.expected.member : null),
            expected: isPlainObj(it.expected) ? it.expected : undefined,
            inbox: null, cycle: it.cycle, currentlyWorking: false,
            sourceKey: (typeof it.sourceKey === 'string' && it.sourceKey) ? it.sourceKey : undefined,
          })
        } catch (e) { warnHeld('outbox-pending-hold', e); keep.push(it) }
      }
      if (keep.length !== r.items.length) {
        try { writeOutboxPending(keep) } catch (e) { warnHeld('outbox-pending-write', e) }
      }
    }
    function recordOutboxHoldFailures(room, text, from, hops, results, sourceKey) {
      const list = Array.isArray(results) ? results : []
      const fails = list.filter((r) => r && r.holdFailed && r.holdDecision && r.holdDecision.account)
      if (!fails.length) return
      const storeRes = readOutboxPending()
      if (!storeRes.ok) { warnHeld('outbox-pending', storeRes.error); return }
      const store = storeRes.items
      for (const f of fails) {
        const hd = f.holdDecision
        store.push({
          account: hd.account, cycle: hd.cycle, scope: hd.scope === 'group' ? 'group' : 'dm',
          room: hd.room || room.id, roomName: hd.roomName || room.name || room.id,
          from: from || '主人', text: String(text ?? ''), hops: Number(hops || 0),
          at: hd.at || new Date().toISOString(),
          expected: hd.expected || null, member: hd.member || (hd.expected && hd.expected.member) || null,
          sourceKey: hd.sourceKey || sourceKey || null,
          createdAt: new Date().toISOString(),
        })
      }
      try { writeOutboxPending(store) } catch (e) { warnHeld('outbox-pending-write', e) }
    }
    async function drainOutbox() {
      ensureDir()
      flushOutboxPending()
      const raws = readOutboxInputs()
      const raw = raws.join('\n')
      if (!raw.trim()) return 0
      const lines = raw.split('\n').filter((l) => l.trim())
      let info = null
      try { info = readWorkStateInfo() } catch { info = null }
      const startedAt = Date.now()
      const tasks = []
      let n = 0
      for (const line of lines) {
        let m
        try { m = JSON.parse(line) } catch { continue }
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue
        if (isDuplicateQueueId(m)) continue
        const roomsNow = readRooms()
        const room = (roomsNow.rooms ?? []).find((r) => r.id === (m.room ?? roomsNow.rooms?.[0]?.id ?? 'default'))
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
        const msgAtMs = Date.parse(msg.at ?? '')
        const atMs = Number.isFinite(Date.parse(m.at ?? '')) ? Date.parse(m.at) : (Number.isFinite(msgAtMs) ? msgAtMs : null)
        // 群记录与 hops 已按顺序落库；各目标分开并发投递（一个目标的慢 prompt 不阻塞其他目标/后续行）
        const sourceId = m.id ? String(m.id) : inboxLineKey('outbox-line', line)
        for (const t of targets) {
          const accs = new Set(memberAccountIds(t, info))
          const sourceKey = 'outbox:' + sourceId + ':' + targetLockKey(t)
          if (accs.size) markInboxBusyAccounts(accs)
          const task = (async () => {
            let results = []
            try { results = await dispatch(room, text, { from: sender, hops, targets: [t], atMs, sourceKey, noChainWrite: true }) } catch { }
            recordOutboxHoldFailures(room, text, sender, hops, results, sourceKey)
          })().catch((e) => warnHeld('outbox-target', e)).finally(() => {
            unmarkInboxBusyAccounts(accs)
            for (const a of accs) if (!inboxAccountBusy(a)) maybeReleaseAccount(a, startedAt)
          })
          tasks.push(task)
        }
      }
      if (tasks.length) await Promise.allSettled(tasks)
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
    function inboxBatchFilesStrict() {
      let names
      try { names = fs.readdirSync(DIR) } catch (e) {
        if (e && e.code === 'ENOENT') return []
        throw e
      }
      return names.filter((f) => f.startsWith(INBOX_BATCH_PREFIX) && !f.includes('.tmp-')).sort()
    }
    function inboxBatchFiles() { try { return inboxBatchFilesStrict() } catch { return [] } }
    function takeInboxBatch() {
      try {
        const target = path.join(DIR, INBOX_BATCH_PREFIX + Date.now().toString(36) + '-' + process.pid + '-' + Math.random().toString(36).slice(2, 6))
        fs.renameSync(INBOX, target)
        try { fs.writeFileSync(INBOX, '', { flag: 'wx' }) } catch { }
        return target
      } catch (e) {
        if (!(e && e.code === 'ENOENT')) { warnHeld('inbox-take', e); inboxReleaseBlocked = true }
        return null
      }
    }
    function writeBatchFile(file, lines) {
      try {
        if (!lines.length) {
          try { fs.unlinkSync(file); return true } catch (e) {
            if (e && e.code === 'ENOENT') return true
            warnHeld('batch-unlink', e)
            return false
          }
        }
        const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
        fs.writeFileSync(tmp, lines.join('\n') + '\n')
        fs.renameSync(tmp, file)
        return true
      } catch (e) { warnHeld('batch-write', e); return false }
    }
    // 逐行处理中/终态：处理前记 active，完成后再清；重启看到 active → 判中断，写 unknown 回执、不盲重投。
    const INBOX_PROGRESS = path.join(DIR, 'inbox-progress.json')
    function inboxLineKey(batchName, line) {
      return createHash('sha256').update(String(batchName) + '\n' + line).digest('hex').slice(0, 24)
    }
    function readInboxProgress() {
      let raw
      try { raw = fs.readFileSync(INBOX_PROGRESS, 'utf8') }
      catch (e) {
        if (e && e.code === 'ENOENT') return { ok: true, data: { version: 1, active: {} } }
        return { ok: false, error: '读不了 inbox-progress.json：' + String((e && e.message) || e) }
      }
      let j
      try { j = JSON.parse(raw) } catch { return { ok: false, error: 'inbox-progress.json 不是合法 JSON（保留原件）' } }
      if (!isPlainObj(j) || j.version !== 1 || !isPlainObj(j.active)) return { ok: false, error: 'inbox-progress.json 格式不支持（保留原件）' }
      for (const v of Object.values(j.active)) if (!isPlainObj(v)) return { ok: false, error: 'inbox-progress.json 的 active 条目不合法（保留原件）' }
      return { ok: true, data: { version: 1, active: { ...j.active } } }
    }
    function writeInboxProgress(data) {
      ensureDir()
      const chk = readInboxProgress()
      if (!chk.ok) throw new Error(chk.error)
      const tmp = INBOX_PROGRESS + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
      try {
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), active: data.active || {} }, null, 2) + '\n')
        fs.renameSync(tmp, INBOX_PROGRESS)
      } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { } }
    }

    // 每次只按最新磁盘内容合并本行变更（不要拿 await 前读到的整表覆盖其他批次的进度）
    function patchInboxProgress(mutate) {
      const pr = readInboxProgress()
      if (!pr.ok) throw new Error(pr.error)
      mutate(pr.data.active)
      writeInboxProgress(pr.data)
    }
    // 成员点名 → work-state 账号 id（强身份 keys 或账号 id 与别名一致；仅用于排序/占用，不放宽投递身份校验）
    function memberAccountIds(t, info) {
      const ids = []
      if (!info || !info.ok || !t) return ids
      const keys = memberWorkKeys(t)
      const aliasId = ('id:' + aliasOf(t)).toLowerCase()
      for (const [id, rec] of info.accounts) {
        if (!rec.valid) continue
        if (keys.some((k) => rec.keys.has(k)) || Array.from(rec.keys).some((k) => String(k).toLowerCase() === aliasId)) ids.push(id)
      }
      return ids
    }
    // 一行的接收账号（用于按账号协调 release；DM 由 owner-to-<账号> 直接得出）
    function inboxLineAccounts(m, rooms, info) {
      const accts = new Set()
      if (!m || typeof m !== 'object' || Array.isArray(m)) return accts
      const room = rooms.find((r) => r.id === (m.room ?? rooms[0]?.id ?? 'default'))
      if (!room || typeof room.id !== 'string') return accts
      if (room.id.startsWith('owner-to-')) { accts.add(room.id.slice('owner-to-'.length)); return accts }
      let targets = []
      try { targets = mentionOf(room, String(m.text ?? '')) } catch { targets = [] }
      if (!targets.length) { try { targets = sessionsOf(room) } catch { targets = [] } }
      for (const t of targets) for (const id of memberAccountIds(t, info)) accts.add(id)
      return accts
    }
    function outboxLineAccounts(m, rooms, info) {
      const accts = new Set()
      if (!m || typeof m !== 'object' || Array.isArray(m)) return accts
      const room = rooms.find((r) => r.id === (m.room ?? rooms[0]?.id ?? 'default'))
      if (!room || typeof room.id !== 'string') return accts
      if (room.id.startsWith('owner-to-')) { accts.add(room.id.slice('owner-to-'.length)); return accts }
      const text = String(m.text ?? '')
      const sender = String(m.from ?? 'AI')
      let targets = []
      try { targets = mentionOf(room, text).filter((t) => aliasOf(t) !== sender) } catch { targets = [] }
      for (const t of targets) for (const id of memberAccountIds(t, info)) accts.add(id)
      return accts
    }


    async function dispatchInboxEntry(m, room, from, { force = false, atMs = null, targets = null } = {}) {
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
        const results = await dispatch(room, String(m.text ?? ''), { from, hops: 0, force, atMs, inbox: m, targets: targets || undefined })
        const list = Array.isArray(results) ? results : []
        const heldRes = list.filter((r) => r && r.held)
        const actual = list.filter((r) => r && !r.held)
        if (!actual.length && heldRes.length) {
          const deferred = heldRes.some((r) => r && r.deferred)
          receipt({ room: room.id, ok: false, reason: 'held', held: true, error: deferred ? '收件人当前处于 working，释放中断，保留等待新周期' : '收件人处于工作中，消息已暂存（空闲后提醒第一条）' })
          return { held: true, deferred, outcome: deferred ? 'deferred' : 'held' }
        }
        if (!actual.length) {
          receipt({ room: room.id, ok: false, reason: 'no-target', error: '没有可投递的目标（点名没命中或房间成员为空）' })
          return { delivered: false, outcome: 'failed', error: '没有可投递的目标（点名没命中或房间成员为空）' }
        }
        // 确定没发出、只是转暂存时写 held.json 失败：单独回 hold-failed，batch 保留恢复后只入队一次
        const holdFailedRes = actual.filter((r) => r && r.holdFailed)
        if (holdFailedRes.length && holdFailedRes.length === actual.length) {
          receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: '暂存队列写入失败，消息保留在待恢复批次' })
          const pendingHold = holdFailedRes.map((r) => r && r.holdDecision).find((d) => d) || null
          return { delivered: false, outcome: 'hold-failed', pendingHold, error: '暂存队列写入失败，消息保留在待恢复批次' }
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
      // 上次已判定“应暂存”（账号/周期/原始 expected），但写 held 失败留在批次：恢复后直接重入同一队列（同账号同周期），不回落空闲直投
      const hp = isPlainObj(m.__holdPending) ? m.__holdPending : null
      if (hp && typeof hp.account === 'string' && hp.account && Number.isSafeInteger(hp.cycle) && hp.cycle >= 0) {
        const hpExpected = isPlainObj(hp.expected) && isPlainObj(hp.expected.member)
          ? hp.expected
          : (isPlainObj(m.expected) && isPlainObj(m.expected.member) ? m.expected : undefined)
        const hpScope = hp.scope === 'group' ? 'group' : 'dm'
        try {
          holdEntry({
            account: hp.account, scope: hpScope,
            room: (typeof hp.room === 'string' && hp.room) ? hp.room : room.id,
            roomName: hp.roomName || room.name || room.id, from,
            text: String(m.text ?? ''), hops: 0,
            at: (typeof hp.at === 'string' && hp.at) ? hp.at : (typeof m.at === 'string' ? m.at : ''),
            member: (room.members && room.members[0]) || (hpExpected && hpExpected.member) || null,
            expected: hpExpected, inbox: hpScope === 'group' ? null : m,
            cycle: hp.cycle, currentlyWorking: false,
          })
        } catch (e) {
          warnHeld('inbox-hold-pending', e)
          receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: '暂存队列写入失败，消息保留在待恢复批次' })
          return { resolved: false, outcome: 'hold-failed', pendingHold: hp }
        }
        receipt({ room: room.id, ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存（空闲后提醒第一条）' })
        return { resolved: true, outcome: 'held' }
      }
      const now = Date.now()
      const info = readWorkStateInfo(now)
      if (info.ok) {
        const target = inboxHoldTarget(room, info, Number.isFinite(at) ? at : null, now)
        if (target) {
          const expIn = isPlainObj(m.expected) && isPlainObj(m.expected.member) ? m.expected : null
          const expected = expIn && typeof expIn.room === 'string' && typeof expIn.account === 'string'
            ? { room: expIn.room, account: expIn.account, member: expIn.member }
            : { room: room.id, account: target.account, member: enrichMemberIdentity((room.members && room.members[0]) || null) }
          const holdPayload = {
            account: target.account, scope: 'dm', room: room.id, roomName: room.name || room.id, from,
            text: String(m.text ?? ''), hops: 0, at: (typeof m.at === 'string' && m.at ? m.at : new Date().toISOString()),
            member: (room.members && room.members[0]) || null, expected, inbox: m, cycle: target.cycle, currentlyWorking: target.currentlyWorking,
          }
          try {
            holdEntry(holdPayload)
          } catch (e) {
            warnHeld('inbox-hold', e)
            receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: '暂存队列写入失败，消息保留在待恢复批次' })
            return { resolved: false, outcome: 'hold-failed', pendingHold: holdDecisionOf(holdPayload) }
          }
          receipt({ room: room.id, ok: false, reason: 'held', held: true, error: '收件人处于工作中，消息已暂存（空闲后提醒第一条）' })
          return { resolved: true, outcome: 'held' }
        }
      }
      // 空闲直投也要核对发送方入队时固定的 expected（room/account/唯一成员/真实 session 或 thread）；
      // 校验失败 → 保留到暂存（held + warning），不回落广播/不强投。
      const v = validateInboxExpected(m, room)
      if (!v.ok) {
        const rid = String(room.id || '')
        const acct = rid.startsWith('owner-to-') ? rid.slice('owner-to-'.length) : null
        const warning = '释放失败（已保留，不广播/不强投）：' + v.error
        if (acct) {
          try {
            const recNow = readWorkStateInfo().accounts.get(acct)
            const cyc = recNow && recNow.valid && Number.isSafeInteger(recNow.cycle) ? recNow.cycle : 1
            const expIn = isPlainObj(m.expected) && isPlainObj(m.expected.member) ? m.expected : null
            const hres = holdEntry({
              account: acct, scope: 'dm', room: room.id, roomName: room.name || room.id, from,
              text: String(m.text ?? ''), hops: 0, at: (typeof m.at === 'string' && m.at ? m.at : ''),
              member: (room.members && room.members[0]) || null,
              expected: expIn ? { room: typeof expIn.room === 'string' ? expIn.room : room.id, account: typeof expIn.account === 'string' ? expIn.account : acct, member: expIn.member } : undefined,
              inbox: m, cycle: cyc, currentlyWorking: !!(recNow && recNow.valid && recNow.working),
            })
            if (hres && hres.item) markHeldWarning(hres.item.id, warning)
          } catch (e) {
            warnHeld('inbox-expected', e)
            receipt({ room: room.id, ok: false, unknown: true, reason: 'error', error: '预期身份校验失败且暂存写入失败，消息保留在待恢复批次' })
            return { resolved: false, outcome: 'expected-blocked' }
          }
          receipt({ room: room.id, ok: false, reason: 'held', held: true, error: warning })
          return { resolved: true, outcome: 'held-blocked' }
        }
        warnHeld('inbox-expected', 'room=' + rid + ' id=' + (id || '?') + ' ' + v.error)
        receipt({ room: room.id, ok: false, reason: 'blocked', error: v.error })
        return { resolved: true, outcome: 'blocked' }
      }
      const expectedTargets = v.member && !String(room.id || '').startsWith('owner-to-') ? [v.member] : null
      const res = await dispatchInboxEntry(m, room, from, { force: false, atMs: Number.isFinite(at) ? at : null, targets: expectedTargets })
      if (res && res.outcome === 'hold-failed') return { resolved: false, outcome: 'hold-failed', pendingHold: res.pendingHold || null }
      return { resolved: true, outcome: res.outcome || (res.delivered ? 'delivered' : 'unknown') }
    }

    async function processInboxBatch(file, prep) {
      const batchName = path.basename(file)
      const lines = prep && Array.isArray(prep.lines) ? prep.lines : []
      const lineAccounts = prep && Array.isArray(prep.lineAccounts) ? prep.lineAccounts : []
      if (!lines.length) return 0
      const items = lines.map((line, i) => ({
        line,
        accs: lineAccounts[i] instanceof Set ? lineAccounts[i] : new Set(),
        state: 'pending', // pending | running | done | left
        marked: true,
        key: inboxLineKey(batchName, line),
      }))
      const unmarkItem = (it) => { if (!it || !it.marked) return; it.marked = false; unmarkInboxBusyAccounts(it.accs) }
      const remainingLines = () => items.filter((it) => it.state !== 'done').map((it) => it.line)
      const pr0 = readInboxProgress()
      if (!pr0.ok) { warnHeld('inbox-progress', pr0.error); for (const it of items) unmarkItem(it); return 0 }
      // 清理本批已不在行里的旧处理中项（上次已移出行、还没来得及清进度）；只按最新文件合并
      try {
        const currentKeys = new Set(lines.map((l) => inboxLineKey(batchName, l)))
        patchInboxProgress((active) => {
          for (const k of Object.keys(active)) {
            const e = active[k]
            if (e && e.batch === batchName && !currentKeys.has(k)) delete active[k]
          }
        })
      } catch (e) { warnHeld('inbox-progress', e) }
      const startedAt = Date.now()
      let delivered = 0
      let aborted = false
      let running = 0
      const busyAccs = new Set() // 本批调度中：同账号严格按行顺序
      const blockedAccs = new Set() // 某行未决：同账号后面的行留到下一轮
      let finished = false
      let resolveAll = null
      const allDone = new Promise((r) => { resolveAll = r })
      const persist = () => {
        if (aborted) return false
        const ok = writeBatchFile(file, remainingLines())
        if (!ok) aborted = true
        return ok
      }
      const triggerRelease = (it) => {
        if (aborted) return
        for (const a of it.accs) if (!inboxAccountBusy(a)) maybeReleaseAccount(a, startedAt)
      }
      const processItem = async (it) => {
        const line = it.line
        let m
        try { m = JSON.parse(line) } catch { warnHeld('bad-inbox-json', '跳过一行无法解析的 inbox 行'); it.state = 'done'; unmarkItem(it); if (!aborted) persist(); return }
        if (!m || typeof m !== 'object' || Array.isArray(m)) { warnHeld('bad-inbox-line', '跳过一行不是对象的 inbox 行'); it.state = 'done'; unmarkItem(it); if (!aborted) persist(); return }
        const oldKey = it.key
        let activeNow
        { const pr = readInboxProgress(); if (!pr.ok) { warnHeld('inbox-progress', pr.error); it.state = 'left'; for (const a of it.accs) blockedAccs.add(a); return } activeNow = pr.data.active }
        if (ownKey(activeNow, oldKey)) {
          // 上一个插件实例/进程处理这一行时中断：结果未知，不自动重投；写 unknown 回执留人工核对
          const old = activeNow[oldKey] || {}
          const id = m.id ? String(m.id) : (old.id ? String(old.id) : null)
          const did = m.deliveryId ? String(m.deliveryId) : (old.deliveryId ? String(old.deliveryId) : null)
          writeInboxReceipt(id, { deliveryId: did, room: m.room ?? null, ok: false, unknown: true, reason: 'interrupted', error: '插件重启/处理中断，结果未知；不自动重投，请人工核对' })
          warnHeld('inbox-interrupted', 'batch=' + batchName + ' id=' + (id || '?') + ' deliveryId=' + (did || '?'))
          it.state = 'done'
          unmarkItem(it)
          if (!aborted && persist()) { try { patchInboxProgress((active) => { delete active[oldKey] }) } catch (e) { warnHeld('inbox-progress', e) } }
          return
        }
        try {
          patchInboxProgress((active) => {
            active[oldKey] = { batch: batchName, id: m.id ? String(m.id) : null, deliveryId: m.deliveryId ? String(m.deliveryId) : null, at: new Date().toISOString() }
          })
        } catch (e) { warnHeld('inbox-progress', e); it.state = 'left'; for (const a of it.accs) blockedAccs.add(a); return }
        let res
        try { res = await processInboxLine(m) } catch (e) { warnHeld('inbox-line', e); res = null }
        if (res && res.resolved) {
          it.state = 'done'
          unmarkItem(it)
          if (res.outcome === 'delivered') delivered++
          if (!aborted && persist()) {
            try { patchInboxProgress((active) => { delete active[oldKey] }) } catch (e) { warnHeld('inbox-progress', e) }
            triggerRelease(it)
          }
          return
        }
        // 未决（暂存队列暂不可用 / 暂存写失败）：行留在批次下一轮再试；持久化已判定的暂存决定（账号/周期/原始 expected）
        if (res && res.pendingHold) {
          try { it.line = JSON.stringify({ ...m, __holdPending: res.pendingHold }) } catch { }
          it.key = inboxLineKey(batchName, it.line)
        }
        it.state = 'left'
        for (const a of it.accs) blockedAccs.add(a)
        try {
          patchInboxProgress((active) => { delete active[oldKey]; if (it.key !== oldKey) delete active[it.key] })
        } catch (e) { warnHeld('inbox-progress', e) }
        if (!aborted) persist()
      }
      const launch = () => {
        if (finished) return
        if (!aborted) {
          for (const it of items) {
            if (it.state !== 'pending') continue
            let conflict = false
            for (const a of it.accs) if (busyAccs.has(a) || blockedAccs.has(a)) { conflict = true; break }
            if (conflict) continue
            it.state = 'running'
            for (const a of it.accs) busyAccs.add(a)
            running++
            Promise.resolve().then(() => processItem(it)).catch((e) => warnHeld('inbox-line-task', e)).finally(() => {
              running--
              for (const a of it.accs) busyAccs.delete(a)
              if (it.state === 'running') { it.state = 'left'; for (const a of it.accs) blockedAccs.add(a) }
              launch()
            })
          }
        }
        if (running === 0) { finished = true; resolveAll() }
      }
      launch()
      await allDone
      // 未处理/未决行的账号占用在批次结束后解除（下一轮 drainInbox 会先重新登记）；不在此触发释放
      for (const it of items) if (it.state !== 'done') unmarkItem(it)
      if (!aborted) {
        const rem = remainingLines()
        if (rem.length) writeBatchFile(file, rem)
        else { try { if (fs.existsSync(file)) fs.unlinkSync(file) } catch (e) { warnHeld('inbox-batch-unlink', e) } }
      }
      return delivered
    }

    async function drainInbox() {
      ensureDir()
      loadInboxReceipts()
      takeInboxBatch()
      let files
      try { files = inboxBatchFilesStrict() } catch (e) {
        warnHeld('inbox-batch-list', e)
        inboxReleaseBlocked = true
        return 0
      }
      if (!files.length) return 0
      let info = null
      try { info = readWorkStateInfo() } catch { info = null }
      const roomsDoc = readRooms()
      const rooms = Array.isArray(roomsDoc && roomsDoc.rooms) ? roomsDoc.rooms : []
      const tasks = []
      for (const f of files) {
        if (inboxBusyFiles.has(f)) continue
        const fp = path.join(DIR, f)
        let content
        try { content = fs.readFileSync(fp, 'utf8') } catch (e) {
          warnHeld('inbox-batch-read', 'batch=' + f + ': ' + String((e && e.message) || e))
          inboxReleaseBlocked = true // 读不到批次、归属未知：本轮暂缓释放
          continue
        }
        if (!content.trim()) {
          try { fs.unlinkSync(fp) } catch (e) { if (!(e && e.code === 'ENOENT')) warnHeld('inbox-batch-unlink', e) }
          continue
        }
        const lines = content.split('\n').filter((l) => l.trim())
        const lineAccounts = lines.map((line) => {
          let m
          try { m = JSON.parse(line) } catch { return new Set() }
          return inboxLineAccounts(m, rooms, info)
        })
        // 先同步登记本批全部行涉及的账号（释放本轮据此等待/跳过），再异步处理各批
        for (const accts of lineAccounts) markInboxBusyAccounts(accts)
        inboxBusyFiles.add(f)
        const task = processInboxBatch(fp, { lines, lineAccounts })
          .catch((e) => { warnHeld('inbox-batch-task', e); return 0 })
          .finally(() => { inboxBusyFiles.delete(f) })
        tasks.push(task)
      }
      if (!tasks.length) return 0
      const settled = await Promise.allSettled(tasks)
      let n = 0
      for (const r of settled) if (r.status === 'fulfilled') n += Number(r.value) || 0
      return n
    }

    const heldItemCycle = (x) => (Number.isSafeInteger(x && x.cycle) ? x.cycle : 1)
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
      if (cur.kind === 'codex' || cur.kind === 'qwen' || cur.kind === 'antigravity' || cur.kind === 'opencode') {
        return String(orig.target || 'primary') === String(cur.target || 'primary') && aliasOf(orig) === aliasOf(cur)
      }
      return aliasOf(orig) === aliasOf(cur)
    }
    function validateHeldDmTarget(item, room) {
      if (!room) return '房间不存在：' + String(item.room || '')
      const rid = String(item.room || '')
      if (String(room.id || '') !== rid) return '当前房间与暂存房间不一致（' + String(room.id || '') + ' ≠ ' + rid + '）'
      const inboxRoom = item.inbox && typeof item.inbox.room === 'string' ? item.inbox.room : rid
      if (inboxRoom !== rid) return '原 inbox 房间与暂存房间不一致（' + inboxRoom + ' ≠ ' + rid + '）'
      if (!rid.startsWith('owner-to-')) return '不是私聊房间：' + rid
      const acct = rid.slice('owner-to-'.length)
      if (acct !== item.account) return '房间账号与暂存目标不一致（' + acct + ' ≠ ' + String(item.account) + '）'
      const exp = isPlainObj(item.expected) ? item.expected : null
      if (exp && typeof exp.room === 'string' && exp.room && exp.room !== rid) return '原始房间与当前房间不一致（' + exp.room + ' ≠ ' + rid + '）'
      if (exp && typeof exp.account === 'string' && exp.account !== item.account) return '原始接收账号与暂存目标不一致（' + exp.account + ' ≠ ' + String(item.account) + '）'
      const members = Array.isArray(room.members) ? room.members : []
      if (members.length !== 1) return '私聊房间当前成员不是唯一一个（' + members.length + ' 个），目标有歧义'
      const original = exp && isPlainObj(exp.member) ? exp.member : item.member
      if (!original || !sameTargetMember(original, members[0])) return '私聊目标已变化（原目标与当前唯一成员不一致）'
      const idErr = validateExpectedIdentity(original, members[0])
      if (idErr) return idErr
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
      if (res.outcome === 'deferred' || res.deferred) return { outcome: 'deferred' }
      if (res.outcome === 'held') return { outcome: 'failed', error: '强制释放仍被暂存' }
      if (res.outcome === 'unknown' || res.outcome === 'error') return { outcome: 'unknown', error: res.error || '投递结果未知' }
      return { outcome: 'failed', error: res.error || '投递失败' }
    }
    async function releaseHeldGroup(item) {
      const rooms = readRooms()
      const room = (rooms.rooms ?? []).find((r) => r.id === item.room)
      if (!room) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：房间不存在：' + String(item.room || '') }
      const expected = isPlainObj(item.expected) ? item.expected : { room: item.room, account: item.account, member: item.member }
      if (typeof expected.room === 'string' && expected.room && expected.room !== item.room) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：原始房间与当前房间不一致（' + expected.room + ' ≠ ' + String(item.room) + '）' }
      if (typeof expected.account === 'string' && expected.account && expected.account !== item.account) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：原始接收账号与暂存目标不一致' }
      const original = isPlainObj(expected.member) ? expected.member : item.member
      if (!original) return { outcome: 'blocked', warning: '释放失败（已保留）：暂存项缺少原目标成员' }
      const members = Array.isArray(room.members) ? room.members : []
      const hits = members.filter((x) => sameTargetMember(original, x))
      if (hits.length === 0) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：目标成员已不在房间（或身份已变化）' }
      if (hits.length > 1) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：目标成员在房间内不唯一' }
      const idErr = validateExpectedIdentity(original, hits[0])
      if (idErr) return { outcome: 'blocked', warning: '释放失败（已保留，不广播/不强投）：' + idErr }
      // 接力消息（outbox 暂存/旧暂存缺 sourceKey 但 hops>0）释放时不能回写 chain，避免把较新的房间 hops 回退；
      // 主人主动发言（hops=0 且无 outbox sourceKey）仍由 dispatch 成功写 chain 重置。
      const isRelay = (typeof item.sourceKey === 'string' && item.sourceKey.startsWith('outbox:')) || (!item.sourceKey && Number(item.hops || 0) > 0)
      let results
      try { results = await dispatch(room, String(item.text ?? ''), { from: item.from || '主人', hops: Number(item.hops || 0), targets: [hits[0]], force: true, noChainWrite: isRelay }) }
      catch (e) { return { outcome: 'unknown', error: '投递异常：' + String((e && e.message) || e).slice(0, 240) } }
      const list = Array.isArray(results) ? results : []
      if (!list.length) return { outcome: 'failed', error: '没有可投递的目标' }
      if (list.some((r) => r && (r.deferred || r.held))) return { outcome: 'deferred' }
      if (list.every((r) => r && r.ok)) return { outcome: 'success' }
      const unknown = list.some((r) => r && (r.unknown === true || r.status === '状态未知'))
      const errs = list.map((r) => String((r && (r.alias || r.sessionId || r.kind)) || '') + '：' + String((r && r.error) || '未知错误')).join('；').slice(0, 300)
      return unknown ? { outcome: 'unknown', error: errs || '投递结果未知' } : { outcome: 'failed', error: errs || '投递失败' }
    }
    const releasingAccounts = new Set() // 本实例正在释放中的账号；重启残留的 releasing 项才按 unknown 处理
    // 账号的行处理完（busy 计数归零）后可立即重查释放；minHeldAt 用于只释放本批之前就已存在的旧暂存，
    // 避免新入队同 tick 改变 TTL/空闲直投的原有语义（只解决持续新消息饿死旧暂存）
    function maybeReleaseAccount(acct, minHeldAt) {
      if (inboxReleaseBlocked) return
      if (inboxAccountBusy(acct)) return
      if (releasingAccounts.has(acct)) return
      if (accountHasPendingOutboxHold(acct)) return
      if (minHeldAt !== undefined) {
        const r = readHeldStoreStrict()
        if (!r.ok) return
        const hasOld = r.store.items.some((x) => x.account === acct && x.status !== 'unknown' && x.status !== 'releasing' && (Date.parse(x.heldAt || '') || 0) < minHeldAt)
        if (!hasOld) return
      }
      releasingAccounts.add(acct)
      releaseAccount(acct).catch((e) => warnHeld('release-account', e)).finally(() => releasingAccounts.delete(acct))
    }
    async function releaseHeldTick() {
      try { await releaseHeld() } catch (e) { warnHeld('release-tick', e) }
    }
    // 单账号释放：同步选取/标记 releasing，await 发放，再按最新 held.json 收尾（各账号互不等待）
    async function releaseAccount(acct) {
      let cur
      { const r = readHeldStoreStrict(); if (!r.ok) { warnHeld('release', r.error); return } cur = r.store }
      const infoNow = readWorkStateInfo()
      if (!infoNow.ok) return
      const rec = infoNow.accounts.get(acct)
      if (!rec || !rec.valid || rec.working) return
      if (accountHasPendingOutboxHold(acct)) return // 更早的 pending 未恢复：保留本账号周期额度
      const targetCycle = rec.cycle
      const seen = ownKey(cur.cycleSeen, acct) && Number.isSafeInteger(cur.cycleSeen[acct]) ? cur.cycleSeen[acct] : 0
      if (!(targetCycle > seen)) return
      const items = cur.items.filter((x) => x.account === acct).sort(heldOrder)
      const eligible = items.filter((x) => x.status !== 'unknown' && x.status !== 'releasing' && heldItemCycle(x) <= targetCycle)
      if (!eligible.length) {
        // 有暂存项但都不可释放（unknown/releasing/周期未到）→ 消耗到当前周期；完全没项时不推进（防迟到入队的同周期消息被卡住）
        let changed = false
        if (items.length && !(ownKey(cur.cycleSeen, acct) && cur.cycleSeen[acct] === targetCycle)) { setOwnKey(cur.cycleSeen, acct, targetCycle); changed = true }
        if (!(ownKey(cur.working, acct) && cur.working[acct] === false)) { setOwnKey(cur.working, acct, false); changed = true }
        if (changed) { try { writeHeldStore(cur) } catch (e) { warnHeld('release-cycle', e) } }
        return
      }
      const first = eligible[0]
      // 这条消息到达所在周期（heldItemCycle）之前没结束的工作周期不能借给它（不能借到达前的空轮）
      const quota = Math.min(targetCycle, Math.max(seen + 1, heldItemCycle(first)))
      first.status = 'releasing'
      first.releaseStartedAt = new Date().toISOString()
      delete first.warning
      delete first.error
      setOwnKey(cur.cycleSeen, acct, quota)
      setOwnKey(cur.working, acct, false)
      try { writeHeldStore(cur) } catch (e) { warnHeld('release-mark-releasing', e); return }
      let out
      try {
        if (first.scope === 'dm') out = await releaseHeldInbox(first)
        else out = await releaseHeldGroup(first)
      } catch (e) { out = { outcome: 'unknown', error: String((e && e.message) || e).slice(0, 300) } }
      let fin
      { const r = readHeldStoreStrict(); if (!r.ok) { warnHeld('release-final', r.error); return } fin = r.store }
      const idx = fin.items.findIndex((x) => x.id === first.id)
      if (idx >= 0) {
        if (out && out.outcome === 'success') fin.items.splice(idx, 1)
        else if (out && out.outcome === 'blocked') {
          fin.items[idx].status = 'held'
          fin.items[idx].warning = out.warning || '目标已变化，保留暂存等待处理'
          fin.items[idx].warningAt = new Date().toISOString()
        } else if (out && out.outcome === 'deferred') {
          // 释放到一半对方又开始 working：不删除、不算失败，保留原条等下一次 working→idle
          fin.items[idx].status = 'held'
          delete fin.items[idx].warning
          delete fin.items[idx].error
          fin.items[idx].deferredAt = new Date().toISOString()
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
    }
    // 释放：只在观察到有效 work-state 的 working→idle（含过期）且持有未消费周期时，释放该账号最早 1 条；
    // 坏 work-state 一轮不当作 idle（不释放旧队列）；成功才清，确定失败保留可重试，未知/中断保留不盲重投。
    // 各账号独立启动（不串行 await）：一个账号的慢 prompt 不阻塞其他账号。
    async function releaseHeld() {
      if (inboxReleaseBlocked) return 0 // 有批次读失败（归属未知）：本轮暂缓所有释放
      const info = readWorkStateInfo()
      if (!info.ok) return 0
      let st0
      { const r = readHeldStoreStrict(); if (!r.ok) { warnHeld('release-held-store', r.error); return 0 } st0 = r.store }
      let dirty = false
      for (const it of st0.items) {
        if (it.status === 'releasing' && !releasingAccounts.has(it.account)) {
          it.status = 'unknown'
          it.error = '上次释放中断，结果未知；不自动重试'
          it.errorAt = new Date().toISOString()
          dirty = true
        }
      }
      if (dirty) { try { writeHeldStore(st0) } catch (e) { warnHeld('release-normalize', e); return 0 } }
      const accounts = [...new Set(st0.items.map((x) => x.account))]
      // working 标记（一次同步读改写，不跨 await）
      {
        const r = readHeldStoreStrict()
        if (r.ok) {
          let changed = false
          for (const acct of accounts) {
            const rec = info.accounts.get(acct)
            if (!rec || !rec.valid || !rec.working) continue
            if (!(ownKey(r.store.working, acct) && r.store.working[acct] === true)) { setOwnKey(r.store.working, acct, true); changed = true }
          }
          if (changed) { try { writeHeldStore(r.store) } catch (e) { warnHeld('release-mark', e); return 0 } }
        }
      }
      let launched = 0
      for (const acct of accounts) {
        if (releasingAccounts.has(acct)) continue // 本实例在途：不要当重启残留
        if (inboxAccountBusy(acct)) continue // 该账号自己的 inbox 批次还没入队完
        if (accountHasPendingOutboxHold(acct)) continue // 更早的 outbox pending 尚未恢复
        const rec = info.accounts.get(acct)
        if (!rec || !rec.valid || rec.working) continue
        releasingAccounts.add(acct)
        launched++
        releaseAccount(acct).catch((e) => warnHeld('release-account', e)).finally(() => releasingAccounts.delete(acct))
      }
      return launched
    }

    // 取件定时器
    let timer = null
    try {
      ensureDir()
      if (!fs.existsSync(ROOMS)) writeRooms({ rooms: [{ id: 'default', name: '群聊', members: [] }] })
      timer = setInterval(() => {
        inboxReleaseBlocked = false
        drainOutbox().catch(() => { })
        drainInbox().catch(() => { })
        releaseHeldTick()
      }, 1500)
      if (timer.unref) timer.unref()
    } catch { }

    // 自动工作钩子：DSH 会话 running/idle（以及会话销毁）自动起止租约
    if (typeof ctx.on === 'function') {
      try {
        const offStatus = ctx.on('agent/status', (payload) => { try { autoHooks.onAgentStatus(payload && payload.agent, payload && payload.status) } catch { } }, { global: true })
        if (typeof offStatus === 'function') disposers.push(offStatus)
        const offDisposed = ctx.on('agent/disposed', (payload) => { try { autoHooks.onAgentDisposed(payload && payload.agent) } catch { } }, { global: true })
        if (typeof offDisposed === 'function') disposers.push(offDisposed)
        const offCreated = ctx.on('agent/created', (payload) => { try { const a = payload && payload.agent; if (a && a.status === 'running') autoHooks.onAgentStatus(a, 'running') } catch { } }, { global: true })
        if (typeof offCreated === 'function') disposers.push(offCreated)
      } catch { }
    }

    ctx.effect?.(() => () => {
      try { if (timer) clearInterval(timer) } catch { }
      try { autoHooks.dispose() } catch { }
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
