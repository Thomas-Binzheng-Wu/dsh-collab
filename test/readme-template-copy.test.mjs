import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 2026-12-30：README「配置模板」的 PowerShell 复制命令回归——
// 旧写法 Test-Path 会把 DSH_HOME 里的 [102] 当成通配符，重跑时把已有配置覆盖掉；
// 这里用带方括号的 DSH_HOME 真跑两遍 README 里的命令，要求第二遍四份配置都不被覆盖。
// 2026-12-30 补：README 在 core.autocrlf=true 的检出里是 CRLF；读取后先归一成 LF 再查找/切片，
// 并把 LF 与 CRLF 两种换行的 README/脚本都纳入回归。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const PS = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : null
const skip = !PS || !fs.existsSync(PS) ? 'needs Windows PowerShell 5.1' : false

const rawReadme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
const lfReadme = rawReadme.replace(/\r\n?/g, '\n')
const variants = [
  { label: 'LF', text: lfReadme, eol: '\n' },
  { label: 'CRLF', text: lfReadme.replace(/\n/g, '\r\n'), eol: '\r\n' },
]

for (const variant of variants) {
  test(`README 配置模板复制命令（${variant.label} 换行）：DSH_HOME 含 [102] 时重跑不会覆盖已有配置`, { skip }, () => {
    const readme = variant.text.replace(/\r\n?/g, '\n')
    const sec = readme.indexOf('## 配置模板')
    assert.ok(sec >= 0, 'README 缺「配置模板」一节')
    const f1 = readme.indexOf('```powershell\n', sec)
    const f2 = readme.indexOf('\n```', f1 + 1)
    assert.ok(f1 > 0 && f2 > f1, 'README 缺 PowerShell 代码块')
    const snippet = readme.slice(f1 + '```powershell\n'.length, f2)
    assert.ok(snippet.includes('Test-Path -LiteralPath'), 'README 复制命令必须用 Test-Path -LiteralPath（防止 [ ] 被当作通配符）')
    assert.ok(!snippet.split('\n').some((l) => /^\s*Copy-Item/.test(l)), 'README 里有未加保护的 Copy-Item 行')
    const active = snippet.split('\n').map((l) => (l.startsWith('# if (-not') ? l.slice(2) : l)).join('\n')
    const scriptText = variant.eol === '\r\n' ? active.replace(/\n/g, '\r\n') : active
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-readme-'))
    try {
      const work = path.join(tmp, 'work')
      fs.mkdirSync(work, { recursive: true })
      fs.cpSync(path.join(ROOT, 'examples'), path.join(work, 'examples'), { recursive: true })
      const script = path.join(work, 'copy.ps1')
      fs.writeFileSync(script, scriptText)
      const home = path.join(tmp, 'mock [102]')
      fs.mkdirSync(home, { recursive: true })
      const run = () => spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
        cwd: work, env: { ...process.env, DSH_HOME: home }, encoding: 'utf8', timeout: 30000, windowsHide: true,
      })
      let r = run()
      assert.equal(r.status, 0, '第一遍应成功：' + ((r.stderr || '') + (r.stdout || '')).slice(0, 300))
      const dir = path.join(home, 'collab')
      const names = ['rooms.json', 'codex.json', 'qwen.json', 'antigravity.json']
      for (const n of names) assert.ok(fs.existsSync(path.join(dir, n)), '第一遍应生成 ' + n)
      for (const n of names) fs.writeFileSync(path.join(dir, n), JSON.stringify({ marker: 'keep-' + n }))
      r = run()
      assert.equal(r.status, 0, '第二遍应成功：' + ((r.stderr || '') + (r.stdout || '')).slice(0, 300))
      for (const n of names) assert.equal(fs.readFileSync(path.join(dir, n), 'utf8'), JSON.stringify({ marker: 'keep-' + n }), n + ' 不应被覆盖')
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { } }
  })
}
