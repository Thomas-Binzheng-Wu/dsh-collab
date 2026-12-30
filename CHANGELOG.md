# Changelog

## v0.1.5 — 2026-12-30

- 测试：`test/readme-template-copy.test.mjs` 读取 README 后先把 `\r\n` / `\r` 归一为 `\n` 再查找 PowerShell 代码块并切片，修复 `core.autocrlf=true`（CRLF README）下找不到代码块的假失败；同一回归对 LF 与 CRLF 两种换行的 README/脚本各跑一遍。
- 测试：12 个测试文件、85 项（readme-template-copy 由 1 项变为 LF/CRLF 2 项）。

## v0.1.4 — 2026-12-30

- 修复：README 配置模板复制命令的防覆盖判断改用 `Test-Path -LiteralPath`（`DSH_HOME` 路径含 `[102]` 这类方括号时不再被 `Test-Path` 当成通配符，重跑不会覆盖已有的 rooms/codex/qwen/antigravity 四份配置）；新增 `test/readme-template-copy.test.mjs` 回归（Windows PowerShell 5.1，其他平台跳过）。
- 安全默认：自动审批必须显式开启——Qwen `approvalMode` 省略时按 `default`（不再回退 `yolo`）；Antigravity `dangerouslySkipPermissions` 省略时按 `false`（不再加 `--dangerously-skip-permissions`）。显式写 `yolo` / `true` 的旧配置行为不变；README 同步说明，测试补充省略/显式两组用例。
- 测试：12 个测试文件、84 项（新增 3 项：README 方括号路径防覆盖 1 项、Qwen / Antigravity 省略字段安全默认各 1 项）。

## v0.1.3 — 2026-12-30

- 模板：改为安全默认（仅所有者来源、不自动审批）——Codex / Qwen / Antigravity 三个模板 `allowAgents: false`、`agentCooldownMs: 60000`；Qwen `approvalMode: "default"`、Antigravity `dangerouslySkipPermissions: false`。README 写明开启成员唤起（`allowAgents: true`）、自动审批（`yolo` / `dangerouslySkipPermissions: true`）与取消冷却（`agentCooldownMs: 0`）的做法和风险提示，并说明不写 `approvalMode` 时桥默认按 `yolo` 处理。
- 文档：`README.md` 的配置模板复制命令全部加 `Test-Path` 防覆盖判断（rooms / codex / qwen / antigravity 四份，已有文件不复制），并同时支持 `DSH_HOME` 与默认 `$HOME/.dsh/collab`（兼容 Windows PowerShell 5.1 的两参数 `Join-Path`）；PowerShell 代码块注释改为 ASCII，避免无 BOM 编码下注释吞掉下一行。

## v0.1.2 — 2026-12-30

- 模板：新增 [examples/rooms.example.json](examples/rooms.example.json)、[examples/codex.example.json](examples/codex.example.json)、[examples/qwen.example.json](examples/qwen.example.json)、[examples/antigravity.example.json](examples/antigravity.example.json)（虚构名字 + 占位符，JSON 可直接解析）。
- 文档：README 新增「配置模板」一节；房间与 Codex / Qwen Code / Antigravity 三个桥的配置段落改为引用模板，写明复制到 `~/.dsh/collab/`、必填字段、哪些桥按需选配，以及已有同名文件不要覆盖。
- 打包：`package.json` 的 `files` 加入 `examples/`。

## v0.1.1 — 2026-12-30

- 文档：README 术语统一为「用户」；补充与 dsh-Agentsfront / 微信链路的关系说明
- 文档：拆出「作者与声明」与「License」两节，作者与声明末尾加特别鸣谢

## v0.1.0 — 2026-12-30

首个公开版本。

- 本机群聊插件（DSH 宿主内）：`/dsh-collab/` 页面、`sessionController.prompt` 投递、outbox / inbox 文件队列、`bin/collab.mjs say`
- 点名规则：开头 `@名字`（后面要跟空格或标点）、长名优先、只认第一个、未点名不叫醒 AI；外部桥成员的 `@GPT你好` 会提示加空格、不广播；跳数上限 5
- inbox 消费回执与持久去重（`inbox-receipts.jsonl`，不写正文）
- 私聊房间 `owner-dm` / `owner-to-<id>`（不广播）
- 可选桥：Codex（`codex.json`）、Qwen Code（`qwen.json`）、Antigravity CLI（`antigravity.json`）；按需配置，缺配置不启用
- 独立页面 `serve.mjs`（`http://127.0.0.1:47832/`，`COLLAB_PORT` 可改）
- 测试：`npm test`（81 项，隔离 `DSH_HOME` + 假 runner）
