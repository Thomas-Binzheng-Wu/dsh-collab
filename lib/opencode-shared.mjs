// OpenCode 2.7 managed service. Never bootstrap another daemon or follow redirects.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { randomUUID } from 'node:crypto'

export const validSid = s => typeof s === 'string' && /^ses_[a-zA-Z0-9_-]{1,128}$/.test(s)
export class BridgeError extends Error {
  constructor(message, status = '结果未知') { super(message); this.status = status }
}
export function rejectBefore(message) { throw new BridgeError(message, '未投递') }

export function sharedClient(timeoutMs = 10000) {
  const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  let service
  try { service = JSON.parse(fs.readFileSync(path.join(state, 'opencode', 'service.json'), 'utf8')) }
  catch { rejectBefore('未找到 OpenCode 本机服务，请先打开桌面端') }
  const port = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(service?.url)?.[1]
  if (!Number(port) || Number(port) > 65535 || typeof service?.password !== 'string' || !service.password)
    rejectBefore('OpenCode 本机服务地址或认证配置无效')
  const deadline = Date.now() + timeoutMs
  let submitted = false
  return (endpoint, body) => new Promise((resolve, reject) => {
    const fail = msg => reject(new BridgeError(msg, submitted ? '结果未知' : '未投递'))
    const ms = deadline - Date.now()
    if (ms <= 0) return fail('OpenCode 共享服务超时')
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const timer = setTimeout(() => { fail('OpenCode 共享服务超时'); req.destroy() }, ms)
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/api' + endpoint, agent: false,
      auth: 'opencode:' + service.password, method: payload === undefined ? 'GET' : 'POST',
      headers: payload === undefined ? {} : {'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)},
    }, res => {
      const chunks = []
      let length = 0
      res.on('error', () => fail('OpenCode 响应中断'))
      res.on('data', chunk => {
        length += chunk.length
        if (length > 8 * 1024 * 1024) { fail('OpenCode 响应超限'); res.destroy(); return }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (res.statusCode === 204) return resolve(null)
        if (res.statusCode !== 200) return fail('OpenCode 共享服务 HTTP ' + res.statusCode +
          (res.statusCode === 404 ? '，请检查绑定的会话是否仍存在' : ''))
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')).data) }
        catch { fail('OpenCode 共享服务返回异常') }
      })
    })
    req.on('error', () => fail('无法连接 OpenCode 本机服务，请确认桌面端已启动'))
    req.on('close', () => clearTimeout(timer))
    if (endpoint.endsWith('/prompt')) submitted = true
    req.end(payload)
  })
}

function canonical(dir) {
  const p = fs.realpathSync.native(dir)
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function modelRef(spec) {
  const slash = spec.indexOf('/')
  const [id, variant] = spec.slice(slash+1).split('#')
  return {providerID:spec.slice(0,slash), id, ...(variant ? {variant} : {})}
}

function finalText(messages, messageId) {
  if (!Array.isArray(messages)) throw new BridgeError('会话未返回消息')
  const idx = messages.findIndex(m => m?.type === 'user' && m.id === messageId)
  if (idx < 2) throw new BridgeError('未找到本次提问及完整回复')
  const [idle, last, ...earlier] = messages.slice(0,idx)
  if (idle?.type !== 'idle' || idle.outcome !== 'succeeded' || last?.type !== 'assistant' ||
      last.finish !== 'stop' || last.error || !Array.isArray(last.content) ||
      earlier.some(m => m?.type !== 'assistant' || m.finish !== 'tool-calls')) {
    if ([idle,last].some(m=>m?.error?.status===429 || m?.error?.type==='provider.free-limit'))
      throw new BridgeError('OpenCode 模型限流或额度不足（429）')
    throw new BridgeError('会话未正常结束或有其他输入，已停止回传，请在桌面核对')
  }
  const text = last.content.filter(x => x.type === 'text' && typeof x.text === 'string').map(x=>x.text).join('\n').trim()
  if (!text) throw new BridgeError('OpenCode 未返回最终文字')
  return text
}

export async function sharedTurn({target, pinned, previous, key, input, timeoutMs, save}) {
  const api = sharedClient(timeoutMs)
  const sid = pinned || previous
  const info = sid ? await api('/session/'+sid) : await api('/session',{
    title:'AgentsFront · '+target.accountId+' · '+key.slice(0,8),
    location:{directory:target.workspace}, model:modelRef(target.model),
    metadata:{agentsFrontScope:key}, permissions:[{action:'*',resource:'*',effect:'deny'}],
  })
  if (!validSid(info?.id) || (sid && info.id !== sid) || info.parentID || info.time?.archived != null || info.revert)
    rejectBefore('OpenCode 目标不存在、不是主会话、已归档或正在回退')
  let matches = false
  try { matches = canonical(info.location.directory) === canonical(target.workspace) } catch {}
  if (!matches) rejectBefore('OpenCode 会话目录与配置不符')
  if (pinned ? info.metadata?.agentsFrontScope : info.metadata?.agentsFrontScope !== key)
    rejectBefore('OpenCode 自动会话归属不符，不能跨来源复用或改绑')
  if (!pinned) {
    const rules = info.permissions
    if (rules?.length !== 1 || rules[0].action !== '*' || rules[0].resource !== '*' || rules[0].effect !== 'deny')
      rejectBefore('OpenCode 自动会话工具权限已变化')
    if (!previous) save(info.id)
  }
  const base = '/session/'+info.id
  const queue = await api(base+'/inbox')
  const active = await api('/session/active')
  if (!Array.isArray(queue) || queue.length || !active || typeof active !== 'object' || Array.isArray(active) || Object.hasOwn(active,info.id))
    rejectBefore('OpenCode 会话正在工作或已有待处理消息，请稍后重试')
  // queue 不插队。发生竞态时只认本条 ID 之后、没有其他输入的一段完整回复。
  const id = 'msg_' + randomUUID().replaceAll('-','')
  const sent = await api(base+'/prompt',{id,text:input,delivery:'queue'})
  if (sent?.id !== id || sent.sessionID !== info.id) throw new BridgeError('OpenCode 入队回执不符')
  await api('/experimental'+base+'/wait',{})
  const messages = await api(base+'/message?order=desc&limit=64')
  return {text:finalText(messages,id),sessionId:info.id,resumed:!!sid}
}
