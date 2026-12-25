# Linux 服务

Linux 上的代理服务：认证客户端、管理会话、驱动官方 Claude Code、维护到 Windows 的执行通道，并记录调用统计。`src/throttle.ts` 按来源地址限制凭据错误的重试和未认证连接的数量。

## 开发入口

根目录 `npm run dev` 同时启动模拟服务和浏览器 GUI，生成随机服务凭据并写入被忽略的 `.local/dev-connection.json`，控制台不输出 token。默认端口 8787 / 5173，已占用时寻找后续可用端口；以启动输出和本地连接文件为准。会话记录在 `.local/sessions/`。

仅启动服务：在 PowerShell 7 设置 `$env:PROXY_TOKEN`（至少 24 字符）后，从根目录运行 `npm run server`。可选 `PROXY_PORT`、`PROXY_DATA_DIR`、逗号分隔的 `PROXY_ORIGINS`。默认数据目录不受 npm workspace 的 cwd 影响。

模拟只监听 `127.0.0.1`，`GET /health` 报告适配模式，`/ws` 用首帧认证。默认浏览器来源为本机 5173，以及 Electron 文件页面的 `file://` / 不透明来源 `null`；没有 Origin 的程序客户端也必须认证。不要将模拟 HTTP 原样暴露公网。

## 浏览器入口

正式 Web 首次默认关闭，在桌面设置中启用，选择保存到现有 SQLite 数据库，服务重启后保持。服务端在同一 HTTPS 端口提供与桌面共用的前端、登录接口和单独的浏览器 WebSocket，不改变桌面 `/ws`、健康检查或 Docker 端口映射。镜像和升级包包含同版本前端构建，运行环境不需要 Electron 或 Vite。

`web-access.ts` 管登录、Cookie 会话、域名 / 子路径和静态资源；`web-totp.ts` 管可选验证器动态码；`web-commands.ts` 明确浏览器命令白名单；`web-certificate.ts` 管指定域名的 SNI 证书，原默认 TLS 上下文和健康检查保持原样。Web 状态不放进客户端的通用会话仓库。启用步骤、权限和部署边界见[浏览器访问](../../docs/server-web.md)。

## 原生连接

账号由 `native-account.ts` 驱动官方授权与状态命令；`account.token` 复用 `native-settings.ts` 的原子写入，把 setup token 存到官方用户设置的 `env.CLAUDE_CODE_OAUTH_TOKEN`，供 SDK 与交互终端共用。退出同时移除这项设置，账号变更清空额度缓存。它不出现在账号状态或常用设置响应里；生成后的 `account.token.created` 只发给发起连接一次，供用户复制，不广播或重放。`setup-token` 的屏幕重绘由已有的 xterm 组件解析，错误保留具体原因；浏览器工作台无账号变更权限。配置与验证差异见[登录方式](../../docs/native-runtime.md#登录方式)。API key 由 `credentials.ts` 保存在数据目录的 `credentials.json`，连同“当前使用”的选择；每次启动 CLI 时读一次，用 API key 时经 `apiKeyHelper` 交给这一次的 CLI，见 [API key](../../docs/native-runtime.md#api-key)。

`scripts/install-linux.sh` 为普通用户准备 Node 24.22.2、官方 Claude Code 2.1.354。CLI 使用官方 npm 发布包，无二进制修改。

开发部署用 `scripts/deploy-linux.mjs`：通过可信 SSH 传输应用与私有配置，生成 IP 可用的固定自签证书，原生服务 WSS 监听 `PROXY_PORT`。生产只需放行这一个端口，通往 Windows 的 SSH 端口只监听 Linux `127.0.0.1`。

生产部署见[操作手册](../../deploy/README.md)。`src/config.ts` 读取配置：`PROXY_ADAPTER=claude-code`、`PROXY_TOKEN`、`PROXY_DATA_DIR`、`CLAUDE_PATH`；旧部署留下的 `PROXY_PUBLIC_HOST` 与 `FRPS_*` 不再读取；直连还需要 `PROXY_TLS_CERT/KEY`，反代明确设置 `PROXY_TLS_MODE=reverse-proxy`。反代原生进程默认仅回环，Compose 显式使用容器网卡并仅宿主回环发布。API 调试可用 `CLAUDE_MODEL`、`CLAUDE_SETTINGS_PATH` 指向私有提供方配置。原生保留期 `CLAUDE_CONTEXT_RETENTION_DAYS` 默认 3650（正整数）。不会自动获取或转发订阅 OAuth。

- `src/tunnel.ts`：每个在线设备一个回环监听和一个随机通道密钥。客户端带着密钥开一条承载连接，服务端在其上做 HTTP/2 客户端，每来一条 SSH 连接就开一个 CONNECT 流（RFC 9113 §8.5）接过去；还没有承载连接时先不读它，十秒没有等到就关掉。同时等待的连接和流各有上限。注册密钥后用原生 ssh 探测。生成的 SSH 配置打开连接复用（`ControlMaster`，套接字在连接目录里）：一台设备的命令共用一条 SSH 连接，省掉每条命令的登录往返；Windows 上的 `ssh` 没有连接复用、数据目录过长放不下套接字路径时不启用。凭据在 `connections/<id>/`（目录 0700、文件 0600），断连关闭监听和全部通道并删除目录。通道连接的认领在 `server.ts`：首帧是 `tunnel.carrier` 的连接不成为控制连接，密钥不对按登录失败计数。会话的 CLI 用固定的 `session-ssh/<会话>/` 里的 `ssh`、`scp`、`sftp`（放在它 PATH 的最前面，带上指向设备入口配置的 `config`，不含凭据），提示词只写主机别名，重连不改变提示词，见[原生运行时](../../docs/native-runtime.md)。
- `src/claude.ts`：官方 SDK `query` 驱动指定的原生 CLI；提示词给 Windows cwd、PowerShell 和 SSH config 路径。`canUseTool` 只转发原生权限请求，不注册新增 MCP 工具、不自行决定审批策略。PreToolUse 钩子只在发往设备的命令里查到官方会问的删除时让 CLI 照样问，卡片按安全拦截显示，从不放行；终端的 CLI 经命令钩子运行同一个 `removal-hook.ts`。
- `src/native-input.ts`：同一运行可追加 async user message，带客户端 UUID、human origin，原生负责调度 / 合并。结果按 `user_message_uuids` 和 `queued_turn_count` 处理，不能首个 result 就丢弃后续输入；收尾同步停止接收。取消 / 断连 / 重启不重放，未送达与接收未确认分别记录。
- `src/claude-stream.ts`：适配公开文字 / 思考 / 工具入参和结果。不解析未公开隐藏推理，不把自建结果格式塞回原生工具。
- 工具进度来自原生 `tool_progress`；Bash 输出按原生工具结果展示，不承诺每行 stdout 实时接出。
- 原生 session ID / resume / abort 均由官方组件管理。改名 / 删除已有原生会话先调用官方 renameSession / deleteSession，再更新代理索引；原生更新失败保留代理记录，运行中禁止管理。
- 默认请求原生 auto，可选 default / plan / acceptEdits；回传 requested / actual 模式，不自建 AI 审批。原生 canUseTool 仍转发需要用户的请求。
- `src/native-controls.ts` 转接初始化的模型目录、命名账号字段、原生上下文摘要与用量；实验额度接口独立隔离、五秒超时，状态获取失败不让完成的任务失败。按模型的每周额度（如 Max 订阅的 Fable）以 `seven_day:<模型>` 命名，与其他每周窗口一样划分统计周期。累计 token / CLI 费用估算不冒充当前上下文 / 提供方账单；API 无订阅额度时明确不可用。`claude setup-token` 的长期令牌（`CLAUDE_CODE_OAUTH_TOKEN`）只有推理权限，额度接口报告不适用；这时改用 CLI 在消息流里转交的 `rate_limit_event`（它自己的模型请求带回的额度），不另发请求；数值不变时 CLI 不发，所以读数的时间是最近一次变化。用户主动刷新而没有读到额度时，请求以失败答复并说明原因（不适用、超时、读取失败），会话的其他读数照常记录。一个账号服务所有会话，最近一次读数供各会话共用，记在服务进程内，重启后要等下一次请求才有；窗口过了重置时间即不再显示，读数按登录分开（账号、组织、令牌来源等），项目设置里换用 API key 或其他令牌的会话、换登录后仍在运行的旧会话，都不会混用或覆盖别的登录的读数。消息流里按模型的每周窗口不带模型名，保留原名 `seven_day_overage_included`，不按原生 `/usage` 猜成 `seven_day:<模型>`。
- 会话 model / effort 偏好在下轮传给 SDK，实际值仅按原生报告展示。主动压缩发送原生 `/compact`，转接真实 compact boundary，不自行总结上下文。命令目录带说明、参数提示与别名传给客户端，去掉 CLI 标为只用于其终端的命令，并随 `commands_changed` 更新；`/context`、`/usage` 这类本地命令的输出（`local_command_output`）作为一条回复显示。
- 原生持久化开启；恢复前官方 getSessionInfo 验证上下文存在，不存在则明确失败，不用 GUI 历史重建。每轮回传原生保存状态。
- 不改 CLI 或注入代码；已安装可执行文件与官方同版本 Linux 包 SHA256 一致，实际进程 / 环境核对见[原生运行](../../docs/native-runtime.md)。
- `src/native-terminal.ts`：node-pty 直接启动同一官方 CLI，普通 PTY / ANSI 双向传输，不走 SDK、不伪装入口、不提供通用 shell；复用私有提供方进程环境和 Windows SSH 提示词。当前是独立原生控制会话，不恢复图形 session、不导入终端文本到代理历史。每个会话同时只有一个运行或一个终端；终端只占用它所在的会话，其他会话的运行和终端不受影响。读写 CLI 全局状态的操作（账号、原生状态刷新、会话改名 / 删除 / 分叉、升级服务端）仍要等没有终端和运行时进行。
- 终端原始输出仅发所属连接；128 KiB 未确认输出暂停 PTY，低于 32 KiB 恢复，30 秒无回执回收进程。ccdt 在输出写入终端后发送回执；终端输入 / 尺寸 / 回执不创建逐键响应缓存。关闭、断连与服务退出结束进程组，不保存终端画面或授权代码。

当前个人自用，多会话，同一使用者的几台设备可以同时在线，各有各的执行通道。会话记着它所在的设备（`device`），它的运行和终端都在那台设备上执行；任何设备都可以向它发消息、答复审批、停止运行或打开终端，前提是那台设备在线且执行通道就绪。服务端把在线设备的列表（`devices`）推给所有连接。要换到另一台设备上做，用 `session.move` 给出本机的项目目录把它接过来，或用带 `projectPath` 的 `session.fork` 分叉到本机。升级前没有设备信息的会话归第一个使用它的设备。设备标识在登录之后由单独的 `device` 帧给出，登录帧保持各版本都能读的形状。运行和终端合计有上限，默认按“（内存 − 300 MB）÷ 300 MB”取整，至少 1，内存取机器和所在 cgroup 限制中较小的，可用 `PROXY_MAX_RUNS` 指定；在 Linux 上每次开始前另看实际可用内存（`MemAvailable` 加空闲的 swap，与各级 cgroup 的余量及它还允许的 swap 取小），不足 300 MB 就拒绝，CLI 进程的 `oom_score_adj` 设为 500，内存耗尽时先结束它们。运行属于会话所在的设备而不是某条连接：设备断线后运行继续，设备的命令经它固定的本机入口（`devices/<设备>/`，密钥随客户端每次启动更换，断线重连沿用）等待它连回来，离线超过宽限期（默认 5 分钟，`PROXY_GRACE_SECONDS`）才停止。停止或断连不会静默重放；未确认的工具结果标记 unknown。SSH 终止不保证远端子进程全部结束。

浏览器只有控制连接，不注册设备或执行通道。启用 Web 后，它可新建归属稳定「服务端」设备的普通会话，直接在容器工作目录里运行 Claude，不使用 Windows SSH 提示词或执行通道。桌面也可操作这些会话；退出浏览器或关闭 Web 不停止已有模型运行，浏览器终端仍随连接结束。服务端普通会话各有独立目录；项目目录分配与记忆共享沿用主线 `native_roots`；浏览器按服务端登记的项目分组显示各电脑的会话，不在浏览器里管理项目。

## 实现与验证

- 模块：`main.ts` / `config.ts` 读环境并启动；`server.ts` 是连接与命令的唯一入口；`store.ts` 持久化；`claude.ts`（SDK 运行）、`claude-stream.ts`（原生消息转协议事件）、`native-input.ts`（运行中追加输入）、`native-controls.ts`（账号 / 模型 / 额度）、`native-terminal.ts`、`native-account.ts`、`credentials.ts`（API key 与当前使用的凭据）、`login-expiry.ts`（登录到期提醒）、`native-onboarding.ts` 组成原生适配；`tunnel.ts` 管执行通道与 SSH 配置，`forward-command.ts`、`bg-command.ts` 与 `sql-command.ts` 分别是会话里的端口转发、后台服务与数据库查询命令及服务端套接字监听，共用的套接字与脚本在 `session-command.ts`；`sql-query.ts` 给每次查询起一个进程并排队，`sql-process.ts` 是那个进程（只读打开、逐列授权、内存与输出上限），`sql-tables.ts` 是可查的表，新增的表要在那里归类，否则测试不过；`auto-mode.ts` 是写给自动审批的会话电脑与项目目录；`removal-check.ts`、`removal-hook.ts` 在发往设备的命令里查官方会问的删除，`approval-countdown.ts` 照官方终端给这类询问限时；`confinement.ts` 用 Landlock 限制服务启动的 Claude Code 与插件命令；`shared-memory.ts` 让同一项目共用一份记忆：组目录、启动设置里的 `autoMemoryDirectory`、加入时只读归并原有记忆（成组规则在 `store.ts`）；`usage.ts` 收集调用统计，每次请求记在它的会话当时所在的电脑名下，会话之后换了电脑也不改；`simulation.ts` 是离线模拟；`errors.ts` 是可回给客户端的错误。
- `src/landlock-run.py`：在 Landlock 规则集里启动一个程序：列出的路径读写不了，`--open` 放开其中的一部分，`--read-only` 只能读。文件面板的 `sftp-server`、Claude Code 和插件命令都经它运行。
- `src/files.ts`：文件面板的服务端。一条文件连接（首帧 `files.attach`）交给 ssh2 的 SSH 服务端，SFTP 子系统按环境变量 `CC_DESK_TUNNEL_FILES` 接到容器自己的 `sftp-server`（镜像装 `openssh-sftp-server`），或经设备入口的配置运行 `ssh -s device sftp`。Linux 上先用 `landlock-run.py --probe` 试内核的 Landlock，可用时 `sftp-server` 经这个启动器运行，受保护的路径见[部署与安全边界](../../docs/deployment.md)。连接或通道结束时结束子进程。Windows 开发时用 Git for Windows 带的 `sftp-server`（Windows 自带的那个不能接在管道上）。
- `src/server.ts`：认证、请求、连接归属和广播；每类命令一个处理函数，`execute` 只做分发。模拟器在 `src/simulation.ts`。三种场景为聊天、一次 PowerShell 审批、上游错误。PowerShell 仅显示固定 `Get-Location` 和模拟结果，从不创建命令进程。
- `src/message-queue.ts`：按会话保存排队消息和压缩请求，每轮结束后提交一条。停止、失败或服务重启后暂停，恢复后继续。
- `src/usage-limit.ts`：套餐额度用尽的会话，等重置后自动继续（见[原生运行](../../docs/native-runtime.md#额度用尽后自动继续)）。等待、计时、重试都在这里；`server.ts` 只接上“继续”和几处取消。
- `src/store.ts`：Node 24 内置 SQLite / WAL，摘要与原始事件分表、每事件事务落盘，不逐 token 重写整份历史。旧 UTF-8 JSON 一次性事务导入、原文件保留作迁移备份；日后备份以 SQLite 和原生 CLI 存储为准。启动恢复未结束轮次，不重放。
- 状态读取不改变会话的最近使用时间。升级时修正旧的活动时间和用量周期边界，原始事件与调用记录保留。用量周期的起点由重置时间减去周期长度得出，每次读数重算；提前重置（重置时间不变、已用比例骤降）要持续 10 分钟才成立，起点取骤降前最后一次读数。历史读数缺失时，升级前成立的提前重置不能恢复，按重置时间算。
- 每次额度读数按来源（`reply` 回复、`terminal` 终端状态栏、`query` 主动查询）存进 `quota_readings`，没查到的记原因，同一来源没有变化的不重复存；保留期与行数上限同 `api_requests`，不含账号标识。
- 登录只发会话目录，打开会话取最近页且仅订阅当前会话；向上加载完整轮次。1000 事件 / 512 KiB（UTF-8 字节）软预算，单个大轮次不切断；重连小差量按游标补齐，大差量回到最近页。客户端缓存读过的历史：`ready` 带持久的 `historyId`（改写历史的迁移在同一事务里换新），订阅可带最后一条的时间供核对，对不上回最近页并标 `reset`；向上翻页可带 `afterSequence` 只取客户端没有的一段。分页用现有索引寻找轮次，只统计填满当前页所需的正文大小；原生状态刷新不阻挡订阅和翻页，改名、删除、分叉期间仍互斥。
- `src/history-delivery.ts` 交付历史：小页直接发送，大页切成最多 32 Ki UTF-16 code units 的 JSON 文本块，最多 4 块在途，接收端确认一块再补一块。首屏、向前翻页、断线补读沿用完整轮次和原游标；订阅同时捕获未完成输出，客户端收齐后按原顺序衔接后续事件。切换、取消、断连或连续 30 秒未确认会释放该页。
- 历史快照及历史块在控制连接协商成功后使用标准 `permessage-deflate` 压缩，沿用组件默认压缩级别和小消息阈值，消息间不复用压缩上下文。服务端其他事件和控制响应不压缩；不支持扩展的连接仍可读取同样内容。SSH 执行通道仍关闭压缩。历史分批限制主动排队量，不提供独立 TCP 流的隔离，也不限制实时工具结果的大小。
- 分片到达的输出只转发、不落盘：运行在内存里攒着当前这一段（`run.open`），一段结束时记为一条事件；会话元数据在内存里留一份，记一条事件不再读回并校验它。此前逐片落盘的旧库在启动时合并一次（`store.ts` 的 `mergeFragments`），合并前用 `VACUUM INTO` 把整库复制到 `backups/history-<时间>/`，同目录写入 `README.txt`。
- `session.fork` 用 SDK 的 `forkSession` 复制原生会话并复制事件记录，可截到某条用户消息之前。分叉的原生记录在源会话的 Linux 目录里，会话元数据的 `nativeRoot` 指向它。带截取点的分叉分两步：先截到该消息，再截到它的前一条，中间副本随即删除；该消息之前没有内容时新会话不带原生上下文。
- 同时允许多会话，单会话只有一个运行。审批 / 取消可由同一服务下的其他已认证连接操作，终端的按键输入只属于正在显示它的 ccdt 连接；其他连接和定时任务经 `terminal.send` 整条送入消息，只在终端停在空的输入框时写入。断线的在途模拟工具标记未执行；真实执行的“结果未知”语义由 P2 定义，不能套用模拟结论。
- 15 秒 ping，下一次仍未收到 pong 则终止连接。桌面设备最后一条连接明确离开时，立即终止该设备的运行；浏览器连接关闭不终止服务端会话的模型运行。删除原生会话及代理展示记录，不碰 Windows 项目目录。
- 保存内容损坏会明确启动失败，不自动覆盖历史；Docker 部署提供停服一致性备份与覆盖前自动另存的还原，可用于迁移服务器。Claude 登录凭据在数据目录的原生 HOME 里，重建容器后保持。

根目录 `npm test` 覆盖认证、UTF-8、原生事件适配、SSH 配置、流、审批、取消、恢复和持久化；真实 Ubuntu / API 测试需显式启用，协议见[协议模块](../../packages/protocol/README.md)，连接设计见[架构](../../docs/architecture.md)。

VPS 默认端口、脚本能力、TLS 信任、Windows 用户权限和待验证范围见[部署与安全说明](../../docs/deployment.md)。
