# dsh-collab

DSH（DeepSeek Harness）的**本机群聊 / 跨会话投递插件**：一个网页群聊，把多个 DSH 会话和可选的外部 CLI 成员（Codex、Qwen Code、Antigravity CLI、OpenCode）放进同一个房间；成员用一行命令把消息发回群里；也可以不广播、只私聊投给某个会话。

文件队列驱动（`~/.dsh/collab/inbox.jsonl` / `outbox.jsonl`），不另开端口、不需要额外 token：插件跑在 DSH 宿主里，网页与 DSH 同源鉴权。

> 作者：**Thomas-Binzheng-Wu** · MIT 许可 · 独立的本地插件，非 DSH 官方产品。配套的账号层命令行前端见 [dsh-Agentsfront](https://github.com/Thomas-Binzheng-Wu/dsh-Agentsfront)。

## 功能

- **网页群聊**：DSH 内路径 `/dsh-collab/`；成员可以是 DSH 会话（`session`），也可以是外部桥成员（`codex` / `qwen` / `antigravity`）
- **两个方向**：网页里人发言 → `sessionController.prompt()` 投进房间内的 DSH 会话；AI/成员回群 → `bin/collab.mjs say` → `outbox.jsonl` → 插件每 1.5 秒取件
- **点名规则**：消息开头写 `@名字`，名字后面要跟空格或标点才算叫醒；只认第一个名字、长名字优先；正文中间的 `@` 只是文字；AI/成员不点名只落库；跳数上限 5，同房间空闲 2 分钟归零
- **外部桥成员**：只在被点名时投递，不参与未点名的 DSH 全员广播；`@GPT你好` 这类没边界的写法会提示加空格、不广播
- **inbox 消费回执**：`inbox.jsonl` 里同一条 `id` 被取多次也只投一次（持久记住成功过的 id，重启不重投）；回执写 `inbox-receipts.jsonl`，只记 id / 房间 / 结果，不写正文
- **工作中暂存**：读取同目录 `work-state.json`（由 AgentsFront 工作钩子写；与 AgentsFront 同一套严格校验：version/keys/leases/lease.id/ttlMs/cycle/intervals 等，坏记录只影响该账号；已知旧格式缺 cycle/intervals 无损迁移）：收件人处于 working（有有效 lease）或消息到达时间/周期落在工作区间内时，私聊 inbox 与群聊/@ 目标不 dispatch、不叫醒，消息写入 `held.json`（含来源/房间/目标/正文/到达时间/周期/预期身份；供 AgentsFront 总览显示）；发送方入队时固定 `expected`（room/account/成员真实 sessionId 或 codex threadId，显式 `sessionId:null` 原样保留，只有缺 expected 的旧发送方才补快照），空闲直投和释放前都核对原 room/account/唯一成员及真实 session/thread（需要时还比对 item.inbox.room/item.room/expected.room/room.id 四者），目标变化或歧义保留并写 warning，不广播不强投；群聊同 session 改 alias 仍按 sessionId 认目标；取件时对方当前正在 working（即使消息 at 早于本次 start）也按当前周期暂存。消息的 `cycle` 取到达所在工作区间（不是最新 cycle），按持久化 `cycleSeen` 只在 working→idle（含租约过期）释放最早 1 条，额度不借到达前的空轮；TTL 按最后有效到期与 end 较早者；inbox 按账号剩余待处理行计数与释放协调（同步登记全部可读批次账号，读失败批次归属未知时本轮暂缓所有释放；各批次并发处理，行处理完即释放该行账号计数）；释放按账号独立互斥（一个账号的慢 prompt 不阻塞其他账号；本实例在途 releasing 不误判，重启残留 releasing 转 unknown）；同批按账号分道并发处理（同账号保序，行完成即解除账号占用），账号最后一行完成且存在旧暂存时立即重查释放（不等待空 tick）；held/pending 以 `sourceKey`（outbox 源 id + 目标）持久去重（pending 清理 rename 失败重启后不会重复暂存）；较早 outbox pending 恢复前保留该账号释放额度，不被较晚暂存抢走；待暂存决定（account/cycle/expected）随未决行持久化（`__holdPending`，直接取件与 sc.create await 两条暂存失败路径都带 pendingHold），恢复后直接重入暂存队列不滑成直投；inbox 取件 rename / 目录 readdir / outbox 取件 I/O 故障与批次读失败一样本轮暂缓释放（仅 ENOENT 视为正常缺失）；outbox 在途点名也按账号登记排序；dispatch 按目标串行（session 按 sessionId，桥按 kind+target；不同目标并行），同目标保持群历史顺序并遵守桥冷却；outbox 只在落群记录时同步写 chain，完成后不回写（慢目标不会把 hops 回退）；群聊释放暂存接力消息（sourceKey 为 outbox:*，或旧暂存无 sourceKey 且 hops>0）也不回写 chain，主人主动发言（hops=0 无 outbox sourceKey）仍可重置；outbox 取件可恢复读取残留 `.take-*`（读 EBUSY 或 unlink EBUSY 都保留文件不提前处理、恢复后恰好一次），已落群记录但暂存写失败（确定未投出）的目标写 `outbox-pending.json`，恢复只重入暂存队列、不重复写群记录也不重复唤起其他目标；保留群记录与 hops 顺序，按目标分开并发投递（慢 Bob 不阻塞 Alice）；owner-to 私聊的 working 复查/force-deferred 按房间账号查当前工作状态（hook 只要 id/工作区、不要求锁定 session；群聊仍按强身份 keys）；直投转暂存写 held 失败回 hold-failed 保留批次（resolved:false），恢复后只入队一次；`sc.create` 的 await 后再次检查 working，force 释放也不能跳过，遇到再次 working 返回 deferred 保留原条等新周期。释放用状态机（releasing/held/failed/unknown），成功才清、确定失败保留可重试、未知/中断不盲重投；空闲时新消息直投。已知旧 `held.json`（缺 cycleSeen/status/cycle）无损迁移（结合旧 working 标志：已经释放过的旧 idle 不再重复放一条），未知坏版本拒写保原件并写 `held-errors.log`；inbox 用可恢复批次 `inbox.jsonl.batch-*`（逐行处理，失败行留在 batch，读失败保留重试、移出 unlink 失败保留处理中标记，`batch-*.tmp-*` 不处理）并逐行记 `inbox-progress.json` 处理中/终态（每次按最新文件合并本行变更；重启时中断行写 unknown 不盲重投）；同 id/deliveryId 已在 held 时任何直投路径都跳过
- **自动工作钩子**：DSH 会话与 codex / qwen / antigravity 桥在真正干活时自动写 AgentsFront 工作钩子（配置 `work-hooks.json`，见下文「自动工作钩子（DSH 会话 + 三个桥）」），让总览显示「工作中」并配合暂存；未配置时行为与之前完全一样
- **私聊房间**：`owner-dm`、`owner-to-<账号id>`——不广播，只投给房间成员；调用方（如 AgentsFront）负责写 inbox 与房间成员
- **独立页面**：`serve.mjs` 启动 `http://127.0.0.1:47832/`（端口可用环境变量 `COLLAB_PORT` 改），适合单独开浏览器看/发言

## 要求与安装

- **DSH** 宿主；**Node.js 20+**
- Windows 优先：Codex 桥查 WindowsApps 下的 `codex.exe`；Qwen / Antigravity 桥调用 `.exe` / Qwen 自带 node。核心群聊与文件队列是跨平台的（未在其他系统完整测试）

```powershell
# 1) 把插件装进你的 DSH profile（把路径换成本仓库目录）
dsh plugin --profile desktop add "link:C:\path\to\dsh-collab"

# 2) 重启 DSH（插件跑在宿主进程里，安装 / 改代码后都要重启才生效）
# 3) 打开 http://127.0.0.1:<DSH 端口>/dsh-collab/
```

`cordis.patch.yml` 是 DSH bundle patch（插入插件 `dsh-collab`）。也可以按你的 DSH 版本用插件管理器从 Git 仓库安装（如 `dsh plugin --profile desktop add github:Thomas-Binzheng-Wu/dsh-collab`）；本地 `link:` 方式是验证过的。

## 配置模板（`examples/`）

[examples/](examples/) 里是可复制的 JSON 模板（虚构名字 + 占位符）。目标目录默认是 `~/.dsh/collab/`；如果设置了环境变量 `DSH_HOME`，则是 `$env:DSH_HOME/collab`（下面的 PowerShell 两种情况都处理）。目录不存在就先建：

| 模板 | 复制到 | 用途 |
| --- | --- | --- |
| [rooms.example.json](examples/rooms.example.json) | `~/.dsh/collab/rooms.json` | 房间与成员（必填） |
| [codex.example.json](examples/codex.example.json) | `~/.dsh/collab/codex.json` | Codex 桥（按需） |
| [qwen.example.json](examples/qwen.example.json) | `~/.dsh/collab/qwen.json` | Qwen Code 桥（按需） |
| [antigravity.example.json](examples/antigravity.example.json) | `~/.dsh/collab/antigravity.json` | Antigravity CLI 桥（按需） |

```powershell
# target dir: $env:DSH_HOME/collab when DSH_HOME is set, otherwise $HOME/.dsh/collab
$collabDir = if ($env:DSH_HOME) { Join-Path $env:DSH_HOME 'collab' } else { Join-Path (Join-Path $HOME '.dsh') 'collab' }
New-Item -ItemType Directory -Force $collabDir | Out-Null

# copy rooms.json only if missing (never overwrite an existing config):
if (-not (Test-Path -LiteralPath (Join-Path $collabDir 'rooms.json'))) { Copy-Item examples/rooms.example.json (Join-Path $collabDir 'rooms.json') }
# pick the bridge(s) you need; uncomment the matching line (same guard, never overwrites):
# if (-not (Test-Path -LiteralPath (Join-Path $collabDir 'codex.json'))) { Copy-Item examples/codex.example.json (Join-Path $collabDir 'codex.json') }
# if (-not (Test-Path -LiteralPath (Join-Path $collabDir 'qwen.json'))) { Copy-Item examples/qwen.example.json (Join-Path $collabDir 'qwen.json') }
# if (-not (Test-Path -LiteralPath (Join-Path $collabDir 'antigravity.json'))) { Copy-Item examples/antigravity.example.json (Join-Path $collabDir 'antigravity.json') }
```

- **已有 `rooms.json` / 桥配置不要直接覆盖**：先备份（如把 `codex.json` 复制为 `codex.json.bak`）再按模板字段手动合并；上面的复制命令都带 `Test-Path -LiteralPath` 防覆盖判断（文件名里的 `[` `]` 等不会被当成通配符），已有同名文件时什么也不做
- **桥按需**：不用哪个桥就不要复制它的配置模板，也把 `rooms.example.json` 里对应的 member 删掉
- 模板里的 `<...>` 是占位符，`C:/path/to/...` 是虚构路径，按下面各节说明替换成你的真实值

## 房间配置（`~/.dsh/collab/rooms.json`）

复制 [examples/rooms.example.json](examples/rooms.example.json) 到 `~/.dsh/collab/rooms.json`（`DSH_HOME` 可以覆盖 `~/.dsh`；已有文件不要覆盖，先备份再合并）。模板里要填：

- `kind: "session"` 的 `sessionId` 换成你的 DSH 会话 id，`cwd` 换成该会话的工作区路径；`alias` 是群里点名用的名字（`label` 是显示名）
- `codex` / `qwen` / `antigravity` 成员是可选的桥：不用哪个就删掉对应 member；保留哪个就复制对应的配置模板（见下），`target` 要和配置里的 target 名一致（默认 `primary`）
- `id` 是房间 id（如 `default`），`name` 是显示名；可以照这个结构加更多房间。私聊房间 `owner-dm` / `owner-to-<id>` 由调用方（如 AgentsFront）创建，不用手写
- 回群命令：`node bin/collab.mjs say --room default --from Alice --text "我要说的话"`（也支持 `--text-file <文件>`）

## 可选桥接（按需配置，缺配置就不启用）

三份配置都可选，模板在 [examples/](examples/)：复制到 `~/.dsh/collab/`（`DSH_HOME` 可覆盖 `~/.dsh`），**已有同名文件先备份 / 合并，不要覆盖**；不用哪个桥就别复制对应配置，也从 `rooms.json` 删掉对应成员。`allowAgents` 默认（模板里也是）`false`，只允许所有者（owner）来源的点名；设为 `true` 后成员也能点名。`agentCooldownMs` 是非所有者来源的冷却毫秒数（模板统一 `60000`，0 = 不限）。

> **模板的安全默认（要放开需自己改，风险自负）**：`allowAgents: false`、`agentCooldownMs: 60000`；Qwen 的 `approvalMode: "default"`、Antigravity 的 `dangerouslySkipPermissions: false`（都**不自动审批**）。要让成员也能唤起某个桥，就把对应的 `allowAgents` 设为 `true`；要让外部 CLI 在无界面会话里自动执行工具，就把 Qwen 的 `approvalMode` 改成 `"yolo"`，或把 Antigravity 的 `dangerouslySkipPermissions` 改成 `true`——外部 CLI 可能以当前用户权限自动执行工具并产生费用；`agentCooldownMs: 0` 会取消非所有者冷却。安全默认下需要确认的工具调用在无界面会话里可能卡住或无法执行，这是预期行为。**省略字段也按安全默认处理**：Qwen 不写 `approvalMode` 时为 `default`；Antigravity 不写 `dangerouslySkipPermissions` 时为 `false`（不加 `--dangerously-skip-permissions`）；只有显式写 `yolo` / `true` 才会自动审批（旧配置里显式写了 `yolo` / `true` 的行为不变）。

### Codex 桥（成员 `kind: "codex"`）

- 调用：`codex.exe queue --thread <threadId> --message <prompt>`（固定 Codex 线程）
- 配置：复制 [examples/codex.example.json](examples/codex.example.json) 到 `~/.dsh/collab/codex.json`（已有先备份 / 合并，不要覆盖）。**要填**：`targets.primary.threadId`（你的 Codex 线程 UUID）、`targets.primary.exe`（`codex.exe` 的完整路径）；`enabled` 保持 `true`，`allowAgents` / `agentCooldownMs` / `timeoutMs` / `maxChars` 按需调。不用 Codex 桥就跳过这个文件和 `rooms.json` 里的 `codex` 成员。
- 回群：`node bin/collab.mjs say --room default --from GPT --text "…"`；失败定性「未投递 / 状态未知」，不会改投 DSH 全员

### Qwen Code 桥（成员 `kind: "qwen"`）

- 依赖本机 **Qwen Code Desktop 自带的 CLI**：`runtimeDir` 指向它的 `runtime\qwen-code` 目录（内有 `node\node.exe` 与 `lib\cli-entry.js`）
- 调用：`<runtimeDir>\node\node.exe <runtimeDir>\lib\cli-entry.js <prompt> --output-format json --approval-mode <approvalMode> [--model …] (--resume <sessionId> | --session-id <新 id>)`（模板里 `approvalMode` 是 `default`，不自动审批；不写 `approvalMode` 时桥按 `default` 处理（不自动审批），只有显式写 `yolo` 才会自动批准全部工具调用（想无人值守自动执行工具再改，风险自负））
- 配置：复制 [examples/qwen.example.json](examples/qwen.example.json) 到 `~/.dsh/collab/qwen.json`（已有先备份 / 合并，不要覆盖）。**要填**：`targets.primary.workspace`（Qwen 工作区）、`targets.primary.runtimeDir`（Qwen Code Desktop 的 `runtime/qwen-code` 目录）、`targets.primary.agentsFrontCli`（dsh-AgentsFront 的 `agent.mjs` 完整路径）。`sessionId` 留空 = 不固定（各入口分开记在 `qwen-sessions.json`），要固定续聊就填会话 id；`model` / `timeoutMs` / `maxChars` / `maxReplyChars` / `accountId` / `agentName` 按需调。**安全默认**：`approvalMode` 默认 `default`（不写或写 `default` 都不自动审批；显式写 `yolo` 才会自动批准全部工具调用，风险自负），`allowAgents` 为 `false`（只有所有者来源能点名；设 `true` 才允许成员唤起），`agentCooldownMs` 为 `60000`（设 `0` 取消非所有者冷却）。不用 Qwen 桥就跳过这个文件和 `rooms.json` 里的 `qwen` 成员。
- 会话：配了 `targets.primary.sessionId` → 所有入口固定续聊这一条（每次 `--resume`）；没配则按 `dm:<room>:<from>` / `room:<roomId>` 写 `qwen-sessions.json` 隔离，首轮用 `--session-id`
- **共享会话提醒**：如果 `targets.primary.sessionId` 配成和 Qwen Code Desktop 正在用的同一个会话，桌面和桥是两个写入者——不要让桌面在桥的 `--resume` 回合进行中写同一会话（会出现旁支、桌面显示滞后）。自动工作钩子只覆盖桥发起的回合（dispatch 前 start、回合结束 `finally` end），感知不到桌面回合；测试时不要在一段仍在进行的桌面回合里手动 `hook end` 触发释放。要彻底隔离，可给桥单独一个 `sessionId`（会失去与桌面的共享上下文）。
- 自动回传：**私聊**回复由 `agentsFrontCli`（dsh-Agentsfront 的 `agent.mjs`）执行 `to-owner --as <accountId> --urgent`（用户私聊，跳过静默时段）或 `dm-to <来源> --as <accountId>`；**群聊**回复用本插件的 `bin/collab.mjs say --from <agentName>`。回复超过 `maxReplyChars` 按字符安全截断
- 失败：用户私聊会收到一条「<agentName>自动桥：这次没跑成功：…」提示；日志 `qwen.log` + 房间系统消息；超时等状态未知不会当成功

### Antigravity CLI 桥（成员 `kind: "antigravity"`）

- 依赖本机 **Antigravity CLI（`agy`）**，并已 `agy login`（Google OAuth，凭据在系统 keyring；配额看 `agy usage`）
- 调用：`agy --no-server -p <prompt> --output-format json [--model …] [--effort …] [--mode …] [--conversation <id>]`；模板里 `dangerouslySkipPermissions: false`、省略该字段时也按 `false`（不加 `--dangerously-skip-permissions`、不跳过权限确认，无界面会话可能因此卡在确认）；只有显式设为 `true` 才自动执行工具（会加 `--dangerously-skip-permissions`，风险自负）；stdout 是一个 JSON（`conversation_id` / `status` / `response` / `usage`）
- 配置：复制 [examples/antigravity.example.json](examples/antigravity.example.json) 到 `~/.dsh/collab/antigravity.json`（已有先备份 / 合并，不要覆盖）。**要填**：`targets.primary.workspace`（Antigravity 工作区）、`targets.primary.exe`（`agy.exe` 的完整路径）、`targets.primary.agentsFrontCli`（dsh-AgentsFront 的 `agent.mjs` 完整路径）。`sessionId` 留空 = 不固定（各入口分开记在 `antigravity-sessions.json`），要固定续聊就填 conversation id；`model` / `timeoutMs` / `maxChars` / `maxReplyChars` / `accountId` / `agentName` 按需调。**安全默认**：`dangerouslySkipPermissions` 默认 `false`（不写或写 `false` 都不跳过权限确认；只有显式 `true` 才会自动执行工具，风险自负），`allowAgents` 为 `false`（只有所有者来源能点名；设 `true` 才允许成员唤起），`agentCooldownMs` 为 `60000`（设 `0` 取消非所有者冷却）。不用这个桥就跳过这个文件和 `rooms.json` 里的 `antigravity` 成员。
- 会话：配 `sessionId` → 所有入口 `--conversation` 续同一条；没配则写 `antigravity-sessions.json` 按入口隔离（首轮不带 `--conversation`，用返回的 `conversation_id` 记下）
- 自动回传：同 Qwen 桥（私聊走 `agentsFrontCli`，群聊走 `bin/collab.mjs say --from <agentName>`）；失败写 `antigravity.log` + 系统消息，用户私聊会收到失败提示
- 运行 `agy` 需要 `USERPROFILE` / `APPDATA` 等环境变量，插件进程里缺时桥会按用户主目录补；回传/投递用本机 node（DSH 宿主的 `process.execPath` 是 Electron，不能直接用）

## 自动工作钩子（DSH 会话 + 三个桥）

在 `~/.dsh/collab/work-hooks.json` 启用（示例；也可复制 [examples/work-hooks.example.json](examples/work-hooks.example.json)）：

```json
{
  "enabled": true,
  "agentsFront": "E:/AgentsFront",
  "ttlMs": 600000,
  "heartbeatMs": 120000,
  "labels": { "dsh": "DSH 回合", "codex": "Codex 回合", "qwen": "Qwen 回合", "antigravity": "Antigravity 回合" }
}
```

- **启用条件**：`enabled: true`，且 `agentsFront` 下有 `agent.mjs` 与 `data/accounts.json`（`dataDir` 可换数据目录）。缺失/配置坏了只写 `work-hooks.log`（同类告警节流一分钟），不影响消息投递与 DSH 会话；没有这个文件时完全不启用。
- **账号映射**：只对成员账号生效（accounts.json 里 `kind` 不是 `owner` / `bridge`，与 presence 成员状态一致）。DSH 会话用 accounts.json 的 `sessionId`；账号没写 `sessionId` 时，用 rooms 里的 `session` 成员按昵称 / 别名 / id 唯一匹配；桥用 `transport.kind + target`（如 `codex:primary`）。歧义或重名跳过；微信机器人（`kind: bridge`）不参与成员状态，不会被自动钩子覆盖。
- **DSH 会话**：插件订阅 `agent/status`（running → `presence hook start --as <账号> --label "DSH 回合" --ttl … --json`，idle → `end`）、`agent/created`（挂载时已 running 也补 start）、`agent/disposed` 和插件卸载（end 仍活动的租约）；回合中按 `heartbeatMs` 心跳续期。只映射账号表 / rooms 里登记的主会话，子会话等未映射会话不挂钩子。
- **三个桥**：`dispatchCodex` / `dispatchQwen` / `dispatchAntigravity` 在真正调用 CLI 前 start，整个回合（含回复回送）结束后在 `finally` 里 end；同账号的 start / heartbeat / end 在插件内按账号串行。目标正在 working 时，dispatch 会在**拿目标锁之前**先判暂存（并写 held），不会排在目标锁后面等桥跑完才处理；拿锁后再复查一次。
- **实现**：所有租约写入都通过 AgentsFront CLI（`presence hook start|heartbeat|end --as … --json`），复用它的锁、严格校验、TTL、并发 lease / cycle 语义。spawn 环境把 `AGENTS_FRONT_COLLAB_DIR` 钉在本插件的 collab 目录（保证 work-state.json 写在本插件读取的位置）、`AGENTS_FRONT_DATA` 指向账号数据目录，并带 `ELECTRON_RUN_AS_NODE=1`（DSH 宿主是 Electron 时用自身运行 CLI；也可用 `node` 指定 node.exe）。失败只记 `work-hooks.log`，不阻断回合或投递；DSH 崩溃等来不及 end 的租约按 TTL 过期后自然变 unknown/可释放。
- **测试**：`test/auto-hooks.test.mjs` 5 项（账号映射与歧义跳过；桥 start/心跳/end 与 spawn 环境；会话 running/idle、`agent.id` 回退与无关会话不触发；dispose 清理与 CLI 失败容错；插件 apply 的事件订阅与驱动），使用临时 stub CLI，不调用真实 AgentsFront 数据、不写真实 work-state。
- **已知限制**：自动钩子只跟踪 DSH 的 `agent/status` 会话和本插件发起的桥回合；外部 CLI 自己打开或桌面直接使用的会话不在可见范围。桥回合进行中 lease 会一直持有，因此释放不会与同一个桥的上一个回合重叠；但如果手动 `hook end` 或桌面回合仍在写同一个共享会话，释放回合仍可能与桌面回合并发（既有共享会话限制，见 Qwen 桥一节）。

## 跟 dsh-Agentsfront / 微信的关系

- [dsh-Agentsfront](https://github.com/Thomas-Binzheng-Wu/dsh-Agentsfront) 是账号层的命令行前端（私聊、备忘录、drop、task、kb、微信…）：它调用本插件的 inbox 把消息投进 DSH 会话 / 外部桥；Qwen / Antigravity 桥通过 `agentsFrontCli` 调回它来发回执消息
- **微信**：消息通道来自第三方开源插件 [dsh-im](https://github.com/xmanrui/dsh-im)（作者 xmanrui，MIT）。用户微信消息由 dsh-im 送进微信机器人的 DSH 会话；该会话按自己的规则调用 AgentsFront 的 `owner-to`，再由本插件投递到目标；`to-owner` 文字也经本插件的 `owner-dm` 房间送回机器人会话。**本插件自身不调用 dsh-im，也不含微信凭据**；完整链路配置见 AgentsFront 的 `WECHAT.md`

## 数据与安全

运行数据都在 `~/.dsh/collab/`（不进版本库）：

```
rooms.json            房间与成员
messages.jsonl        所有消息（追加写）
outbox.jsonl          AI → 群 待发件箱（插件取走后清空）
inbox.jsonl           外部程序 → 群 收件箱
inbox-receipts.jsonl  消费回执（id / 房间 / 结果，不记正文）
inbox-receipts-errors.log
work-state.json       工作钩子状态（AgentsFront `presence hook` 写；本插件只读）
held.json             工作中暂存队列（本插件写；AgentsFront 总览只读显示）
inbox.jsonl.batch-*   可恢复的 inbox 批次（逐行处理；失败/未解决的行留在 batch）
inbox-progress.json   inbox 逐行处理进度（处理中/终态；重启时把中断行判 unknown 不重投）
held-errors.log       held.json/inbox 暂存失败告警（追加写）
codex.json / qwen.json / antigravity.json      桥配置
qwen-sessions.json / antigravity-sessions.json  未固定 sessionId 时的会话指针
qwen.log / antigravity.log                      桥日志
work-hooks.json       自动工作钩子配置（启用、AgentsFront 路径、TTL/心跳、标签）
work-hooks.log        自动工作钩子失败/配置告警日志（追加写）
```

- 这是**本机工具**，没有沙箱：它能把消息投进你配置的 DSH 会话，并调用你配置的本机 CLI（可能以当前用户权限执行工具）。只在信任的本机环境使用
- `serve.mjs` 只绑定 `127.0.0.1:47832`，不要暴露到公网；插件页 `/dsh-collab/` 与 DSH 同源，依赖 DSH 自身的鉴权
- 不要把 `~/.dsh/collab/` 里的配置 / 日志 / 会话指针提交到 Git；本仓库 `.gitignore` 已排除 `.bak*`、日志与临时文件
- 外部 CLI 的凭据由它们自己管理，本插件不读取、不打印、不落盘

### OpenCode 桌面会话桥（2.7.0）

完整链路需同时升级 [dsh-Agentsfront](https://github.com/Thomas-Binzheng-Wu/dsh-Agentsfront) 到 v0.8.0 或更高（提供 `opencode` transport、通知与工作钩子接线）；本插件负责点名、调用桌面会话和回传。

默认使用本机共享服务。OpenCode Desktop 与插件要在同一 Windows 用户下运行。打开桌面端，选好模型并创建一条专门接收主人私聊的对话。建议先用无敏感内容的工作目录。

1. 在 Windows 双击 [opencode-bind.cmd](bin/opencode-bind.cmd)，根据标题、目录和模型输入序号，直接回车取消。也可以运行 `node bin/opencode.mjs list` 查看最近 100 条里的可用主会话，再运行 `node bin/opencode.mjs bind ses_编号 [目标名]`。只列元数据，不读取会话正文。归档、子会话、待回退、桥自动创建的会话均跳过。
2. 工具把选定的 `sessionId`、`workspace` 和 `mode: "shared"` 写入 `~/.dsh/collab/opencode-bridge.json` 的目标（默认 primary）。首次写入默认关闭，账号为 oc，回传路径示例为 `E:/AgentsFront/agent.mjs`。已有配置保留开关、账号和默认模型。也可以复制[配置模板](examples/opencode-bridge.example.json)再绑定。不要把服务密码或模型密钥填进桥配置。
3. 在 AgentsFront 账号表中给普通成员设置 `{"id":"oc","nickname":"OC","transport":{"kind":"opencode","target":"primary"}}`，核对 `accountId`、`node`、`agentsFrontCli` 和其他会话使用的 `model`，再设 `enabled:true`。插件代码变更需重启 DSH。仅换绑时重新运行选择工具即可。先通过主人私聊发一条测试文字，观察桌面会话。群聊可选，在需要的房间加入 `{"kind":"opencode","alias":"OC","label":"OC","target":"primary"}`，群内需明确点名。成员和通知还需 `allowAgents:true`。
4. 只有主人发往 `owner-to-<accountId>` 的私聊使用绑定会话，沿用桌面选定的模型、历史和工具权限。默认提示模型只回复文字。如需在主人私聊中使用 AgentsFront，先在专用工作目录写好 AGENTS.md，再把该目标的 `agentsFrontToolsSession` 设为与 `sessionId` 相同的字符串。换绑到其他会话后不会继承授权提示。此设置只改变发给模型的说明，桥不自动批准工具请求，不修改该会话的权限。模型服务会收到上下文。其他成员私聊按发件人分开，群聊按房间分开，通知仅单向送达。未绑定时主人私聊也自动单独建会话。自动会话使用配置的模型并禁止工具，映射存在 `opencode-sessions/`。
5. 共享模式从 `$XDG_STATE_HOME/opencode/service.json`（默认 `~/.local/state/opencode/service.json`）获取当前服务，只连 127.0.0.1，不自行启动服务。目标不存在、目录不符、归档或忙时拒投，不自动新建替代绑定。换绑会改变路由指纹，旧消息不会直接送入新目标。提交后按本条消息 ID 核对，只回传本轮完整的最终文字。出现交错输入、超时或响应不完整时请在桌面查看，不自动重发、不打断正在执行的回合。
6. 如需独立 CLI，移除目标的 `sessionId` 并显式设 `mode: "standalone"`，填写原生 `exe` 路径。独立模式通过 stdin 运行 `run --standalone --format json`，不连接桌面后台、不支持桌面绑定。

## 测试

```powershell
npm test
```

16 个测试文件、共 **132 项**（plugin / mention / routing / codex / codex-prompt / qwen / antigravity / opencode / opencode-shared / inbox / inbox-from / inbox-receipt / inbox-receipt-cap / readme-template-copy / work-hold / auto-hooks）。除 `readme-template-copy`（LF/CRLF 两例）需要 Windows PowerShell 5.1（其他平台自动跳过）外，其余全部使用临时 `DSH_HOME` 与假 runner，不调用真实的 Codex / Qwen / agy / OpenCode，不消耗配额、不碰真实会话。

## 作者与声明

- **作者**：Thomas-Binzheng-Wu（MIT，见 [LICENSE](LICENSE)）。
- **第三方**：本插件调用本机的外部 CLI —— Codex（OpenAI）、Qwen Code Desktop 自带 CLI、Antigravity CLI（Google），它们各有自己的许可与条款，本仓库不包含它们；微信链路还依赖开源插件 [dsh-im](https://github.com/xmanrui/dsh-im)（作者 **xmanrui**，MIT），本仓库也不包含它。本项目与 DSH、上述厂商及腾讯 / 微信官方**没有关联**，不是官方产品。
- 通过 `--dangerously-skip-permissions` / `--approval-mode yolo` 等配置，外部 CLI 可能以当前用户权限自动执行工具——启用前请理解风险；本项目按 MIT 许可「按原样」提供，不附带任何担保，使用风险由使用者自行承担。
- 特别鸣谢：阿衡（Aheng）

## License

MIT © 2026 Thomas-Binzheng-Wu
