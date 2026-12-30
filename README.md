# dsh-collab

DSH（DeepSeek Harness）的**本机群聊 / 跨会话投递插件**：一个网页群聊，把多个 DSH 会话和可选的外部 CLI 成员（Codex、Qwen Code、Antigravity CLI）放进同一个房间；成员用一行命令把消息发回群里；也可以不广播、只私聊投给某个会话。

文件队列驱动（`~/.dsh/collab/inbox.jsonl` / `outbox.jsonl`），不另开端口、不需要额外 token：插件跑在 DSH 宿主里，网页与 DSH 同源鉴权。

> 作者：**Thomas-Binzheng-Wu** · MIT 许可 · 独立的本地插件，非 DSH 官方产品。配套的账号层命令行前端见 [dsh-Agentsfront](https://github.com/Thomas-Binzheng-Wu/dsh-Agentsfront)。

## 功能

- **网页群聊**：DSH 内路径 `/dsh-collab/`；成员可以是 DSH 会话（`session`），也可以是外部桥成员（`codex` / `qwen` / `antigravity`）
- **两个方向**：网页里人发言 → `sessionController.prompt()` 投进房间内的 DSH 会话；AI/成员回群 → `bin/collab.mjs say` → `outbox.jsonl` → 插件每 1.5 秒取件
- **点名规则**：消息开头写 `@名字`，名字后面要跟空格或标点才算叫醒；只认第一个名字、长名字优先；正文中间的 `@` 只是文字；AI/成员不点名只落库；跳数上限 5，同房间空闲 2 分钟归零
- **外部桥成员**：只在被点名时投递，不参与未点名的 DSH 全员广播；`@GPT你好` 这类没边界的写法会提示加空格、不广播
- **inbox 消费回执**：`inbox.jsonl` 里同一条 `id` 被取多次也只投一次（持久记住成功过的 id，重启不重投）；回执写 `inbox-receipts.jsonl`，只记 id / 房间 / 结果，不写正文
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

## 房间配置（`~/.dsh/collab/rooms.json`）

`DSH_HOME` 可以覆盖 `~/.dsh`。首次使用需要自己建 `rooms.json`，示例：

```json
{
  "rooms": [
    {
      "id": "default",
      "name": "群聊",
      "members": [
        { "kind": "session", "sessionId": "<DSH 会话 id>", "label": "Alice", "alias": "Alice", "cwd": "C:/path/to/Alice-workspace" },
        { "kind": "codex", "alias": "GPT", "label": "GPT", "target": "primary" },
        { "kind": "qwen", "alias": "千问", "label": "千问", "target": "primary" },
        { "kind": "antigravity", "alias": "基米", "label": "基米", "target": "primary" }
      ]
    }
  ]
}
```

- `kind: "session"` 的 `sessionId` 是 DSH 会话 id（`cwd` 是它的工作区）
- 外部成员（`codex` / `qwen` / `antigravity`）不需要会话 id，按 `target` 找对应桥配置文件里的条目；不用哪个桥就删掉 / 不写对应成员
- 回群命令：`node bin/collab.mjs say --room default --from Alice --text "我要说的话"`（也支持 `--text-file <文件>`）

## 可选桥接（按需配置，缺配置就不启用）

三份配置都在 `~/.dsh/collab/`，**不进版本库**。`allowAgents` 默认只允许所有者（owner）来源的点名；设为 `true` 后成员也能点名。`agentCooldownMs` 是非所有者来源的冷却毫秒数（0 = 不限）。

### Codex 桥（成员 `kind: "codex"`）

- 调用：`codex.exe queue --thread <threadId> --message <prompt>`（固定 Codex 线程）
- 配置 `codex.json`：

```json
{
  "enabled": true,
  "targets": { "primary": { "threadId": "<Codex 线程 UUID>", "exe": "C:/path/to/codex.exe" } },
  "allowAgents": false,
  "agentCooldownMs": 60000,
  "timeoutMs": 15000,
  "maxChars": 8000
}
```

- 回群：`node bin/collab.mjs say --room default --from GPT --text "…"`；失败定性「未投递 / 状态未知」，不会改投 DSH 全员

### Qwen Code 桥（成员 `kind: "qwen"`）

- 依赖本机 **Qwen Code Desktop 自带的 CLI**：`runtimeDir` 指向它的 `runtime\qwen-code` 目录（内有 `node\node.exe` 与 `lib\cli-entry.js`）
- 调用：`<runtimeDir>\node\node.exe <runtimeDir>\lib\cli-entry.js <prompt> --output-format json --approval-mode yolo [--model …] (--resume <sessionId> | --session-id <新 id>)`
- 配置 `qwen.json`：

```json
{
  "version": 1,
  "enabled": true,
  "targets": {
    "primary": {
      "workspace": "C:/path/to/qwen-workspace",
      "runtimeDir": "C:/path/to/Qwen Code/runtime/qwen-code",
      "model": "qwen4-max",
      "approvalMode": "yolo",
      "timeoutMs": 180000,
      "maxChars": 12000,
      "maxReplyChars": 8000,
      "accountId": "qwen",
      "agentName": "千问",
      "agentsFrontCli": "C:/path/to/dsh-Agentsfront/agent.mjs",
      "sessionId": "<可选：固定续聊的 Qwen 会话 id>"
    }
  },
  "allowAgents": true,
  "agentCooldownMs": 60000
}
```

- 会话：配了 `targets.primary.sessionId` → 所有入口固定续聊这一条（每次 `--resume`）；没配则按 `dm:<room>:<from>` / `room:<roomId>` 写 `qwen-sessions.json` 隔离，首轮用 `--session-id`
- 自动回传：**私聊**回复由 `agentsFrontCli`（dsh-Agentsfront 的 `agent.mjs`）执行 `to-owner --as <accountId> --urgent`（用户私聊，跳过静默时段）或 `dm-to <来源> --as <accountId>`；**群聊**回复用本插件的 `bin/collab.mjs say --from <agentName>`。回复超过 `maxReplyChars` 按字符安全截断
- 失败：用户私聊会收到一条「<agentName>自动桥：这次没跑成功：…」提示；日志 `qwen.log` + 房间系统消息；超时等状态未知不会当成功

### Antigravity CLI 桥（成员 `kind: "antigravity"`）

- 依赖本机 **Antigravity CLI（`agy`）**，并已 `agy login`（Google OAuth，凭据在系统 keyring；配额看 `agy usage`）
- 调用：`agy --no-server -p <prompt> --output-format json [--model …] [--effort …] [--mode …] [--conversation <id>]`；默认带 `--dangerously-skip-permissions`（可在配置里设 `dangerouslySkipPermissions: false`）；stdout 是一个 JSON（`conversation_id` / `status` / `response` / `usage`）
- 配置 `antigravity.json`：

```json
{
  "version": 1,
  "enabled": true,
  "targets": {
    "primary": {
      "workspace": "C:/path/to/agy-workspace",
      "exe": "C:/Users/<you>/AppData/Local/agy/bin/agy.exe",
      "model": "gemini-helium-medium",
      "dangerouslySkipPermissions": true,
      "timeoutMs": 180000,
      "maxChars": 12000,
      "maxReplyChars": 8000,
      "accountId": "gemini",
      "agentName": "基米",
      "agentsFrontCli": "C:/path/to/dsh-Agentsfront/agent.mjs",
      "sessionId": "<可选：固定续聊的 conversation id>"
    }
  },
  "allowAgents": true,
  "agentCooldownMs": 0
}
```

- 会话：配 `sessionId` → 所有入口 `--conversation` 续同一条；没配则写 `antigravity-sessions.json` 按入口隔离（首轮不带 `--conversation`，用返回的 `conversation_id` 记下）
- 自动回传：同 Qwen 桥（私聊走 `agentsFrontCli`，群聊走 `bin/collab.mjs say --from <agentName>`）；失败写 `antigravity.log` + 系统消息，用户私聊会收到失败提示
- 运行 `agy` 需要 `USERPROFILE` / `APPDATA` 等环境变量，插件进程里缺时桥会按用户主目录补；回传/投递用本机 node（DSH 宿主的 `process.execPath` 是 Electron，不能直接用）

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
codex.json / qwen.json / antigravity.json      桥配置
qwen-sessions.json / antigravity-sessions.json  未固定 sessionId 时的会话指针
qwen.log / antigravity.log                      桥日志
```

- 这是**本机工具**，没有沙箱：它能把消息投进你配置的 DSH 会话，并调用你配置的本机 CLI（可能以当前用户权限执行工具）。只在信任的本机环境使用
- `serve.mjs` 只绑定 `127.0.0.1:47832`，不要暴露到公网；插件页 `/dsh-collab/` 与 DSH 同源，依赖 DSH 自身的鉴权
- 不要把 `~/.dsh/collab/` 里的配置 / 日志 / 会话指针提交到 Git；本仓库 `.gitignore` 已排除 `.bak*`、日志与临时文件
- 外部 CLI 的凭据由它们自己管理，本插件不读取、不打印、不落盘

## 测试

```powershell
npm test
```

11 个测试文件、共 **81 项**（plugin / mention / routing / codex / codex-prompt / qwen / antigravity / inbox / inbox-from / inbox-receipt / inbox-receipt-cap）。全部使用临时 `DSH_HOME` 与假 runner，不调用真实的 Codex / Qwen / agy，不消耗配额、不碰真实会话。

## 作者与声明

- **作者**：Thomas-Binzheng-Wu（MIT，见 [LICENSE](LICENSE)）。
- **第三方**：本插件调用本机的外部 CLI —— Codex（OpenAI）、Qwen Code Desktop 自带 CLI、Antigravity CLI（Google），它们各有自己的许可与条款，本仓库不包含它们；微信链路还依赖开源插件 [dsh-im](https://github.com/xmanrui/dsh-im)（作者 **xmanrui**，MIT），本仓库也不包含它。本项目与 DSH、上述厂商及腾讯 / 微信官方**没有关联**，不是官方产品。
- 通过 `--dangerously-skip-permissions` / `--approval-mode yolo` 等配置，外部 CLI 可能以当前用户权限自动执行工具——启用前请理解风险；本项目按 MIT 许可「按原样」提供，不附带任何担保，使用风险由使用者自行承担。

- 特别鸣谢：阿衡（Aheng）

## License

MIT © 2026 Thomas-Binzheng-Wu
