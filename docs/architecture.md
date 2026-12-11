# 架构

## 定位

多端开发时，Claude Code 常部署在云服务器或另一台常开的机器上挂长任务，而项目代码、编辑器和调试工具链在 Windows 本机。两端之间反复拷贝项目、维护两套环境是主要负担。本项目把 agent 的运行端与项目的执行端分开：Linux 承载原生 Claude Code，Windows 承载界面、项目和执行工具，由 Claude 直接远程操作 Windows。

边界：

- 个人自用，单个 Linux 服务，多会话；同一使用者的几台 Windows 电脑可以同时在线，每个会话属于它的项目目录所在的那台。不做多租户。
- 只在官方 Agent SDK 与未修改的官方 CLI 之上做胶水层。不改 CLI 本体，不复制官方客户端的私有协议，不伪造地区、身份或客户端特征，不含针对检测的对抗设计。
- 不把付费订阅转换成共享 API。账号登录只走官方 `claude auth`，凭据由 CLI 自己保存。
- 模型上下文与长期记忆属于云端的 Claude Code；客户端只同步展示，不重组上下文。

## 组成

```text
Windows：桌面客户端 + 回环 OpenSSH + PowerShell 7 + 项目
  │ 主动 WSS：认证、对话、审批、设置
  │ 主动 WSS：执行通道的承载连接，其上跑 HTTP/2
  ▼
Linux：代理服务 ── 官方 Agent SDK ── 未修改的 Claude Code ── 模型服务
  │                                   │
  │                        原生 Bash 调用 ssh device-pwsh
  └──── 回环端口，与执行通道逐字节对接 ──┘
                    │
                    ▼
Windows：读写文件 / PowerShell 命令 → 结果回到 Claude → 事件回到界面
```

| 部分 | 采用 | 说明 |
| --- | --- | --- |
| 工程 | Node.js 24 + TypeScript，npm workspaces | 服务端由 Node 直接运行 TypeScript，无构建步骤；两端共享 Zod 契约 |
| 客户端 | Electron + React + Vite | 渲染页无 Node 权限；主进程只管连接、本机组件和少量本机文件 |
| 服务端 | Node.js + ws | 桌面控制与执行通道沿用同一地址；可选 Web 页面和浏览器连接共用现有端口，没有 REST 业务会话接口 |
| 原生集成 | 官方 Agent SDK `query` + 指定的 CLI 可执行文件 | 输入、事件、审批、取消都走官方接口；不解析终端画面，只在往 ccdt 终端送入消息或补压缩前看它是否停在空的输入框 |
| 执行通道 | WSS 上的 HTTP/2 CONNECT + OpenSSH | 每条 SSH 连接是一个标准的 CONNECT 流；认证与加密是 OpenSSH 的，单向结束、重置与流量控制是 HTTP/2 的 |
| 部署 | Docker / Compose | CLI、PTY 与服务同容器；数据在宿主机目录 |

控制通道负责身份、会话、输入输出和审批；执行通道只负责模型发起的 Windows 操作。客户端不直接调用模型，模型请求都发生在 Linux。

可选浏览器入口复用桌面的 React 页面和 `ProxyClient`，直接连接 Linux 服务，不经桌面中继。浏览器只有控制连接，可操作在线设备的已有会话，或新建在容器里执行的普通会话；后者归属稳定的服务端设备，不随浏览器登录身份变化。Web 首次默认关闭，桌面控制开关并持久保存；不增加端口或容器。登录、证书和宿主能力边界见[浏览器访问](server-web.md)。

## 连接建立

```text
客户端 ── 校验证书后的 WSS，首帧携带服务凭据 ──▶ 服务
       ◀── 本次连接专用的通道密钥（tunnel.offer）──
客户端：生成临时 SSH 主机密钥与登录密钥，启动回环 sshd
客户端 ── 登录私钥 + 主机公钥（经 WSS）──▶ 服务
服务：写入私有连接目录，用 ssh -F <配置> device-pwsh 探测
       ── tunnel.ready ──▶ 客户端，界面此时才允许发起任务
Claude Code：原生 Bash ──▶ ssh device-pwsh / device-bash ──▶ PowerShell 7 / Git Bash（脚本走标准输入）
```

`ssh` 连的是服务进程在回环上为这台设备开的端口。客户端启动 sshd 后先开好承载连接，此后每来一条 SSH 连接：

```text
客户端 ── 新的 WSS，校验同一张证书，首帧是连接 ID + 通道密钥（tunnel.carrier）──▶ 服务（每个连接一条）
服务 ⇄ 客户端：这条 WSS 上跑 HTTP/2，客户端一侧是 HTTP/2 服务端
ssh ── TCP ──▶ 服务的回环端口
服务 ── CONNECT 流（RFC 9113 §8.5）──▶ 客户端
客户端 ── TCP ──▶ 本机回环 sshd，此后两个方向都只是 SSH 的字节
```

几个要点：

1. 先建立对服务端的信任，再下发秘密。支持“IP + 固定自签证书指纹”，不强制域名，但没有跳过验证的模式。承载连接与控制连接走同一个地址、做同样的证书校验，通过后才发出通道密钥。
2. 一个连接只有一条承载连接，断了客户端就重连。每条 SSH 连接是其上的一个 HTTP/2 CONNECT 流：数据、单向结束、重置和流量控制都按 HTTP/2 由 Node 自带的 nghttp2 处理，转发不解析 SSH，也不自己设计帧。选型过程见[端口转发与执行通道](research/port-forwarding.md)；更早每条 SSH 连接独占一条 WSS，见[评估记录](research/linux-client-and-tunnel.md)。
3. 通道密钥每个连接随机生成，随连接结束作废。持有它只能成为这个连接的承载连接，或开这个连接的文件面板连接（见下）；SSH 客户端固定校验主机密钥，拿到通道密钥的人完成不了 SSH 握手。
4. 临时私钥不进入会话文本、事件或提示词。提示词只告诉 Claude 主机别名：会话的 `ssh`、`scp`、`sftp` 由服务端放在它 PATH 的最前面，读的是这个会话的 SSH 配置，见[原生运行时](native-runtime.md)。
5. Windows 侧密钥授权的是当前普通用户；sshd 由一个 Job Object 归属，客户端退出时一并结束。
6. 承载连接中断时，其上的 SSH 连接随之中断，如同网线断开；客户端随即重连，下一条命令走新的承载连接，控制连接不受影响。承载连接不再送达数据却没有断开时，各方自己发现：服务端的 `ssh` 每 10 秒询问一次，连续两次没有应答就退出；服务端和客户端对承载连接各每 15 秒发一次 WebSocket ping，连续两次没有应答就放弃它和其上的 SSH 连接。SSH 中断不保证 Windows 上的子进程全部结束；界面只报告实际观察到的结果。
7. 运行属于会话所在的设备，不属于某条连接，也不属于发起它的设备：从另一台在线设备发的消息、审批和停止都作用于会话所在设备上的运行，命令走那台设备的执行通道，各端订阅同一份事件。每台设备在服务端有一个固定的入口（端口和 SSH 配置路径不变，密钥随客户端每次启动更换，断线重连沿用），会话的 SSH 配置指向它：设备断线时 CLI 继续运行，新发起的命令在入口处等设备连回来；设备离线超过宽限期运行才停止。客户端断线后自动重连，从服务端的事件记录补上期间的内容。`ccdt` 的终端也一样：断线后 CLI 在服务端继续，宽限期内连回来接着显示原来那个终端；关掉终端窗口，或在任一端点“接着聊”，才结束。终端被别处接过去或结束后，`ccdt` 保留连接和执行通道待命，电脑不因此离线。

文件面板也走这条路：主进程另开一条到同一地址的 WSS，首帧是连接 ID 与通道密钥（`files.attach`），之后这条 WSS 只承载一条 SSH 连接，客户端在里面开 SFTP。服务端按 SFTP 子系统请求带的环境变量决定接到哪里：容器里的 `sftp-server`（由 Landlock 挡住凭据与密钥，见[部署与安全边界](deployment.md)），或经那台设备的执行通道接到它的 sshd 的 SFTP 子系统。浏览、预览、上传下载、续传都是 SFTP 本身的能力，不另写文件协议；本机的文件由主进程直接读写。

需要在电脑上长驻的后台服务（开发服务器、`watch`、运行数小时的其他 agent）不走单条 `ssh` 命令，而由那台电脑的图形客户端或 `ccdt online` 直接持有：服务端把 `services` 放在每个会话的 PATH 上，经服务端数据目录里的套接字把操作转成控制连接上的 `bg.request` / `bg.answer`（`services wait` 由服务端监听状态快照完成），客户端把全量状态快照以 `bg.offer` 报进 `devices[].bg`。Windows 上由常驻宿主为每个服务建独立的“关闭即结束” Job Object，无控制台窗口；macOS 与 Linux 上每个服务独立进程组，并把 PID 与启动时间写进客户端数据目录，崩溃重启后核对身份再清理孤儿，避免误杀复用的 PID。服务跨 `ssh` 退出、承载连接重连、轮次结束和服务端重启保持运行，随客户端退出一并结束（图形客户端退出前先请用户确认）。

模块细节见 [Linux 服务](../apps/server/README.md) 与 [Windows 客户端](../apps/desktop/README.md)，端口与证书见[部署与安全边界](deployment.md)。

## 关键决定

- **提示词优先。** 原生的 Read / Edit / Bash 实际操作的是 CLI 所在的 Linux。项目不禁用或替换这些工具，而是用 Claude Code 给接入方的标准接口（SDK 的 `systemPrompt.append`、终端的 `--append-system-prompt`）在它自带的系统提示词之后追加一段（`apps/server/src/session-prompt.ts`）：CC Desk Tunnel 怎样把用户的电脑和各个入口连到同一个服务端、这个会话的项目在哪里、怎样经给定的 SSH 配置操作用户的电脑，并提供好用的远程调用方式；命令像是被安全软件直接拦下时，请 Claude 告诉用户去看保护历史记录，不要设法绕过。每个会话都有这一段，服务端自己的会话也能按名字操作在线的电脑。提示词还简要列出会话能做到的几件事（操作其他电脑、用 `services` 在电脑上运行长驻后台服务、经 `ccdt` 进入或新建其他会话、调用其他 agent、定时任务），细节不逐条写进去：构建服务端时，客户端的帮助另存一份 Markdown（`scripts/help-markdown.mjs`，中英两份，各带目录），提示词说明它同样是写给 Claude 的、在哪里，并请它在觉得做不到时先查一查；服务端给每个会话的 Claude Code 设置（对话和终端都一样）加一条只读的权限规则 `Read(//<帮助目录>/**)`，读它不需要审批；它不是工作目录，Claude 不能用编辑工具改它，也不会载入其中的技能和设置。人和 Claude 看到的是同一份帮助。偶尔的 Linux 本地操作被视为可接受的低风险偏差。
- **不做执行 MCP。** Claude 用它已经会的 `ssh`，不需要学习自定义工具；代理也不必维护一套远程执行协议。
- **审批交给原生。** 新会话默认原生自动审批，可切换手动、计划、接受编辑。代理只把 CLI 实际发出的权限请求转给界面，并把用户的决定按官方结构返回，不自建风险判断。唯一的例外：命令经 ssh 发往设备后，官方针对灾难性删除的检查看不到它们，服务端按官方同一份清单补上这道检查（`apps/server/src/removal-check.ts`，经 PreToolUse 钩子让 CLI 询问）；它只会多问一次，从不替用户放行。这类询问和 CLI 自己的删除询问在 auto 与绕过权限下照官方终端限时（`apps/server/src/approval-countdown.ts`）：两分钟无人回答即拒绝并告诉 Claude 改做什么，连续 3 次后直接拒绝，用户发新消息、答复或点“继续等”后重新计数；服务环境设了 `CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT` 则不限时。官方在 SDK 里的 auto 会直接拒绝这类删除，这里照终端的做法先问，因为每个客户端都能答复。
- **上下文只有一个权威。** 每个代理会话绑定一个原生会话 ID，首轮创建、之后恢复。代理的 SQLite 只是界面事件的镜像；原生记录缺失时明确报错，不用界面历史冒充。详见[原生运行与会话存储](native-runtime.md)。
- **运行中追加输入。** 补充消息进入同一个原生进程的输入流，由 Claude Code 决定何时采纳；不另开会话代替。
- **各系统的差别留在设备一侧。** 服务端对每台设备做的事相同；随设备变化的只有各 shell 的主机（`device-pwsh`、`device-bash`、`device-zsh`）在设备上执行的那条命令，和提示词里讲脚本与命令行的两句话；其余的话写成在各系统上都成立的说法。设备报告自己的系统，没有报告的就是 Windows；本机 SSH 服务报告它能用哪些 shell：Windows 上是自带的 PowerShell 7，装了 Git for Windows 时还有 Git Bash，macOS 与 Linux 上是用户自己的 shell。另外两个系统的本机一侧见 [macOS 客户端](macos.md)与 [Linux 客户端](linux.md)。
- **Windows 不留常驻组件。** 随包的 OpenSSH 只在连接期间运行，不安装系统服务，不动用户已有的 SSH 配置。命令执行不弹出控制台窗口，原因与做法见[调研记录](research/windows-shell-windows.md)。
- **执行通道不带第三方隧道程序。** 0.2.9 及更早用 frp 做反向映射，需要客户端带 `frpc.exe`、服务器多开一个端口、每个连接多起一个进程；`frpc.exe` 还经常被安全软件隔离。同类的独立隧道程序都有这些代价，而需要的只是把两条连接的字节对接起来，两端已有的 WebSocket 库足够。

## 取舍原则

项目按“个人自用、可信的高能力模型”设计：先用明确的提示词、简单的流程和成熟的组件解决问题，接受低概率且后果可承受的偏差。公网认证、信道加密、秘密不进版本库这类明确的需求必须满足；除此之外，新增一项防护前要说清具体风险、发生的可能和实现与运维成本。项目不打算演化成多租户隔离、强沙箱或防御模型的框架。

## 参考

- [Claude Code 程序化使用](https://code.claude.com/docs/en/headless)、[Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview)、[SDK 权限接口](https://platform.claude.com/docs/en/agent-sdk/permissions)
- [Claude Code 法律与合规说明](https://code.claude.com/docs/en/legal-and-compliance)
- [frp 的连接池与多路复用](https://gofrp.org/zh-cn/docs/features/common/network/network/)：执行通道“按需建立工作连接”的做法取自它
