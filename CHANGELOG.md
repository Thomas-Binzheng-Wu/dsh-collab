# Changelog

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
