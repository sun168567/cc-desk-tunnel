# 部署与安全边界

服务端以 Docker / Compose 部署在 Ubuntu amd64 上，arm64 为实验性支持。安装与日常操作见[部署操作手册](../deploy/README.md)，整体威胁模型见 [SECURITY.md](../SECURITY.md)；本页说明端口、证书、凭据、数据和信任边界。

## 部署选择

官方 CLI、PTY 与代理服务在同一个容器里，通往 Windows 的随机 SSH 端口只在容器回环上，不需要 host 网络、特权容器或 Docker socket。镜像是较完整的 Ubuntu 工具环境，预装 Git、SSH、Node、Python 以及编译、文本、网络工具，保留可写层与持久的工作目录，普通用户可以安装用户级工具。

`deploy/install.sh` 检查 Docker 与 Compose（缺少时只给出安装命令），单独运行时还会从发布页下载并校验最新的程序包；镜像优先拉取 GitHub 上预构建的同版本镜像 `ghcr.io/sun168567/cc-desk-tunnel:X.Y.Z`（x86_64 与 arm64），拉取不到时在服务器上构建；`deploy/manage.sh` 负责初始化、构建、启动、升级、更换证书与凭据、备份恢复和卸载。`npm run package:server` 生成不含秘密、携带同版本 Web 前端构建的源码包；运行镜像不需要 Electron 或 Vite。也可以只用镜像，配合不含构建步骤的 `deploy/compose.yml` 自行管理。镜像不包含桌面安装包，同版本的 Windows 安装包由服务启动后自己下载到数据目录。

Node.js、Claude Code、Agent SDK 均为固定版本（见 `scripts/install-linux.sh` 与 `package-lock.json`），不声称最新或无漏洞。`scripts/install-linux.sh` 与 `scripts/deploy-linux.mjs` 另提供一条普通用户直接运行的开发调试路径，没有进程监督，不用于生产。

## 端口与协议

| 位置 | 默认监听 | 协议 / 用途 | 公网 |
| --- | --- | --- | --- |
| 直连入口 | 宿主 `0.0.0.0:8787` → 容器 8787 | HTTPS `/health`、WSS `/ws`；启用后同端口提供 Web 页面与浏览器连接 | 客户端可访问 |
| nginx 入口 | 通常 `443`，遵循已有配置 | nginx 终止 TLS，HTTP / WebSocket 反代 | 客户端可访问 |
| nginx 上游 | 宿主 `127.0.0.1:8787` → 容器 8787 | HTTP / WS，只允许可信反代 | 不开放 |
| 执行通道入口 | 容器 `127.0.0.1:<随机>` | SSH 到 Windows，经客户端建立的 WSS 转发 | 不开放 |
| Windows sshd / UI bridge | Windows `127.0.0.1:<随机>` | SSH / 本机 nonce + Origin WS | 不开放 |
| 运维 SSH | 遵循 VPS 原有端口，常见 22 | SSH / SFTP 管理 | 管理者可访问 |

`--control-port` 可改，nginx 公网端口由既有服务决定。无需 UDP、Windows 入站规则或公开随机 SSH 端口；暂不支持 IPv6 配置。业务双向控制、`ccdt` 的终端均走 WSS，没有 REST 业务会话 / 配置 / 上传接口。无认证的 `GET /health` 只返回状态、协议版本和适配器类型；`GET /client/installer` 凭服务凭据下载客户端安装包。这两个入口和桌面 `/ws` 不受 Web 开关、域名或子路径设置影响。

Web 首次默认关闭，由桌面设置启用，选择保存在服务端，重启后保持。启用后，在同一端口增加页面、静态资源、登录 / 退出 / 登录状态 HTTP 接口，以及单独的浏览器 WebSocket；未启用或不匹配的 Web 路径返回 404。不新增 Docker 端口映射，也不提供公网明文 HTTP 开关，详见[浏览器访问](server-web.md)。服务端自身只向外访问 GitHub 的发布接口（查询版本、下载程序包与安装包）和升级时的 npm 仓库，可用 `PROXY_RELEASE_REPO='none'` 关闭。

服务器防火墙放行了全部端口时，执行通道的 SSH 端口依然无法从外部访问，本项目对外的仍只有控制端口，安全取决于服务凭据；但这会把服务器上的其他服务（例如它自己的 SSH）暴露出去，建议只放行需要的端口。

容器内反代模式监听 `0.0.0.0` 供 Docker bridge 接入；宿主仅回环发布。不要将不可信容器加入同一网络或单独公开上游。Docker 端口发布与 UFW 常规 INPUT 的关系需核对，公网来源限制优先在云安全组 / Docker 防火墙策略实施。

## TLS 与凭据

- 无域名默认自签控制证书（RSA3072 / SHA256，365 天）；Windows 精确固定整张叶证书 SHA256 后才发送 token。这一路径不额外验证有效期 / 域名；初次指纹从可信 SSH 或独立可信渠道取得，不自动信任网络返回的指纹。`renew` 更换后客户端更新指纹。
- 指定真实证书 / 域名时，初始化检查私钥配对、证书到期和主机名；私有复制进数据目录。客户端指纹留空时启用 CA、有效期、主机名校验。没有无需验证的 TLS 模式。证书续期用 `certificate` 命令，不重建镜像。
- Web 的域名证书也可在桌面设置中导入：按 SNI 为指定域名选择证书，IP / 无 SNI 连接和健康检查继续使用原默认证书。只保存当前 `web/cert.pem`、`web/key.pem`，权限为 0600；恢复默认删除这两个文件，不重新生成默认证书。按同一域名连接的桌面也会收到导入证书，应相应调整固定指纹或改用 CA 校验。
- nginx 负责公网 TLS 时使用已有真实证书 / ACME；代理不需要公网私钥。示例传递 WebSocket Upgrade / Connection，保持长连接超时；不自动改现有 nginx 或签发 / 续期证书。
- 执行通道没有独立的 TLS 身份：它是客户端到同一个服务地址的另一些 WSS 连接，证书校验与控制连接相同。每次连接随机生成通道密钥，经已验证的控制连接下发；带着错误密钥来的连接与错误的服务凭据一样计入登录限速。每条通道只对应服务端回环上的一条 SSH 连接。
- 代理 token 为随机 32 字节单用户共享秘密，不是模型账号凭据。桌面 WSS 首帧认证后才读取历史 / 管理会话；同一来源地址连续 5 次凭据错误后需等待（1 分钟起逐次翻倍，最长 1 小时），未认证连接有数量上限并在 5 秒后关闭，失败记入日志；nginx 模式须按示例传递 `X-Real-IP`，否则所有客户端共用一个计数。`manage.sh token` 更换凭据。没有多用户隔离或凭据自动轮换，限速也不是完整的抗拒绝服务方案。
- Web 使用同一服务凭据登录，可额外开启验证器两步验证（TOTP）。它只保护浏览器登录和敏感操作，不改变桌面凭据认证，不能降低服务凭据泄漏后的控制权限。浏览器使用 `HttpOnly`、`Secure`、`SameSite=Strict` Cookie，默认无操作 2 小时退出，30 天后必须重新登录。直接 TLS 部署前增加反代时，只在明确开启信任并填写代理来源 IP 后，Web 才采用该来源传来的 `X-Real-IP`；现有 nginx 部署模式保持原行为。
- Windows 每连接生成 SSH identity / host key；Linux 固定 SSH host key、禁止 agent forwarding，Windows 关闭密码认证 / TCP forwarding / 隧道。私钥仅保存在临时连接目录，提示词提供 SSH config 路径，不放私钥。

## 生命周期与数据

Compose `unless-stopped`、`tini -g`、30 秒正常停止、日志上限 3 × 10MB；强杀由 Docker 回收容器全部进程。正常代理退出 / 断连仍负责临时隧道与终端回收，服务启动删除失效连接目录。健康检查不调用模型，不代表提供方 / Windows 在线；unhealthy 不自动触发 Docker 重启。

`--data` 默认 root 初始化为 `/srv/cc-desk-tunnel`，持久化原生 home、代理 state / SQLite / WAL、workspace、配置和证书。目录 0700、秘密文件 0600；容器 uid 1000 可写数据，程序与官方运行时由 root 拥有。备份停止服务保持一致，排除临时 SSH identity，结束恢复原运行状态。还原先确认、先把现有数据另存，再整体替换，保留本机的入口与证书；卸载保留数据与镜像，不卸宿主 Docker，不自动删除上下文。升级先取得新镜像再替换容器，失败时旧容器照常运行；数据迁移在新程序启动时执行，回退要用升级前的备份，换回旧镜像不能保证读得了迁移后的数据。

Web 设置、稳定的服务端设备标识、浏览器会话和 TOTP 密钥存在同一 SQLite 数据库；浏览器会话秘密只存哈希，TOTP 密钥和备份仍应按秘密保存。更换服务凭据并重启服务后，已有浏览器登录失效。

## 信任边界

- VPS 持有连接期 Windows 私钥，权限是当前 Windows 用户；Windows 上的沙箱只是默认，`-full` 主机就在沙箱外执行，VPS 被攻陷可绕过 Claude 审批直接 SSH。只开回环 / 使用 TLS 不能消除这层授权。
- 官方 auto 默认启用，人工入口只转接原生请求，无额外 AI 审批器。服务端在 Claude Code 的 `autoMode` 设置里写明项目在哪台电脑的哪个目录，当作工作目录，并加一条规则：改那台电脑上项目以外的东西要用户明确要求（`apps/server/src/auto-mode.ts`）。其他设备按内置规则对待任何 SSH 主机的方式判断。这是逐条判断。
- Windows 设备的 sshd 用强制命令把每条命令交给 `sandbox-run.mjs`（`apps/desktop/electron/`）：电脑支持 MXC 时在 AppContainer 里运行，只能改会话的项目、临时目录和包管理器缓存。会话的 SSH 配置给本机主机加上 `SetEnv CC_DESK_TUNNEL_PROJECT=<项目>`；`-full` 主机再加 `CC_DESK_TUNNEL_SCOPE=full`，在沙箱外执行（`apps/server/src/tunnel.ts`）。Git Bash 总在沙箱外。模式（项目内可写 / 只读 / 完全访问）存在客户端的电脑设置里，只能在那台电脑上改。见[安全说明](../SECURITY.md#各方能做什么)。
- 浏览器可操作在线设备的已有会话，也可新建直接在容器内执行的普通会话，这类会话里的 Claude 同样能经 `devices` 按名字操作在线的电脑；浏览器没有执行通道，不成为一台新设备。服务端会话中的 Claude 与服务使用同一 Linux 用户。
- 内核支持 Landlock 时，服务启动的每个 Claude Code（会话、终端、账号查询）和插件的每条命令都经 `landlock-run.py` 运行（`apps/server/src/confinement.ts`）：数据目录只开放 `native`、`session-ssh`、`devices`、`terminals`、`plugins`、`plugin-data`，其余（数据库、各连接的临时密钥、客户端安装包、之后新建的条目）都读不到、改不了；服务启动用的环境文件、证书和提供方设置读不到；`/data/program` 只读。所以它们拿不到服务凭据，改不了下次启动的程序或发给客户端的安装包。提供方设置由服务读出后交给 CLI。它们仍读得到 `~/.claude` 里 CLI 自己的登录凭据和设置、`devices` 里到各设备的 SSH 密钥。内核不支持时照常运行，服务日志提示没有这层保护。
- 文件面板看到的服务端文件由容器里的 `sftp-server` 提供，与服务同一 Linux 用户。内核支持 Landlock 时，它在一个 Landlock 规则集里运行：读不到、改不了 CLI 的登录凭据与设置、`~/.ssh`、服务的配置与数据库、证书和各连接的临时密钥（数据目录里除 `native`、`home`、`workspace` 之外的一切），也读不到 `/proc`；其余文件不受限制。内核不支持时功能不变，面板提示这些文件没有受保护。会话里的 Claude 按上一条受限，比文件面板宽：CLI 的登录凭据与设置、`~/.ssh` 它仍读得到。
- 原生上下文由 Linux Claude 管理，代理 SQLite 是展示镜像。账号 / API 配置、历史及备份可能包含秘密和代码，无磁盘层加密，宿主 root / Docker 管理者可读。
- Windows 项目不整库搬运，但读出的片段 / 工具结果经过 VPS 与模型提供方，不是 Windows 到模型的端到端加密。原生 CLI 账号与上下文规则不由代理重写。
- Windows 上的 sshd 随客户端连接回收，无常驻服务；异常强杀的临时文件残留仍是已知问题。停止任务不能承诺撤销已经发生的 SSH 副作用。
- 项目不对账号状态或订阅使用授权作承诺。

## 尚未覆盖

- 公网证书的自动续期；部署默认证书到期前需用 `manage.sh certificate` 或 `renew` 更换，导入的域名证书在桌面重新导入，或交由反向代理管理续期。
- 长任务与高负载下的容量。小内存主机只验证过个人串行使用。
- 迁移到新服务器时，需重新核对架构、云防火墙、域名与证书。
