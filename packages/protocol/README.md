# 两端消息契约

当前版本见 `src/index.ts` 的 `PROTOCOL_VERSION`，导出 TypeScript 类型和 Zod 运行时校验。两端需一起升级。服务适配原生公开事件，不复制 CLI 私有控制协议；该部分由官方 SDK 管理。

## 连接与消息

- `account.login` 的 `method` 可选 `browser`（省略时默认）或 `setup-token`，分别启动官方普通登录或令牌生成；两者共用 `account.code/cancel`，`account.state.login.method` 标出进行中的方式。`account.token` 直接保存已有的非空单行 token。生成与粘贴均写官方用户设置；`account.logout` 清除两种登录，状态不回传令牌。生成后另以 `account.token.created` 只向发起连接发送一次 `{token,saved,error?}`，不缓存或广播；保存失败也提供该结果及具体错误。账号变更沿用运行 / 终端互斥，只允许桌面连接；浏览器工作台无此权限。
- 协议 36 起，`account.apiKey {key}` 在服务端保存一个 API key 并改用它，订阅登录保留；`account.apiKey.remove` 删除它并改回订阅；`account.use {use}` 在 `subscription` 与 `api-key` 之间切换，不退出任何一方。这三条不受运行 / 终端互斥：切换只影响之后启动的 CLI，正在运行的那一次继续用它启动时的凭据。`account.state` 里 `loggedIn` 等字段仍是订阅登录，新增 `use`（缺省为订阅）和 `apiKey.hint`（末 4 位，不回传 key 本身）；有没有可用的凭据由 `accountReady` 判断。
- WebSocket `/ws` 建立后，首帧必须是 `auth`：协议版本、代理服务 token、设备名称。5 秒内不认证则关闭；token 不进入会话事件。服务回传 `ready`、连接 ID 和会话目录。
- `requestId`、会话/运行/消息/审批 ID 为 UUID；工具 ID 保留原生 opaque ID。请求收到 `response` 只表示接纳/拒绝，不表示运行完成。
- 请求包括 `session.create/delete/rename/move/subscribe/history/configure/compact/status`、`message.send`、`run.cancel`、`approval.reply/hold`；`instructions.get/update` 读写云端 CLI 的用户级 `CLAUDE.md`，以 `instructions.state` 回复，更新带上读取时的版本，文件已变则拒绝。`message.send.scenario` 是模拟器专用场景选择，原生适配不据此构造虚假能力。
- `queue.add/remove/move/send/resume` 管理会话的发送队列。`queue.add` 按条目 ID 去重，文本和压缩各占一轮。服务端在订阅快照之后和每次变更时发 `session.queue`，包含暂停状态和有序条目。
- 原生运行的所属连接可继续 `message.send`，同一 run / 原生进程接入 streaming input，不要求停止。`message.delivery` 按 messageId 更新提交 / 等待处理 / 原生回执 / 未送达 / 未确认；response 不等于原生采纳。消息合并和处理时机交给 CLI，未知状态不自动重放；每运行传输等待上限 32 条。
- 服务事件为 `session.event`，包含会话 ID、运行 ID、时间和从 1 起的会话内递增 `sequence`。每个事件落盘后才广播。实时与历史可按 sequence 去重。
- 分片到达的输出（`text.delta`、`thinking.delta`、`tool.input.delta`、`tool.output`）在到达时以 `session.fragment` 发给订阅者：不落盘、没有 `sequence`。一段输出结束（同一运行记下任何别的事件之前，或累计满 64K 字符）时，才作为一条同类型、含全部文字的 `session.event` 落盘并广播；客户端以它取代此前拼起来的片段。`session.subscribe` 的快照之后，服务端把运行当前未结束的那一段整段补发一次。
- `session.subscribe` 只订阅当前会话，游标为 0 时取最近一页，非零游标补齐小差量，大差量回最近页。`session.history.beforeSequence` 加载更早完整轮次，不改变订阅。`session.snapshot` 有 `requestId`、replace/prepend/append 模式、原始 first/lastSequence 游标和 hasEarlier；历史里一段输出就是一条事件；0.2.12 之前写入的历史在升级时合并过，合并事件的 sequence 为该段末事件，所以 sequence 递增但不保证连续，分页游标由独立字段提供。`session.updated/deleted` 更新目录。
- `subagent.list { sessionId, offset? }` 分页返回该父会话的只读摘要和 `nextOffset?`。`session.subagentCount`、`subagentRevision` 供侧栏按需刷新，正在订阅父会话的连接还收到 `subagent.updated`。
- `subagent.history { sessionId, agentId, beforeSequence? }` 返回 `subagent.page`，按 `firstSequence` 向前翻页至 `hasEarlier` 为假。`preparing` 表示尚在等待 CLI 写入，`truncated` 表示单条超长内容已截短。两个读取均先返回带 `requestId` 的数据，再返回 `response`。子视图的序号、事件和页游标只在本次子记录中使用，不改变订阅，不写入父会话记录或缓存。
- `auth` 之后客户端紧接着发一帧 `device`，给出这台电脑的标识（客户端生成一次并保存）；名字取 `auth.deviceName`。`auth` 这一帧的形状各版本都要能读，版本不一致的客户端靠它得知服务端版本，所以新字段不加在它上面。没有发过 `device` 的连接可以查看，不能创建会话或发消息。服务端在 `ready` 之后、以及有设备上线、下线或执行通道就绪时，向所有连接发 `devices`：当前在线的设备列表，每项带 `ready`（命令能否到达它）；不在列表里的设备视为离线。
- 比服务端新的客户端可以让它升级：登录被拒时 `version_mismatch` 给出服务端版本，客户端按 `PROTOCOL_HISTORY` 查出那一版的协议版本，另开一条连接以它登录，发 `service.update.check`，状态为 `available` 时发 `service.update.install`，跟着 `service.update` 的进度直到 `restarting`。0.2.4 起的服务端都这样应答，以后的版本要保持这几帧（`auth`、`ready`、`response`、`connection.error`、`service.update` 与这两条命令）的形状和含义；改 `PROTOCOL_VERSION` 时在 `PROTOCOL_HISTORY` 加上新版本，测试会核对。
- 原生桌面 `auth.tunnel=true`，服务发送 `tunnel.offer`（本次连接的通道密钥）；主进程返回绑定 connection ID 的 `tunnel.credentials`（SSH identity / host key / 用户），服务实际探测后发送 `tunnel.ready`。主进程启动 sshd 后另开一条到同一地址的承载连接，首帧发 `tunnel.carrier`（连接 ID、通道密钥），此后这条连接上跑 HTTP/2，主进程一侧是 HTTP/2 服务端；服务端每收到一条 SSH 连接就开一个 CONNECT 流，目标固定为 `TUNNEL_TARGETS.ssh`。承载连接断了主进程就重连，不经控制连接协调。这些消息不进入 GUI 历史，所有秘密经加密且验证身份的控制连接传递。
- 端口转发：持有通道的连接发 `forward.offer`（编号和服务端回环端口的整份列表），服务端回 `forward.state`；转发的 CONNECT 目标是 `forwardTarget(编号)`，地址只在设备上。桌面窗口在 `device` 帧里带 `forwardConsent`（由主进程写入），服务端把模型的请求以 `forward.request` 发给它，用户的答复是 `forward.answer`，请求撤回时发 `forward.withdrawn`。浏览器连接发这些消息会被断开。
- MCP：承载执行通道的连接以 `mcp.offer` 提交设备级列表。`session.mcp` 带 `requestId`、`sessionId`、`registrationId` 和 `servers` 名单，每次替换会话的整批服务；空名单清除，有 `registrationId` 时只撤销当前连接的对应登记。登记连接断开即撤销。服务端只保存内存中的归属和名单，通过登记电脑的 `TUNNEL_TARGETS.mcp` 访问回环路由 `/mcp/session/<registrationId>/<name>`。上游地址、命令、请求头和环境变量保留在电脑上。
- 项目的记忆：`projects` 里每个项目可带 `remote`（电脑报告的 Git `origin` 规范化地址，见 `normalizeRemote`）和 `memory`（所在记忆组的 `group`，`manual` 表示用户手动关联或取消过，`overfull` 表示组的索引超过 Claude Code 开头读取的长度）。客户端在知道项目列表后，对自己电脑上地址与服务端所记不同的项目发无 requestId 的 `project.remotes`（经主进程发出，窗口页面不能发；浏览器连接发了会被忽略）。`project.memory.link` 把项目关联到另一个项目的记忆，`project.memory.unlink` 取消，`session.memory` 让一个会话用某个项目的记忆（`null` 恢复默认），会话的 `memory` 字段记下所选项目。
- 后台服务：持有通道的连接在 `tunnel.ready` 之后以及服务状态变化时发全量快照 `bg.offer`（每台电脑最多 50 条记录、最多同时运行 16 个；条目 `command` 仅放最多 256 字符预览，截断时带 `commandTruncated: true`，完整命令留在客户端），服务端放进 `devices` 各设备的 `bg` 字段广播给所有窗口（含浏览器与手机）。会话里的 `bg` 命令和窗口操作由服务端以 `bg.request`（`run/stop/restart/log/rm`）发给该设备的控制连接，客户端以 `bg.answer` 应答；`bg wait` 由服务端监听状态快照变化实现。窗口可发 `bg.log`（可附 `command: true` 一并取回完整命令，日志字节预算扣减命令大小以保证整帧在 `MAX_FRAME_BYTES` 以内）、`bg.stop`（浏览器与手机仅开放这两条只读/停止命令，不能启动）以及桌面端的 `bg.restart`（附 `byUser: true` 豁免 Claude 启动开关）和 `bg.rm`。
- 文件面板另开连接，首帧发 `files.attach`（连接 ID、通道密钥，与 `tunnel.offer` 给出的相同），此后这条连接承载一条 SSH 连接：服务端以 ssh2 作 SSH 服务端（不验证身份，凭的是通道密钥），客户端在其中开 SFTP 子系统，用环境变量 `CC_DESK_TUNNEL_FILES`（`FILES_TARGET_ENV`）指明对象：`server` 是服务端容器自己的文件，设备 ID 是那台在线设备的文件（经它的执行通道再开 `ssh -s … sftp`）。文件操作和传输全是 SFTP，不另有文件消息。控制连接结束，它的文件连接随之关闭；每条控制连接最多 4 条文件连接。`ready.files`（可选）给出服务端的数据目录、home、`server`（容器里有没有 `sftp-server`；0.3.17 之前的镜像没有，这时只能看其他设备的文件）和 `protected`（Landlock 是否挡住了密钥等文件）；没有 `ready.files` 的服务端不接受文件连接。
- 不含 `execution.*` 请求、远程执行能力标志或执行 MCP。原生审批仍用 `approval.requested/reply/resolved`，只传递官方引擎发出的请求 / 用户决定。`approval.requested` 可带 `reason`（CLI 说明为什么询问的原文）和 `safetyCheck`（是 CLI 自己的安全检查在问：这类询问在任何审批模式下都会出现，包括绕过权限，规则也不能放行），界面据此向用户说明。对 Claude 计划（`ExitPlanMode`）的回复可带 `plan`：批准时的执行模式（`auto/acceptEdits/default`，按官方计划审批以 `setMode` 生效）与修改后的计划，退回时的意见；其他审批带它会被拒绝（`approval_invalid`）。`approval.resolved` 记下所选模式和是否修改过。auto 与 bypassPermissions 模式下，删除类安全检查的询问照官方终端限时：`approval.requested` 带 `deadline`，到时无人答复即拒绝，`approval.resolved` 带 `expired`；会话内连续 3 次超时后，同类询问不再出现、直接拒绝，用户发新消息、答复或停下倒计时后重新计数。`approval.hold` 停下倒计时，服务端广播 `approval.held`。
- `session.configure` 保存原生 `auto/default/plan/acceptEdits`、model / effort 偏好，新会话默认 auto，运行中不可更改；运行中 CLI 自己换了模式（Claude 进入计划模式、计划按所选模式批准）由 `native.mode` 报告，会话随之保存，`modeBeforePlan` 记下进入计划模式前的模式。`native.session` 分别回传请求 / 实际模式与 effort；`native.capabilities` 传原生模型目录、命名账号字段及命令名；`native.metrics` 只有会话自己的数据：当前上下文摘要与累计用量估算，不可用为 null。订阅额度属于账号，不在任何会话的事件里：服务端按登录持有一份，在 `ready.quota` 里交给新连接，此后每次变化都向所有连接发 `quota`，包括回复带来的、终端状态栏显示的、读取完成或失败、某个窗口到了重置时间、退出登录。`error` 说明最近一次读取为什么失败，保留的读数自带测量时间。客户端只按它显示额度，不必轮询；`quota.watch`（运行中每分钟读取一次额度）只决定服务端多久向上游读一次。`native.compact` 是实际压缩边界，不是代理摘要。
- `native.context` 报告官方原生会话存储检查结果，不传输私有 JSONL 或将镜像作为模型输入。改名 / 删除先更新官方原生记录，失败保留代理镜像；禁止与运行并发管理。
- `session.status` 无模型提示，读取原生公开控制状态；带 `quota` 时重新读取订阅额度，没有读到就以 `quota_unread` 失败并说明原因，已读到的其他状态照常下发。`native.metrics.errors.context` 说明上下文没能读取。`native.title` 只同步未被用户改名的自动标题；旧会话默认不自动覆盖。
- `terminal.open/close` 为带 requestId 的操作，`terminal.opened/data/closed` 仅发所属连接；独立的 terminalId，摘要 `activeRun.surface=terminal` 表示互斥占用。默认终端是独立的原生会话；`terminal.open.continueSession` 让终端接续这个 session 的原生会话（`--resume`/`--session-id` 为 session ID），终端里每一轮结束时（CLI 的 Stop hook）和终端结束时，把新增的对话按图形运行的事件格式记入 session；这样的终端由 `run.status.activity`（`working`、`waiting`、`idle`）报告 CLI 在做什么，摘要的 `activeRun.activity` 同步。协议 39 起，`terminal.open.allowBypass`（可选，仅在用户于本机开启 `ccdt.bypassPermissions` 时发送）允许服务端在启动交互式终端时传入 `--allow-dangerously-skip-permissions`，以便在终端内按 `Shift+Tab` 切入绕过权限；hook 报告的 `permission_mode` 变更同步回会话。终端原始文本不存入 session.event。
- `terminal.input/resize/ack` 无逐键请求响应；校验归属、terminalId 和大小。`ack.bytes` 是 ccdt 已写入终端的 UTF-8 字节数，控制 PTY 背压；不能超过服务尚未确认的输出。原始数据帧按 16384 个 UTF-16 code units 分片且不切开 surrogate pair。

## 浏览器连接

桌面 `/ws` 及其首帧认证保持不变。启用 Web 后，浏览器先在入口路径下通过 HTTPS 登录，取得 `HttpOnly` Cookie，再连接该路径下的 `/api/ws`；握手校验 Cookie 和同源关系，首帧为 `web.auth`，不携带服务凭据或设备身份。`ready.browser` 标识这是一条浏览器控制连接，之后复用已有会话、运行和终端消息，不建立执行通道。

`src/web.ts` 定义登录状态、`web.settings.*`、浏览器会话撤销和 TOTP；`src/index.ts` 定义 `server.session.create`；`src/web-certificate.ts` 定义桌面专用的证书命令与状态。Web 设置回复通过各自的状态消息返回，不进入 `ProxyClient` 的通用会话状态。服务端用显式命令白名单限制浏览器，新命令不会自动开放；浏览器不能发送 `device`、`tunnel.*`、项目管理或其他设备的会话创建 / 分叉命令。

浏览器页面上有点击、按键、滚动或触摸时，最多每分钟发一次无 requestId 的 `web.activity` 帧，服务端据此更新空闲时间；发消息、审批等修改类命令本身也会更新。读取命令、自动加载和重连不会更新；桌面连接发送这一帧会被视为无效消息。它不改变命令权限，也不延长 30 天绝对期限。

`server.session.create` 创建归属稳定服务端设备的普通会话，跨浏览器或服务重启保留归属；原生工具直接在容器里执行。浏览器仍可操作其他在线设备的已有会话。登录与权限边界见[浏览器访问](../../docs/server-web.md)。

## 生命周期

运行状态为 `running → awaiting_approval → running → completed`，也可终止为 `cancelled/failed`。拒绝产生 `tool.result(denied)`，模拟器在解释拒绝后正常完成本轮；错误事件与失败状态分开。

运行属于会话所在的设备（会话的 `device`），命令走那台设备的执行通道；消息、追加消息、审批、停止、结束后台任务可以来自任何设备的任何连接，`activeRun.connectionId` 只记录发起它的连接。从别的设备发起新运行时，会话所在设备必须在线且执行通道就绪，否则返回 `device_offline` 或 `execution_offline`。两端同时操作时：同一 `requestId` 重发按同一条处理；审批与提问以先到的答复为准，后到的返回 `approval_answered`；对已结束的运行或后台任务再发停止视为无操作，返回成功；两端各自发出的不同消息都保留。断连不结束运行：设备的最后一条连接断开后，它的运行保留一段宽限期（默认 5 分钟），同一设备重新认证后接着订阅历史、答复审批；超过宽限期或客户端先发了 `leave` 帧则结束。`run.continue` 接着被停止或中断的一轮继续，记录为带 `continued` 的 `message.user`。服务恢复未完成记录时补充工具取消和运行取消事件，不重放操作。

同一连接的相同 requestId 返回已缓存响应；不同内容返回冲突。`session.create` 和同一会话内 `message.send` 的 requestId 在记录存续期间持久去重，即使跨连接或服务重启也不重复创建/发送；删除记录后该去重信息也删除。其他请求不跨连接自动重试。超时/断连可能发生在服务已接纳请求之后，客户端以恢复历史确认结果，不自动重发。

入站控制请求上限 256 KiB，用户输入最多 16000 字符。历史分页软预算为 1000 原始事件 / 512 KiB，单个过大轮次仍完整返回；较大的历史通过 `session.history.part` 交付，`data` 是原快照及捕获的未完成片段组成的 JSON 数组的一段文本。每块最多 32 Ki UTF-16 code units，UTF-8 和 JSON 转义后的消息大小不同；接收端拼接全部文本后解析，不能逐块解析正文。`last` 标记末块。

每个已认证连接同时保留一页历史，最多 4 块在途；接收端以同一 `requestId` 发送 `session.history.next` 确认每块，或以 `session.history.cancel` 取消。它们只作用于本连接的该次读取，不创建普通请求响应。末块确认后才发送原请求的成功 `response`；连续 30 秒没有确认则返回 `history_stalled`。客户端仅由该读取的新块续期，不以无关消息续期。订阅快照组装期间保留同会话的后续事件，应用快照和捕获片段后再按顺序处理；切换时取消旧读取，迟到消息不进入新请求。翻页使用原有 prepend 合并，不改变轮次显示、复制、搜索或全文内容。

客户端可把读过的历史保存在本机。`ready.historyId` 标识服务端保存的历史，改写历史时更换，客户端据此作废旧内容。`session.subscribe.afterCreatedAt` 是客户端所持最后一条（`afterSequence`）的记录时间，服务端那一条不在或时间不同，就忽略 `afterSequence` 回最近页并带 `reset: true`。`session.history.afterSequence` 让向上翻页停在客户端已有的部分之上。

历史快照不套用入站命令上限，桌面接收使用 `ws` 的默认上限。实时工具结果等其他出站消息仍按原契约发送。上游特有内容由服务适配层处理，不复制上游私有控制协议。
