# 电脑上的 MCP（设计记录）

会话所在的电脑上配置的 MCP，自动接入服务端上运行的 Claude Code。起因是 [#234](https://github.com/sun168567/cc-desk-tunnel/issues/234)（复用执行通道转发本机 stdio MCP）和 [#197 里的建议](https://github.com/sun168567/cc-desk-tunnel/issues/197#issuecomment-6977217079)（客户端提供统一的 MCP 服务，把本机的服务聚合进去）。这里记下依据的事实、取舍和理由、实际的结构，以及现有的限制。改动这部分之前先看。

## 要解决的问题

Claude Code 运行在服务端。公网的 HTTP MCP 和服务端上能跑的 MCP 本来就能用；用户电脑上和内网里的 MCP（浏览器自动化、设计工具、本地数据库等）却没法按原生的用法接上，只能让 Claude 经 SSH 在电脑上间接调命令行。浏览器和 computer use 在这个体系里也要落到“用户电脑上的 MCP”上，所以这是它们的前提。

## 依据的事实

Claude Code 和 MCP 变化很快，动这部分前要再核对一次。

**MCP 协议**

- 传输：stdio、Streamable HTTP（配置写 `http`，`streamable-http` 为别名）、HTTP+SSE（已弃用但仍常见）。Claude Code 另支持 `ws` 和 SDK 进程内的 `sdk`。
- [2026-07-28 修订](https://modelcontextprotocol.io/specification/2026-07-28/changelog)改为无状态：去掉 `initialize` 握手与 `Mcp-Session-Id`，新增 `server/discover`、`subscriptions/listen`；服务端反向请求改为请求内多轮往返（`InputRequiredResult`）；Roots、Sampling、Logging 和 HTTP+SSE 进入弃用。
- 官方 TypeScript SDK v2 拆成 `@modelcontextprotocol/client`、`@modelcontextprotocol/server`（共同依赖 `core`）。`createMcpHandler` 原生按新协议无状态服务，并能对 2025 版客户端回退（`legacy: 'stateless'`）；v2 的 `Client` 能和新旧两版的上游通话。

**Claude Code 与 Agent SDK**（[MCP](https://code.claude.com/docs/en/mcp)、[SDK MCP](https://code.claude.com/docs/en/agent-sdk/mcp)）

- CLI 2.1.321 起对 HTTP MCP 先发 `server/discover`，即新协议。
- SDK 的 `mcpServers` 选项由 SDK 拼成 `--mcp-config` 交给 CLI；不设 `strictMcpConfig` 时与服务端上已有的用户、项目、插件 MCP 共存。MCP 启动默认不阻塞第一轮。
- 工具名是 `mcp__<服务名>__<工具名>`，总长不超过 128 字符，只接受 `[a-zA-Z0-9_-]`，其他字符会变成 `_`。所以纯中文的电脑名不能直接当前缀，会全变成下划线并互相冲突。
- 权限规则按服务名保存，名字一变规则就失效。
- SDK 不做 OAuth；没有设置 `onElicitation` 时 elicitation 一律被拒绝。
- CLI 2.1.321 把 MCP 工具放在工具搜索后面，模型要先搜到才会调用。

**这个项目本身**

- 聊天会话每一轮启动一个 CLI 进程，这一轮结束就退出；`ccdt` 的终端会话是常驻的交互式 CLI。所以由 CLI 自己启动的 MCP 每轮都会重启。
- 执行通道是每个连接一条承载连接，SSH 和端口转发都是其上的 HTTP/2 CONNECT 流（`TUNNEL_TARGETS`）。见[端口转发与执行通道](port-forwarding.md)。
- 桌面客户端每个服务端连接是一个独立的 Electron 进程；再加上 `ccdt online`、短命的 `ccdt` 命令，同一台电脑上常有好几个进程同时连着。
- 控制连接的单帧上限是 256 KB，一张截图就会超过。

## 取舍

**字节怎么过去**：复用执行通道，加一个内置目标 `TUNNEL_TARGETS.mcp`，和 SSH 一样是写死的转发，不依赖面向用户的端口转发功能。不经设备 sshd 的端口转发（多一跳，Windows 上要放开转发）；不把 MCP 消息塞进控制连接的帧（超过帧上限，会和审批、事件挤在一起，而且等于自建协议）；不用第三方隧道或 VPN。

**MCP 在哪里终结**：在客户端汇聚，也就是电脑上托管全部 MCP，对服务端提供标准的 MCP 端点。理由：

- 协议在汇聚服务这里终结，Claude Code 每轮重连的只是汇聚服务，上游一直在运行。浏览器这类有状态的服务不会随每轮的 CLI 一起重启。
- 用户在 MCP 所在的电脑上配置、测试，密钥留在本机，本机有浏览器（以后做 OAuth 也在这里）。
- 集中管理不需要服务端汇聚：电脑上报清单和状态，服务端登记、注入、显示，和上报自己有哪些 shell 是同一种做法。
- 代价是要实现 MCP 代理并跟进协议的大版本。借官方 SDK 做，成本可控。

没有采用的：原样转发本机的 HTTP 端点（接不了 stdio，也管不了生命周期）；每个连接起一个进程承载 stdio（随每轮 CLI 重启）；服务端汇聚、电脑只负责起进程（每个 MCP 都要适配，命令和密钥要上传）；把 MCP 转成命令行让 Claude 经 SSH 调（没有原生的审批、图片，只作退路）。

**不监听端口**：汇聚服务不监听任何端口，包括回环口。同一台电脑上的其他系统用户因此无法借这个用户的权限调用 MCP 工具，也避开了网页扫端口和 DNS 重绑定。

## 结构

### 配置

- 一台电脑一份 `<base>/mcp.json`（与 `forwards.json` 同目录），桌面客户端和 `ccdt` 共用。格式与 Claude Code 的 `.mcp.json` 相同，便于手改、粘贴和让 Claude 代劳；条目多 `enabled` 和 `services`。
- **按服务端开放**：`services` 列出可以用这一项的服务端地址（与连接、端口转发同一个键：`new URL(url).href`），没有这一项就是所有服务端。同一台电脑连着几个服务端时，配置和上游只有一套，各服务端只看到、只能调用对它开放的那些。新加的只给当前服务端：桌面窗口是它连着的服务端，`ccdt` 是经服务端运行时的 `CC_DESK_TUNNEL_SERVICE`（执行通道给每个命令带上；`ccdt` 的其他命令已登录该服务端时也默认跟随它，且不改写用户的当前服务端），否则是当前服务端；`ccdt mcp` 也可用 `--server` 指定服务端。对所有服务端开放的一项在某个服务端关掉时，改成列出这台电脑登录过的其他服务端。`enabled: false` 仍是对所有服务端关闭。
- 一项拆成几份配置（每个服务端一份）没有采用：同一个上游会被启动多次，浏览器配置目录、有状态的工具又会冲突。
- 名字 `^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$`，且不能含 `__`（会和工具名的分隔符冲突），最多 32 个。省略 `type` 时按 `command` 或 `url` 推断；不支持的条目跳过，不影响其他条目。
- `${VAR}`、`${VAR:-default}` 只在启动上游时于本机展开，不写回文件。写入是原子的（0600）；改动经文件监视即时生效，没改的上游不断开。

### 设备汇聚（`apps/desktop/electron/mcp-*.mjs`，桌面端和 `ccdt` 共用）

- **进入方式**：执行通道送来的 CONNECT 流在进程内直接交给汇聚服务的 HTTP 处理器，不经任何 socket。流要先包一层只写 `Buffer` 的 `Duplex`：Node 24 的 `Http2Stream` 在 `http.ServerResponse` 的 cork/uncork 混写字符串时会写坏缓冲区。
- **路由**：`/mcp/<名字>` 对应一个已启用的上游，用 `createMcpHandler` 无状态服务，不维护下游会话。每条流记着它来自哪个服务端（进入时由连接标上，借用者转发时先在管道上发一个经认证的 `/_ccdt/hub/scope` 说明），对这个服务端没开放的名字一律 404；对哪个服务端都不开放的上游不启动。
- **透传**：除 `server/discover`、`initialize` 用上游协商得到的能力和信息回答外，其余请求经底层 `Server` 的 `fallbackRequestHandler` 原样转给上游 `Client.request`，`_meta`、`structuredContent`、图片、资源链接、`isError` 和未知字段都不丢。进度按原 `progressToken` 回传，下游断开或取消时向上游发取消。上游请求超时放宽到 10 分钟，收到进度时重置。
- **stdio 入站消息逐条分发**：MCP SDK v2 处理进度通知要晚一个微任务，处理结果时却会同步删掉进度回调；进度和结果在同一个 stdout 数据块里到达时，进度会被丢掉。所以入站消息一条一个微任务地交给 SDK。
- **roots 与 sampling**：服务端注入的配置带请求头 `X-CCDT-Root`（会话项目目录，base64url），上游问 `roots/list` 时用它回答；不声明 sampling，收到 `sampling/createMessage` 一律拒绝；不声明 elicitation。
- **启动与失败**：上游未就绪时，一次请求里所有上游共用一个启动期限，已经出错的上游立即失败，不让一个卡住的上游拖慢每一轮。stdio 启动失败给出明确原因（找不到命令等），stderr 在 Windows 上按系统代码页解码。对外的错误文本只取消息并脱敏，不带堆栈，也不含 URL 查询串、用户信息、环境变量和请求头的值。
- **进程树**：Windows 上 `.cmd` 包装（如 `npx`）按 PID 结束整棵进程树，POSIX 按进程组。
- **生命周期跟着程序**：桌面客户端主进程和 `ccdt online` 持有汇聚服务，断线重连不关闭上游；它们在有已启用的 MCP 时提前拉起上游（常驻）。只为一条命令临时连上的 `ccdt` 不提前拉起，收到请求才启动（按需）。

### 一台电脑一套 MCP（`mcp-hub-shared.mjs`）

同一台电脑上的多个进程（多个桌面连接、`ccdt online`、短命的 `ccdt`）共用一套上游，否则浏览器配置目录会被锁、有状态的工具会分裂、资源翻倍。

- **谁持有**：谁先在本机端点 `listen()` 成功谁持有，真正启动上游；其余进程借用，把收到的流原样转发给持有者。端点在 Windows 上是命名管道 `\\.\pipe\cc-desk-tunnel-mcp-<sha256(base 的小写绝对路径) 前 16 位>`，在 POSIX 上是 `<base>/mcp-hub.sock`（0600；路径超过 socket 长度上限时改用按 uid 区分、0700 的临时目录）。
- **认证**：Windows 的管道名全机可见，别的系统用户可能抢先占用。持有者把 32 字节随机密钥写进 `<base>/mcp-hub.key`，借用者每次请求带随机 nonce 和 `HMAC(key, "borrower:" + nonce)`，并核对持有者回的 `HMAC(key, "holder:" + nonce)`。认证不过或读不到密钥时，借用者退回本进程内自己的汇聚服务，不向未经验证的管道转发。
- **同步**：内部路径 `/_ccdt/hub/state`（长轮询，返回清单、状态和版本）、`/reload`、`/bye`、`/scope`；从执行通道进来的请求访问这些路径一律 401。任一进程要求常驻，持有者就按常驻运行。
- **交接**：持有者正常退出时先停完上游再释放端点，避免新旧上游重叠；崩溃时借用者的长轮询断开，带随机延迟重新竞选。内部协议版本不认识时（例如单独安装的 `ccdt` 与桌面端版本不一致），退回本进程内的汇聚服务。

### 协议与服务端

- **协议 32**：`TUNNEL_TARGETS.mcp = 'mcp.invalid:1'`；电脑发 `mcp.offer`（名字、类型、状态、工具数、脱敏错误，不含命令、URL、密钥）；服务端广播的 `devices[].mcps` 带上 Claude Code 里的名字 `ccName`。浏览器发 `mcp.*` 会被断开。
- **入口**：服务端为每台电脑在回环口固定一个 `mcpPort`，重连期间不变，常驻的终端会话不用改配置。MCP 流单独计数，不挤占 SSH 和端口转发；电脑重连宽限期内只等 5 秒，离线时快速失败。
- **命名**：Claude Code 里的服务名是 `<电脑 key>-<MCP 名>`，最长 60 字符（超出时截断并加 4 位稳定哈希）。电脑 key 由服务端按设备 ID 首次分配并永久保存：电脑名能规整出 ASCII 就用它（最多 16 字符），否则用 `pc-` 加设备 ID 的一段；与别的电脑冲突时加短 ID。改电脑名不改 key，权限规则不失效。
- **注入**：只注入会话所在电脑对这个服务端开放的 MCP（无论当前状态，汇聚服务会按需启动或重连）；服务端自己的普通会话不注入，不写服务端的全局配置。聊天经 SDK `mcpServers`，终端经临时的 `--mcp-config` 文件（0600，终端结束即删）。会话提示里有一行说明哪个名字前缀来自哪台电脑，让模型能把工具和电脑对上。
- **运行中更新**：一次运行跨好几轮（后台任务还在时 CLI 不退出），电脑的清单变了或换了承载执行通道的连接时，服务端对这台电脑正在进行的运行调用 SDK `setMcpServers`，用新清单替换 SDK 加的那些 MCP，清单没变就不调用。终端里的 CLI 沿用打开时的 `--mcp-config`。
- **失败时**：本次注入的 MCP 在 `system.init` 里失败时，会话里有一条折叠的说明；电脑上报的状态出错时，客户端提醒一次（同一台电脑开着多个连接时只由一个进程提醒）。
- **同一台电脑只算一台**：桌面客户端首次运行时沿用 `ccdt` 已有的设备 ID，否则同一台电脑会被当成两台，MCP 的电脑 key 也会变。

## 现有的限制

- 只接入会话所在电脑的 MCP，不在电脑之间共享；服务端不做二次汇聚，电脑离线时这些工具直接不可用。
- 不支持 elicitation（会被拒绝）、sampling（拒绝）和本机 OAuth（令牌要写在请求头或环境变量里）；不支持 `ws` 传输。
- 2025 版客户端走回退路径时，单个请求的取消只在断开连接时生效。
- 不从其他工具（Claude Code、Claude Desktop、Cursor）导入配置。
