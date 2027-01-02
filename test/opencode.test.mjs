import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseOpenCodeOutput, runOpenCodeTurn, routeId } from '../lib/opencode-bridge.mjs'
import { setQwenRunner } from '../lib/qwen-bridge.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-oc-'))
process.env.DSH_HOME = home
const dir = path.join(home, 'collab')
fs.mkdirSync(dir)
after(() => fs.rmSync(home, {recursive:true, force:true}))
const target = { mode:'standalone', accountId:'oc', workspace:home, model:'stub/dummy', exe:process.execPath, node:process.execPath, agentsFrontCli:import.meta.filename }
const turn = {dir, target, roomId:'owner-to-oc', privateRoom:true, from:'甲', text:'SECRET & | "$" 中文', agentName:'OC'}
const row = (type, part, sessionID = 'ses_Test') => JSON.stringify({type, sessionID, part}) + '\n'
const answer = row('text',{text:'OK'}) + row('step_finish',{reason:'stop'})

test('只接受同一会话的最终文字，不转发工具、推理或错误原文', () => {
  const pre = row('reasoning',{text:'private'}) + row('text',{text:'thinking'}) + row('tool_use',{text:'private'}) + row('step_finish',{reason:'tool-calls'})
  assert.equal(parseOpenCodeOutput(pre+answer).text,'OK')
  for (const bad of ['', '{}', 'x', row('text',{text:'incomplete'}), row('text',{text:'x'},'ses_Other') + answer,
    answer + JSON.stringify({type:'error',error:{message:'SECRET'}})]) {
    assert.throws(() => parseOpenCodeOutput(bad), e => e.status === '结果未知' && !e.message.includes('SECRET'))
  }
  assert.throws(() => parseOpenCodeOutput(JSON.stringify({type:'error',error:{status:429,message:'SECRET'}})), /429/)
})

// Node 代替 opencode，直接执行工作区中的 run，真实测试 stdin/argv/进程退出。
fs.writeFileSync(path.join(home,'run'), `
const fs = require('node:fs'), args = process.argv.slice(2)
const body = fs.readFileSync(0,'utf8')
const sid = args.includes('--session') ? args[args.indexOf('--session')+1] : 'ses_' + require('node:crypto').randomUUID().replaceAll('-','')
fs.appendFileSync('calls', JSON.stringify({args,body,permission:JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).permission})+'\\n')
if(body.includes('FAIL429')){ console.log(JSON.stringify({type:'error',error:{status:429,message:'SECRET'}}));process.exit(1) }
if(body.includes('HANG')) setTimeout(()=>{},5000)
for(const [type,part] of [['text',{text:'OK'}],['step_finish',{reason:'stop'}]]) console.log(JSON.stringify({type,part,sessionID:sid}))
`)
const calls = () => fs.readFileSync(path.join(home,'calls'),'utf8').trim().split('\n').map(x=>JSON.parse(x))

test('按私聊发件人、房间与模型隔离，群内续接，消息只走 stdin', async () => {
  const a = await runOpenCodeTurn(turn)
  const b = await runOpenCodeTurn({...turn,from:'乙'})
  const c = await runOpenCodeTurn({...turn,target:{...target,model:'stub/other'}})
  const group = {...turn,roomId:'group',privateRoom:false}
  const g = await runOpenCodeTurn(group)
  assert.equal(new Set([a,b,c,g].map(x=>x.sessionId)).size,4)
  assert.equal((await runOpenCodeTurn({...group,from:'乙'})).sessionId,g.sessionId)
  assert.equal((await runOpenCodeTurn(turn)).sessionId,a.sessionId)
  const first = calls()[0]
  assert.deepEqual(first.args,['--standalone','--format','json','--model','stub/dummy'])
  assert.match(first.body,/SECRET.*中文/)
  assert.equal(first.permission,'deny')
  assert.ok(!JSON.stringify(fs.readdirSync(dir,{recursive:true}).filter(p=>p.endsWith('.json')).map(p=>fs.readFileSync(path.join(dir,p),'utf8'))).includes('SECRET'))
})

test('区分启动前拒绝、429 和超时，不泄露原文', async () => {
  await assert.rejects(runOpenCodeTurn({...turn,target:{...target,exe:'bad.cmd'}}),e=>e.status==='未投递')
  await assert.rejects(runOpenCodeTurn({...turn,text:'FAIL429'}),e=>e.status==='结果未知' && /429/.test(e.message) && !/SECRET/.test(e.message))
  await assert.rejects(runOpenCodeTurn({...turn,text:'HANG',timeoutMs:300}),/超时/)
})

test('插件路由、群聊回传、私聊回传与关闭开关', async () => {
  const member = {kind:'opencode',target:'primary',alias:'OC',label:'OC',sessionId:routeId(target)}
  const cfg = enabled => fs.writeFileSync(path.join(dir,'opencode-bridge.json'),JSON.stringify({enabled,targets:{primary:target}}))
  fs.writeFileSync(path.join(dir,'rooms.json'), JSON.stringify({rooms:[{id:'default',name:'群聊',members:[member]},{id:'owner-to-oc',name:'私聊',members:[member]}]}))
  const replies = [], routes = new Map()
  let dispose
  setQwenRunner(async (exe,args)=>{replies.push(args);return {stdout:'ok'}})
  const plugin = (await import('../lib/index.js')).default
  plugin.apply({get:()=>({requestRejection:()=>undefined}),webServer:{register:r=>{routes.set(r.path,r);return ()=>{}}},sessionController:{async prompt(){assert.fail()}},effect:fn=>{dispose=fn()}})
  const say = async room => routes.get('/dsh-collab/api/say').handler({method:'POST',url:'/',headers:{host:'127.0.0.1:1'},async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({room,text:'@OC hello'}))}}, {writeHead(){},end(){}})
  try {
    cfg(false); await say('default'); assert.equal(replies.length,0)
    cfg(true); await say('default'); assert.equal(replies[0][1],'say')
    await say('owner-to-oc'); assert.equal(replies[1][1],'to-owner')
    assert.ok(replies[1].includes('oc'))
    const inbox = async (id, text, expected = member) => {
      const room = 'owner-to-oc'
      const entry = {id,from:'Tester',room,text:'@OC '+text,at:new Date().toISOString(),expected:{room,account:'oc',member:expected}}
      fs.appendFileSync(path.join(dir,'inbox.jsonl'),JSON.stringify(entry)+'\n')
      const receipts = path.join(dir,'inbox-receipts.jsonl')
      for (let i=0;i<100;i++) {
        await new Promise(resolve=>setTimeout(resolve,100))
        if (!fs.existsSync(receipts)) continue
        const receipt = fs.readFileSync(receipts,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)).find(r=>r.id===id)
        if (receipt) return receipt
      }
      assert.fail('缺少回执 '+id)
    }
    assert.match((await inbox('disabled','hello')).error,/未投递/)
    fs.writeFileSync(path.join(dir,'opencode-bridge.json'), JSON.stringify({enabled:true,allowAgents:true,agentCooldownMs:0,targets:{primary:target}}))
    const old = {...member,sessionId:routeId({...target,model:'stub/old'})}
    assert.equal((await inbox('member','hello')).ok,true)
    assert.deepEqual(replies[2].slice(1,3),['dm-to','Tester'])
    const rejected = await inbox('bad','FAIL429')
    assert.equal(rejected.unknown,true)
    assert.match(rejected.error,/429/)
    assert.doesNotMatch(rejected.error,/SECRET/)
    assert.equal((await inbox('stale','hello',old)).reason,'held')
    assert.equal(replies.length,3)
  } finally { dispose?.(); setQwenRunner(null) }
})
