// 本地工具。只查询会话元数据，永不向模型发消息。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { sharedClient, validSid, BridgeError } from '../lib/opencode-shared.mjs'

const dir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'collab')
const file = path.join(dir, 'opencode-bridge.json')
const read = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
function fail(msg) { throw new BridgeError(msg, '未投递') }
function available(s) {
  return validSid(s?.id) && !s.parentID && !s.revert && s.time?.archived == null &&
    !s.metadata?.agentsFrontScope && typeof s.location?.directory === 'string' && path.isAbsolute(s.location.directory)
}

async function main() {
  const [cmd = 'list', id, name = 'primary', ...extra] = process.argv.slice(2)
  if (!['list','bind'].includes(cmd) || extra.length || (cmd === 'list' && id) ||
      (id !== undefined && !validSid(id)) || !/^[\w.-]+$/.test(name))
    fail('用法：node bin/opencode.mjs list | bind [ses_会话编号 [目标名]]')
  let sid = id
  if (!sid) {
    const list = await sharedClient()('/session?limit=100')
    if (!Array.isArray(list)) fail('无法读取本机会话列表')
    const choices = list.filter(available)
    if (!choices.length) fail('最近 100 条里没有可绑定的主会话。请先在桌面打开工作目录并创建会话。')
    for (const [i,s] of choices.entries()) {
      console.log('[' + (i+1) + '] ' + clean(s.title || '未命名') + '  ' + s.id)
      console.log('    ' + clean(s.location.directory) + '  ' + clean(s.model?.id || '未选模型'))
    }
    if (cmd === 'list') return
    console.log('绑定后，主人私聊沿用所选会话的上下文、模型与工具权限。建议选专用会话。')
    const rl = createInterface({input:process.stdin,output:process.stdout})
    try {
      const reply = (await rl.question('输入要绑定的序号，直接回车取消：')).trim()
      if (!reply) return
      if (!/^\d+$/.test(reply) || !choices[Number(reply)-1]) fail('没有这个序号')
      sid = choices[Number(reply)-1].id
    } finally { rl.close() }
  }
  const s = await sharedClient()('/session/'+sid)
  if (!available(s) || s.id !== sid || !fs.statSync(s.location.directory,{throwIfNoEntry:false})?.isDirectory())
    fail('会话或工作目录不可用，不能选择归档、子会话或桥自动建立的会话。')
  const original = read()
  let cfg
  if (original === null) {
    if (name !== 'primary' || !s.model?.providerID || !s.model?.id) fail('初次绑定请使用 primary 并先在桌面选好模型。')
    cfg = {enabled:false,allowAgents:false,targets:{primary:{
      accountId:'oc',node:process.execPath,agentsFrontCli:'E:/AgentsFront/agent.mjs',
      model:s.model.providerID+'/'+s.model.id+(s.model.variant ? '#'+s.model.variant : ''),
    }}}
  } else {
    try { cfg = JSON.parse(original) } catch { fail('现有桥配置 JSON 损坏，未覆盖。') }
  }
  if (!Object.hasOwn(cfg?.targets || {},name) || !cfg.targets[name]?.accountId)
    fail('现有配置缺少指定目标或账号，未覆盖。')
  if (Object.entries(cfg.targets).some(([k,v])=>k!==name && v?.sessionId===sid)) fail('该会话已被其他目标绑定。')
  const target = cfg.targets[name]
  Object.assign(target,{mode:'shared',sessionId:sid,workspace:s.location.directory})
  fs.mkdirSync(dir,{recursive:true})
  const temp = file+'.tmp-'+randomUUID()
  try {
    fs.writeFileSync(temp,JSON.stringify(cfg,null,2)+'\n',{flag:'wx',mode:0o600})
    if (read() !== original) fail('配置同时被修改，请重试。')
    fs.renameSync(temp,file)
  } finally {
    try { fs.unlinkSync(temp) } catch {}
  }
  console.log('已绑定 '+clean(target.accountId)+' 的主人私聊 → '+clean(s.title)+' '+sid)
  console.log(file)
  if (cfg.enabled !== true) console.log('桥尚未启用。核对账号表和回传路径后再设 enabled 为 true。')
}

main().catch(e=>{
  console.error(e instanceof BridgeError ? e.message : '读取本机服务或保存配置失败，请检查访问权限。')
  process.exitCode=1
})
