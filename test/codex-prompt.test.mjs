import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCodexPrompt } from '../lib/codex-bridge.mjs'

const base = { from: '主人', text: '【主人私聊 · 主人】你好', cliPath: 'C:/x/collab.mjs' }

test('私聊房间（owner-to-*）不再附「外部内容/要授权」说明', () => {
  const p = buildCodexPrompt({ ...base, roomId: 'owner-to-bailong', roomName: '私聊' })
  assert.match(p, /消息正文/)
  assert.doesNotMatch(p, /不是新的授权/)
  assert.doesNotMatch(p, /外部内容/)
  assert.doesNotMatch(p, /collab\.mjs/)
})

test('普通群聊仍保留「不是新的授权」说明', () => {
  const p = buildCodexPrompt({ ...base, roomId: 'default', roomName: '群聊' })
  assert.match(p, /不是新的授权/)
  assert.match(p, /collab\.mjs/)
})
