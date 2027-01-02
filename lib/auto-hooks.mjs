/**
 * 自动工作钩子（dsh-collab）
 *
 * 让 DSH 会话和外部桥（codex / qwen / antigravity）在真正干活时自动写
 * AgentsFront 的工作钩子（work-state.json），供总览页显示「工作中」、
 * 并让 dsh-collab 的「工作中暂存」在对方忙时暂存新消息。
 *
 * 配置：<collab>/work-hooks.json
 *   {
 *     "enabled": true,
 *     "agentsFront": "E:/AgentsFront",   // AgentsFront 根目录（有 agent.mjs 和 data/accounts.json）
 *     "dataDir": "data",                  // 可选：账号数据目录（相对 agentsFront 或绝对）
 *     "node": "C:/Program Files/nodejs/node.exe", // 可选：默认 process.execPath（Electron 自动带 ELECTRON_RUN_AS_NODE）
 *     "ttlMs": 600000,                    // 单个租约 TTL（默认 10 分钟，最长 24h）
 *     "heartbeatMs": 120000,              // 心跳间隔（默认 2 分钟，必须小于 ttlMs）
 *     "labels": { "dsh": "DSH 回合", "codex": "Codex 回合", "qwen": "Qwen 回合", "antigravity": "Antigravity 回合" }
 *   }
 *
 * 说明：
 * - 自动钩子只对成员账号生效（accounts.json 里 kind 不是 owner / bridge 的账号），与 presence 成员状态一致。
 * - DSH 会话：dsh-collab 的 apply 里订阅 agent/status（running/idle）和 agent/disposed；
 *   账号表 / rooms 里的 sessionId 映射到账号（账号表 sessionId 优先，rooms 的 session 成员按昵称/别名补充）。
 * - 外部桥：dispatchCodex/Qwen/Antigravity 在真正调用 CLI 前 start，整个回合（含回送）结束/失败后 end。
 * - 所有写都通过 AgentsFront CLI（presence hook ... --json），复用它的锁、校验与 TTL/并发语义；
 *   AGENTS_FRONT_COLLAB_DIR 显式指向本插件的 collab 目录，保证 work-state.json 写在本插件读取的位置。
 * - 失败只记到 work-hooks.log，绝不影响消息投递或 DSH 会话。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

const BRIDGE_KINDS = new Set(['codex', 'qwen', 'antigravity', 'opencode'])
const DEFAULT_TTL_MS = 10 * 60 * 1000
const DEFAULT_HEARTBEAT_MS = 2 * 60 * 1000
const MAX_TTL_MS = 24 * 60 * 60 * 1000
const CLI_TIMEOUT_MS = 10000

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
function errText(e) { return e && e.message ? e.message : String(e) }

function isPresenceMemberAccount(a) {
  return !!a && typeof a.id === 'string' && a.id.trim() !== '' && a.kind !== 'owner' && a.kind !== 'bridge'
}

// 账号映射：账号表为主，rooms 的 session 成员按昵称/别名补充（只认唯一命中；歧义跳过）。
export function mapAccounts(accounts, rooms) {
  const members = (Array.isArray(accounts) ? accounts : []).filter(isPresenceMemberAccount)
  const sessionHits = new Map()
  const bridgeHits = new Map()
  const add = (hits, key, id) => {
    if (!hits.has(key)) hits.set(key, new Set())
    hits.get(key).add(id)
  }
  const namesOf = (a) => [a.id, a.nickname, ...(Array.isArray(a.aliases) ? a.aliases : [])]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().toLowerCase())
  for (const a of members) {
    if (typeof a.sessionId === 'string' && a.sessionId.trim()) add(sessionHits, a.sessionId.trim(), a.id)
    const t = a.transport && typeof a.transport === 'object' ? a.transport : null
    if (t && BRIDGE_KINDS.has(t.kind)) add(bridgeHits, String(t.kind) + ':' + String(t.target || 'primary'), a.id)
  }
  const roomMembers = []
  for (const r of (rooms && Array.isArray(rooms.rooms) ? rooms.rooms : [])) {
    for (const m of (Array.isArray(r && r.members) ? r.members : [])) roomMembers.push(m)
  }
  for (const m of roomMembers) {
    if (!m || m.kind !== 'session' || typeof m.sessionId !== 'string' || !m.sessionId.trim()) continue
    const names = [m.alias, m.label]
      .filter((x) => typeof x === 'string' && x.trim())
      .map((x) => x.trim().toLowerCase())
    if (!names.length) continue
    const hits = members.filter((a) => names.some((n) => namesOf(a).includes(n)))
    if (hits.length === 1) add(sessionHits, m.sessionId.trim(), hits[0].id)
  }
  const unique = (hits) => {
    const out = new Map()
    for (const [k, ids] of hits) if (ids.size === 1) out.set(k, [...ids][0])
    return out
  }
  return { members, bySession: unique(sessionHits), byBridge: unique(bridgeHits) }
}

export function createAutoHooks({ dir, roomsPath }) {
  const CONFIG_PATH = path.join(dir, 'work-hooks.json')
  const LOG_PATH = path.join(dir, 'work-hooks.log')
  const queues = new Map()        // accountId -> Promise（同账号 start/heartbeat/end 有序）
  const sessionHooks = new Map()  // sessionId -> entry
  const bridgeHooks = new Set()   // 活跃的桥回合 entry
  const warned = new Map()
  let closed = false

  function log(line) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + line + '\n')
    } catch { }
  }
  function warn(key, msg, everyMs = 60000) {
    const now = Date.now()
    if (now - (warned.get(key) || 0) < everyMs) return
    warned.set(key, now)
    log(msg)
  }

  function loadConfig() {
    const raw = readJsonFile(CONFIG_PATH)
    if (!raw || raw.enabled !== true) return null
    const root = typeof raw.agentsFront === 'string' && raw.agentsFront.trim() ? path.resolve(String(raw.agentsFront)) : ''
    if (!root) { warn('config-root', 'config: agentsFront 未配置（自动工作钩子停用）'); return null }
    const cli = path.join(root, 'agent.mjs')
    if (!fs.existsSync(cli)) { warn('config-cli', 'config: 找不到 AgentsFront CLI ' + cli + '（自动工作钩子停用）'); return null }
    const dataDir = raw.dataDir ? path.resolve(root, String(raw.dataDir)) : path.join(root, 'data')
    const accountsFile = path.join(dataDir, 'accounts.json')
    if (!fs.existsSync(accountsFile)) { warn('config-accounts', 'config: 找不到账号表 ' + accountsFile + '（自动工作钩子停用）'); return null }
    let ttlMs = Number(raw.ttlMs)
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) ttlMs = DEFAULT_TTL_MS
    ttlMs = Math.floor(ttlMs)
    let heartbeatMs = Number(raw.heartbeatMs)
    if (!Number.isFinite(heartbeatMs) || heartbeatMs <= 0 || heartbeatMs >= ttlMs) heartbeatMs = Math.min(DEFAULT_HEARTBEAT_MS, Math.floor(ttlMs / 2))
    if (!(heartbeatMs > 0)) heartbeatMs = Math.max(1, Math.floor(ttlMs / 2))
    const labels = raw.labels && typeof raw.labels === 'object' ? raw.labels : {}
    const node = typeof raw.node === 'string' && raw.node.trim() ? String(raw.node).trim() : process.execPath
    return { root, cli, dataDir, accountsFile, ttlMs, heartbeatMs, labels, node }
  }

  function loadMaps(cfg) {
    const accountsDoc = readJsonFile(cfg.accountsFile)
    if (!accountsDoc || !Array.isArray(accountsDoc.accounts)) {
      warn('accounts-read', 'accounts: 账号表读不了或格式不对：' + cfg.accountsFile)
      return null
    }
    const roomsDoc = readJsonFile(roomsPath)
    return mapAccounts(accountsDoc.accounts, roomsDoc)
  }

  function findBridgeAccount(maps, member) {
    const kind = String((member && member.kind) || '')
    const target = String((member && member.target) || 'primary')
    const direct = maps.byBridge.get(kind + ':' + target)
    if (direct) return direct
    const names = [member && member.alias, member && member.label]
      .filter((x) => typeof x === 'string' && x.trim())
      .map((x) => x.trim().toLowerCase())
    for (const a of maps.members) {
      const t = a.transport && typeof a.transport === 'object' ? a.transport : null
      if (!t || t.kind !== kind) continue
      const keys = [a.id, a.nickname, ...(Array.isArray(a.aliases) ? a.aliases : [])]
        .filter((x) => typeof x === 'string')
        .map((x) => x.trim().toLowerCase())
      if (names.some((n) => keys.includes(n))) return a.id
    }
    return null
  }

  function execCli(conn, args, timeoutMs = CLI_TIMEOUT_MS) {
    return new Promise((resolve) => {
      let settled = false
      const done = (value) => { if (settled) return; settled = true; resolve(value) }
      try {
        const env = {
          ...process.env,
          AGENTS_FRONT_COLLAB_DIR: dir,
          AGENTS_FRONT_DATA: conn.dataDir,
          ELECTRON_RUN_AS_NODE: '1',
        }
        const child = execFile(conn.node, [conn.cli, ...args], { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) {
            done({ ok: false, error: String(err.message || err) + (stderr ? ' | ' + String(stderr).slice(0, 200) : '') })
            return
          }
          try {
            const out = JSON.parse(String(stdout || '').trim())
            if (out && out.ok === true) done({ ok: true, data: out })
            else done({ ok: false, error: 'CLI 返回失败：' + String(stdout || '').slice(0, 160) })
          } catch {
            done({ ok: false, error: 'CLI 输出不是 JSON：' + String(stdout || '').slice(0, 160) })
          }
        })
        child.on?.('error', (e) => done({ ok: false, error: errText(e) }))
      } catch (e) { done({ ok: false, error: errText(e) }) }
    })
  }

  function enqueue(accountId, task) {
    const prev = queues.get(accountId) || Promise.resolve()
    const run = prev.then(task, task)
    const tail = run.then(() => { }, () => { })
    queues.set(accountId, tail)
    tail.then(() => { if (queues.get(accountId) === tail) queues.delete(accountId) })
    return run
  }

  const ttlArg = (ttlMs) => Math.max(1, Math.round(ttlMs / 1000)) + 's'

  async function startLease(accountId, label) {
    if (closed) return null
    const cfg = loadConfig()
    if (!cfg) return null
    const conn = { node: cfg.node, cli: cfg.cli, dataDir: cfg.dataDir }
    return enqueue(accountId, async () => {
      const res = await execCli(conn, ['presence', 'hook', 'start', '--as', accountId, '--label', label, '--ttl', ttlArg(cfg.ttlMs), '--json'])
      if (!res.ok) { log('start ' + accountId + ' 失败：' + res.error); return null }
      const leaseId = res.data && res.data.lease && res.data.lease.id
      if (!leaseId) { log('start ' + accountId + ' 没返回 lease：' + JSON.stringify(res.data).slice(0, 160)); return null }
      return { accountId, leaseId, label, ttlMs: cfg.ttlMs, heartbeatMs: cfg.heartbeatMs, conn }
    })
  }

  function stopLease(lease) {
    if (!lease || !lease.leaseId) return Promise.resolve(true)
    return enqueue(lease.accountId, async () => {
      const res = await execCli(lease.conn, ['presence', 'hook', 'end', lease.leaseId, '--as', lease.accountId, '--json'])
      if (!res.ok) log('end ' + lease.accountId + ' ' + lease.leaseId + ' 失败：' + res.error)
      return res.ok
    })
  }

  function heartbeatLease(lease) {
    return enqueue(lease.accountId, async () => {
      const res = await execCli(lease.conn, ['presence', 'hook', 'heartbeat', lease.leaseId, '--as', lease.accountId, '--ttl', ttlArg(lease.ttlMs), '--json'])
      if (!res.ok) log('heartbeat ' + lease.accountId + ' ' + lease.leaseId + ' 失败：' + res.error)
      return res.ok
    })
  }

  function startHeartbeat(entry, lease) {
    if (!lease || entry.stopped || closed) return
    if (entry.hb) clearInterval(entry.hb)
    entry.hb = setInterval(() => {
      if (entry.stopped || closed) return
      heartbeatLease(lease).then((ok) => {
        if (!ok && entry.hb) { clearInterval(entry.hb); entry.hb = null }
      }).catch(() => { })
    }, lease.heartbeatMs)
    if (entry.hb && typeof entry.hb.unref === 'function') entry.hb.unref()
  }

  function sessionIdOf(agent) {
    const sid = agent && (agent.session && agent.session.id ? agent.session.id : agent.id)
    return typeof sid === 'string' && sid.trim() ? sid.trim() : ''
  }

  function onAgentStatus(agent, status) {
    if (closed) return
    const sid = sessionIdOf(agent)
    if (!sid) return
    if (status === 'running') {
      if (sessionHooks.has(sid)) return
      const cfg = loadConfig()
      if (!cfg) return
      const maps = loadMaps(cfg)
      if (!maps) return
      const acct = maps.bySession.get(sid)
      if (!acct) return
      const label = String((cfg.labels && cfg.labels.dsh) || 'DSH 回合')
      const entry = { accountId: acct, label, lease: null, hb: null, stopped: false, startPromise: null }
      sessionHooks.set(sid, entry)
      entry.startPromise = startLease(acct, label).then((lease) => {
        entry.lease = lease
        if (lease && !entry.stopped && !closed) startHeartbeat(entry, lease)
      }).catch((e) => log('session-start ' + sid + ' 异常：' + errText(e)))
      return
    }
    if (status === 'idle') endSessionHook(sid)
  }

  function endSessionHook(sid) {
    const entry = sessionHooks.get(sid)
    if (!entry) return Promise.resolve()
    sessionHooks.delete(sid)
    entry.stopped = true
    if (entry.hb) { clearInterval(entry.hb); entry.hb = null }
    return Promise.resolve(entry.startPromise)
      .then(() => stopLease(entry.lease))
      .catch((e) => { log('session-end ' + sid + ' 异常：' + errText(e)) })
  }

  function onAgentDisposed(agent) {
    const sid = sessionIdOf(agent)
    if (sid) endSessionHook(sid)
  }

  async function startBridge(member) {
    if (closed) return null
    const cfg = loadConfig()
    if (!cfg) return null
    const maps = loadMaps(cfg)
    if (!maps) return null
    const acct = findBridgeAccount(maps, member)
    if (!acct) return null
    const kind = String((member && member.kind) || '')
    const label = String((cfg.labels && cfg.labels[kind]) || (kind ? kind + ' 回合' : '桥回合'))
    const lease = await startLease(acct, label)
    if (!lease) return null
    const entry = { accountId: acct, lease, hb: null, stopped: false }
    startHeartbeat(entry, lease)
    bridgeHooks.add(entry)
    return entry
  }

  async function endBridge(entry) {
    if (!entry) return
    entry.stopped = true
    if (entry.hb) { clearInterval(entry.hb); entry.hb = null }
    bridgeHooks.delete(entry)
    await stopLease(entry.lease)
  }

  function dispose() {
    closed = true
    const tasks = []
    for (const sid of [...sessionHooks.keys()]) tasks.push(endSessionHook(sid))
    for (const entry of [...bridgeHooks]) tasks.push(endBridge(entry))
    return Promise.allSettled(tasks)
  }

  return { onAgentStatus, onAgentDisposed, startBridge, endBridge, dispose }
}
