# Changelog

## v0.3.0 — 2027-01-02

### OpenCode 桌面会话桥（2.7.0）

- **联合发布**：OpenCode 桥完整链路需同时升级 [dsh-Agentsfront](https://github.com/Thomas-Binzheng-Wu/dsh-Agentsfront) 到 **v0.8.0**（新增 `opencode` transport、通知/忙闲识别）；本插件负责点名、调用桌面会话、会话映射与自动回传。
- 新增 `opencode` 桥（`opencode-bridge.json`，模板 `examples/opencode-bridge.example.json`）：默认共享模式连接 OpenCode 2.7 本机共享服务（只连 127.0.0.1，不自行启动服务）；也可 `mode:"standalone"` 通过 stdin 运行独立 CLI。绑定工具 `bin/opencode.mjs list|bind` 与 `bin/opencode-bind.cmd`：只列最近 100 条可用主会话元数据，跳过归档/子会话/待回退/桥自动创建会话；首次写入默认关闭（账号 `oc`），保留已有开关/账号/模型等设置。
- 路由与权限边界：只有主人发往 `owner-to-<账号>` 的私聊使用绑定桌面会话（沿用模型、历史与工具权限）；其他成员私聊按发件人、群聊按房间隔离；未绑定时主人私聊也自动单独建会话，自动会话按配置模型并禁用工具。仅当目标 `agentsFrontToolsSession` 显式等于绑定 `sessionId` 时才向模型发送 AgentsFront 使用说明，换绑不继承；桥不自动批准工具请求、不修改会话权限。
- 安全与输出：只回传本轮完整的最终文字，不转发工具/推理/错误原文；按消息 ID 核对本轮，交错/超时/不完整响应不自动重发、不打断桌面回合；绑定失效、归档、目录不符、忙/有排队、无服务或外部地址均拒投不新建；不打印服务密码/模型密钥。群聊和通知可用；通知仅单向送达。
- 接入自动工作钩子（`bridge:opencode:<target>`）；README 补充 OpenCode 配置与工具边界；新增 `test/opencode.test.mjs`、`test/opencode-shared.test.mjs`，测试清单 16 个文件共 **132 项**。

## v0.2.0 — 2026-12-31

- 已知限制（Qwen 共享会话 + 工作钩子）：自动工作钩子只覆盖 DSH 会话与 dsh-collab 发起的桥回合（Qwen 桥回合期间自动持有「Qwen 回合」lease，释放不会与桥自己的上一回合重叠；`work-state.json` 里的 cycle/intervals 也包含这些自动租约）；Qwen 桥与 Qwen Code Desktop 共用同一 `sessionId` 时桌面与桥是两个写入者，桌面回合不在插件可见范围，避免在桌面回合进行中手动 `hook end` 触发释放或让桌面与桥同时写同一会话（既有共享会话限制，已在 README Qwen 桥与自动工作钩子两节注明）。
- 新功能：自动工作钩子（DSH 会话 + 三个桥）—— `work-hooks.json` 启用并指向 AgentsFront 后：DSH 会话按 `agent/status`（running/idle）、`agent/created`（已 running）、`agent/disposed` 与插件卸载自动 `presence hook start/heartbeat/end`；codex / qwen / antigravity 桥在 dispatch 真正调用 CLI 前 start、整个回合（含回送）结束/失败 finally end，同账号调用按账号串行；账号映射用 accounts.json 成员账号的 sessionId 与 bridge kind+target（rooms 的 session 成员按昵称/别名唯一补充，歧义跳过；owner / bridge 账号如微信机器人不参与）；目标 working 时 dispatch 拿目标锁之前先判暂存（避免桥忙时新消息排在锁后等桥跑完），拿锁后复查；CLI 走 `--json`，spawn 环境钉住 `AGENTS_FRONT_COLLAB_DIR` / `AGENTS_FRONT_DATA` 并带 `ELECTRON_RUN_AS_NODE=1`；失败只写 `work-hooks.log` 不影响投递与会话；新增 `test/auto-hooks.test.mjs` 5 项（映射/桥/会话/清理与失败/插件接线）。
- 新功能：工作中暂存（配合 AgentsFront 工作钩子）—— 读取同目录 `work-state.json`（version:1；严格校验并与 AgentsFront 同口径，含 cycle/intervals）：收件人 working 或到达时间/周期落在工作区间时，私聊 inbox（`owner-to-<账号>`）与群聊/@ 目标不 dispatch、不叫醒，写入 `held.json`（含 account/scope/room/from/at/member/原 inbox 行/status/cycle；供 AgentsFront 总览显示）。私聊暂存回执写 `reason: held`（ok:false，不回传正文）。按持久化 `cycleSeen` 在 working→idle（含过期）只释放**最早 1 条**（私聊先核对原目标/当前唯一成员/接收账号，目标变化或歧义保留并写 warning，不广播不强投；群聊按 sessionId/桥身份匹配，alias 改动不丢；缺失/歧义同样保留告警）；释放状态机 releasing/held/failed/unknown：成功才清，确定失败保留可重试，未知/中断不盲重投，失败/告警在总览可见。inbox 改为可恢复批次 `inbox.jsonl.batch-*`（失败行保留，其他成员消息照常投）；同 id/deliveryId 已在 held 时所有直投路径跳过；坏或旧版本 held.json 拒写保原件并写 `held-errors.log`；work-state 坏/无效账号：新消息按约直投，旧暂存不误释放；同账号多 lease/并发不误释放。改完需重启 DSH 生效。
- 复核修复（首轮复核后）：释放前目标/账号核对（私聊目标被换掉不投给新成员；群聊同 session 改 alias 仍能释放；目标缺失/歧义保留 + warning）；inbox 批次可恢复 + held 坏文件拒写保原件 + 告警；释放状态机与失败保留；周期/区间持久化与跨 await 逐目标重查；work-state 严格校验与前端一致；总览 held 排序 at→heldAt 与状态/告警展示（AgentsFront 侧同步）。
- 复核修复（第二轮）：发送方入队固定 `expected`（room/account/成员真实 sessionId 或 codex threadId），释放前核对原始 room/account、当前唯一成员、真实 session/thread（codex.json 线程 T1→T2、qwen/antigravity 固定 session 变化 → blocked+warning，不强投）；`sc.create` await 后再次检查 working；周期按消息到达所在工作区间分配（不是最新 cycle），周期额度不借到达前的空轮，inbox 批次处理与释放不并发，同周期乱序按到达时间先放旧条；TTL 用所有 lease 的最后有效到期；inbox 逐行 `inbox-progress.json` 记处理中/终态（已解决行立即移出 batch，重启时中断行写 unknown 不盲重投）；工作状态/held 按账号校验且已知旧格式（缺 cycle/intervals、cycleSeen/status/cycle）无损迁移，坏版本仍保原件告警。
- 复核修复（第三轮）：空闲直投也核对 `expected`（换成员/换真实 thread/未固定会话被固定 → 保留 held+warning，不投新目标不回落广播；显式 `sessionId:null` 不补当前值，只有缺 expected 的旧发送方才补快照）；释放时交叉核对 item.inbox.room/item.room/expected.room/room.id；取件时当前 working 回落暂存（消息 at 早于本次 start 也算）；force 释放不能跳过当前 working 复查（dispatch 前与 sc.create await 后都查，deferred 保留原条等新周期）；inbox 进度改为每次读最新文件只合并本行变更（交错批次 A 完成不覆盖 B 的 active）；批次读失败保留重试、移出 unlink 失败保留处理中标记、排除 `batch-*.tmp-*`；旧 held 迁移结合旧 `working=false` 初始化 `cycleSeen`（旧版已释放过的 idle 不重复放）；释放按账号 busy 协调（不再全局等待：无关账号连续来件/挂起 prompt 不阻塞 Alice）。
- 复核修复（第四轮）：owner-to 私聊的 dispatch 复查（含 force 释放）优先按房间账号查当前 working（hook 只有 id/工作区、未锁定 session 也拦住），群聊仍用强身份 keys；直投转暂存写 held 失败标 holdFailed→dispatchInboxEntry 回 hold-failed→processInboxLine resolved:false，保留批次恢复后只入队一次；drainInbox 先同步登记所有可读批次涉及的账号再并发异步处理（按行登记/处理完释放计数），批次读失败置 inboxReleaseBlocked 本轮暂缓所有释放；释放按账号独立互斥（releasingAccounts 区分本实例在途与重启残留），同账号仍最早优先、每周期一条；混合批次 A 行完成即释放其账号计数，不再被同批 B 挂起 prompt 阻塞；测试补齐未锁 session 私聊直投/force、暂存写失败保留、双批次与早批读失败的最早顺序、混合批次和多账号释放互不等待及在途 releasing 保留。
- 复核修复（第五轮）：待暂存决定（account/cycle/expected）随未决 inbox 行持久化（__holdPending），恢复后重入同一暂存队列不再滑成空闲直投（同周期只放最早一条）；inbox.jsonl rename / 目录 readdir / outbox 取件 I/O 故障仅在 ENOENT 时视为正常缺失，其余置 inboxReleaseBlocked 本轮暂缓所有释放；outbox 在途点名按 work-state 账号预先登记 busy，处理完解除并触发旧暂存重查（与 /api/say 暂存同周期按 at 排序）；同批按账号分道并发处理（同账号保序、不同账号独立），行处理完解除该行账号占用；账号最后一行完成且存在本批之前旧暂存时立即重查释放（不等待空 tick），保留每账号互斥与周期额度；TTL 测试改为按回执/轮询断言，消除 tick 相位依赖。
- 复核修复（第六轮）：直接取件（start 在取件前）暂存写 held 失败也带 pendingHold（复用 holdDecisionOf），未决行保留 __holdPending 周期/expected，恢复后重入暂存队列同周期只放最早一条；outbox 取件先恢复残留 outbox.jsonl.take-*（rename 后读 EBUSY 不再丢行），outbox 已落群记录但某目标暂存写失败写 outbox-pending.json（只重入暂存、不重复群记录/不重复唤起），重启后恢复；outbox 保留群记录与 hops 顺序，改为按目标并发投递（慢 Bob 不阻塞 Alice 暂存/释放）；make holdDecisionOf 带 member 以便待暂存重入。
- 复核修复（第七轮）：dispatch 按目标串行（session 按 sessionId，桥按 kind+target，跨目标并行），解决同批同目标 sc.create 慢导致后条先投与桥冷却被并发绕过；outbox 调用 dispatch 时 noChainWrite，chain 只在落群记录时同步写，慢目标完成不回写导致 hops 回退；outbox 取件在 .take 文件 unlink 失败时保留文件不处理（恢复后恰好一次）；held/pending 增加 sourceKey（outbox 源 id + target 键）持久去重（pending 清理 rename 失败重启不重复暂存）；outbox pending 账号在恢复前保留释放额度，不被较晚已 held 私聊抢走。
- 复核修复（第八轮）：releaseHeldGroup 释放接力消息时传 noChainWrite（sourceKey 以 outbox: 开头，或旧暂存无 sourceKey 且 hops>0），避免释放较早暂存后把较新的房间 chain.hops 回退、导致下一条重复按旧跳数唤醒；主人主动发言（hops=0）仍保留 dispatch 成功写 chain 重置逻辑。
- 测试：`test/work-hold.test.mjs` 32 项（私聊暂存/单条释放/空闲直投/再 working；群聊与 bridge key；过期释放、坏 work-state 直投、prompt 拒绝保留 failed 并下一周期重试；私聊目标换成 Bob 保留告警、目标恢复后释放、群聊改 alias 不丢、unknown 不自动重投；held 写 rename 失败 batch 保留与其他成员正常投 + 坏 held v2 保原件告警 + 恢复；全局同 deliveryId 去重；短周期 start/end、同间隔 inbox 两条、跨 await 重查、删 lease.id 直投、坏一轮不误释放；入队固定预期身份/私聊目标变更/Codex 线程 T1→T2/sc.create await 期间 start；周期额度（空轮不借、两次 start 前未取件逐轮释放、到达前空轮不借、同周期乱序先放旧条）；TTL 过期未 end 仍暂存、过期后到达直投；旧格式升级迁移与按账号校验；重启恢复逐行 progress、中断行 unknown 不重投；空闲直投 expected/四者房间核对/显式 null；忙碌门禁与 release sc.create 期间 start；批次读写失败与 tmp 排除；旧 idle 已释放升级不重复；无关账号不阻塞释放；交错批次重启不覆盖进度）；13 个测试文件、共 117 项。
- 测试：`test/auto-hooks.test.mjs` 5 项；dsh-collab 共 14 个测试文件 122 项。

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
