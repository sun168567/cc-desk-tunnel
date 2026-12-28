# 终端客户端 `ccdt`

`ccdt` 在你自己的终端里打开服务端上的原版 Claude Code：界面、快捷键和斜杠命令与本地的 `claude` 一样，Claude 的命令经执行通道在这台电脑上运行，与图形客户端相同。它和图形客户端共用会话：终端里接着图形客户端的对话，终端里聊的内容也记入会话。

它是独立的程序，不需要安装或打开图形客户端；两者装在同一台电脑上时，服务端把它们当作同一台设备。图形客户端在各个系统上都自带 `ccdt`，见[安装](#安装)。设计与取舍见[设计记录](research/standalone-cli.md)。

## 安装

**装了 Windows 图形客户端就已经有 `ccdt`**：安装时它被加入当前用户的 PATH，新开的终端窗口里直接运行 `ccdt` 即可。它和单独安装的 `ccdt` 相同（同一个程序和 Node），只是 PowerShell 和 OpenSSH 用图形客户端安装包里的；它随图形客户端升级和卸载。

只用终端，或在 macOS、Linux 上，用一行命令单独安装，只为当前用户安装，不需要管理员权限：

```powershell
# Windows，在 PowerShell 里运行：装到 %LOCALAPPDATA%\Programs\ccdt，并加入当前用户的 PATH
irm https://github.com/sun168567/cc-desk-tunnel/releases/latest/download/install-ccdt.ps1 | iex
```

```bash
# macOS、Linux：装到 ~/.local/share/ccdt，命令为 ~/.local/bin/ccdt
curl -fsSL https://github.com/sun168567/cc-desk-tunnel/releases/latest/download/install-ccdt.sh | sh
```

脚本从发布页下载这个系统的包，按发布页的 `SHA256SUMS` 校验后，运行包里的安装脚本。Windows 上运行命令的窗口装完就能用 `ccdt`；macOS、Linux 上 `~/.local/bin` 不在 PATH 里时，安装脚本把它写进 shell 的配置文件（zsh 为 `~/.zshrc`，bash 为 `~/.bashrc`，macOS 的 bash 为 `~/.bash_profile`，其他为 `~/.profile`），新开的终端窗口就能用。

安全软件把这一行命令判为可疑脚本时，可以先把脚本下载下来看过再运行，或按下面的[手动安装](#手动安装)，见[杀毒软件与 SmartScreen](troubleshooting.md#杀毒软件与-smartscreen)。

安装与服务端**同一版本**的 `ccdt` 可以使用该版本的全部功能。脚本默认装最新的正式版；服务端是别的版本时，先指定版本再运行，例如：

```powershell
$env:CCDT_VERSION = '0.3.9'; irm https://github.com/sun168567/cc-desk-tunnel/releases/latest/download/install-ccdt.ps1 | iex
```

```bash
curl -fsSL https://github.com/sun168567/cc-desk-tunnel/releases/latest/download/install-ccdt.sh | CCDT_VERSION=0.3.9 sh
```

两端协议不兼容时，`ccdt` 会在连接时提示是否换成服务端的版本。设置 `CCDT_DOWNLOAD_ONLY=1` 时，脚本只把校验过的包解压到当前目录，不安装。

### 手动安装

从[发布页](https://github.com/sun168567/cc-desk-tunnel/releases/latest)下载与服务端**相同版本**的包：

| 系统 | 文件 |
| --- | --- |
| Windows x64 | `ccdt-<版本>-windows-x64.zip` |
| macOS Apple 芯片 / Intel | `ccdt-<版本>-mac-arm64.tar.gz` / `ccdt-<版本>-mac-x64.tar.gz` |
| Linux x64 / arm64 | `ccdt-<版本>-linux-x64.tar.gz` / `ccdt-<版本>-linux-arm64.tar.gz` |

解压后在 `ccdt` 文件夹里运行安装脚本，只为当前用户安装，不需要管理员权限：

```powershell
# Windows：装到 %LOCALAPPDATA%\Programs\ccdt，并加入当前用户的 PATH
powershell -ExecutionPolicy Bypass -File install.ps1
```

```bash
# macOS、Linux：装到 ~/.local/share/ccdt，命令为 ~/.local/bin/ccdt
./install.sh
```

装好后打开一个新的终端窗口。Windows 上在 PowerShell、cmd 和 Git Bash 里都可以直接运行 `ccdt`。不安装也可以直接运行包里的 `ccdt.cmd`（Windows；Git Bash 里是同一目录下的 `ccdt`）或 `bin/ccdt`。包里自带运行所需的一切：Node.js，Windows 上还有与图形客户端安装包相同的 PowerShell 7 和 OpenSSH，所以 Windows 的包有一百多 MB。

**升级**：运行 `ccdt upgrade`，见下面的[升级](#升级)。0.3.8 及更早的 `ccdt` 没有这个命令：下载新版本的包，再运行一次安装脚本。

**装了图形客户端就不用另装**：Windows 安装时把自带的 `ccdt` 加入当前用户的 PATH；macOS、Linux 上图形客户端启动时把 `~/.local/bin/ccdt` 链接到自带的那份，PATH 的处理与安装脚本相同。macOS 要先把应用拖进“应用程序”再打开，见 [macOS 客户端](macos.md#终端客户端-ccdt)。

两者都装时以图形客户端自带的为准：Windows 安装器把它排在 PATH 中单独安装的前面，macOS、Linux 上 `~/.local/bin/ccdt` 指向它。单独安装的那份留在原处；再运行它的安装脚本只更新文件，不会把命令改回去。

**卸载**：图形客户端自带的随图形客户端卸载：Windows 上 PATH 里的那一项一并去掉；macOS、Linux 上留下的 `~/.local/bin/ccdt` 链接失效，删掉即可。单独安装的，删除安装目录（Windows 还要从用户 PATH 去掉它；macOS、Linux 还有 `~/.local/bin/ccdt`，以及 shell 配置文件里标着 `# ccdt` 的那一行，如果安装时加过）。设置与保存的登录在 `%APPDATA%\ccdt`（Windows）、`~/Library/Application Support/ccdt`（macOS）或 `~/.config/ccdt`（Linux）。设置里有这台电脑的设备 ID（装有图形客户端时用它的）：删掉设置再登录，服务端会把它当作另一台电脑，原来在这台电脑上的会话要在图形客户端里接到本机才能继续用。升级或重新安装不会动设置。

## 登录

```bash
ccdt login
```

用方向键在图形客户端保存的服务端里选一个（按它的连接名列出，已登录的会标出），地址和证书指纹取自它的设置，只需要输入服务凭据（与图形客户端填的相同，输入时不显示）。最后一项“输入其他地址…”用来登录图形客户端没有保存的服务端；也可以直接写上地址：`ccdt login wss://<服务器>:8787/ws --fingerprint <证书指纹>`。还没有登录过任何服务端时，直接运行 `ccdt` 也会先进入登录。

凭据按系统的方式保存：Windows 的 DPAPI、macOS 的钥匙串、Linux 的 Secret Service（GNOME Keyring、KWallet）。没有这些，或者它们用不了时（例如通过 SSH 登录、没有图形界面的 Linux 服务器，或 SSH 会话里锁着的钥匙串），存进只有当前账户能读的设置文件，登录时会说明。不想保存时加 `--no-save`，之后用 `CCDT_TOKEN` 环境变量提供。

### 多个服务端

可以登录几个服务端，凭据各自保存；登录新的不会替换已有的。不指定时，`ccdt` 连接**上一次连接的**服务端，连接时会显示它的名字（图形客户端里的连接名，没有时是主机名）。从服务端经执行通道在这台电脑上运行的命令带有环境变量 `CC_DESK_TUNNEL_SERVICE`：`ccdt` 默认跟随它，且不改写用户的“当前服务端”（`--server`、`-s` 仍然优先）；没有登录那个服务端时会直接报错，需要用 `--server` 指定。

服务端在图形客户端的“设置 › 设备名称”里起了名、选了颜色和图标时，`ccdt` 打开会话的那一行以它的颜色和图标开头，终端窗口或标签页的标题前面带上它的名字（Claude Code 设置的标题照常显示在后面），几个服务端的终端开在一起也分得清。

| 命令 | 作用 |
| --- | --- |
| `ccdt -s`，如 `ccdt -s -r` | 先用方向键选服务端，再做后面的事；选中的成为之后默认连接的 |
| `ccdt --server <名称>` | 直接指定服务端，供脚本使用：连接名、主机名或地址，写出能区分的一段即可，如 `--server tokyo` |
| `ccdt server` | 列出已登录的服务端和上次使用的时间，选一个作为默认连接的；最后一项是登录新的服务端 |
| `ccdt logout` | 退出一个服务端，登录了几个时先选；其他的不受影响 |

## 使用

在项目目录里运行：

| 命令 | 作用 |
| --- | --- |
| `ccdt` | 接着这个项目最近的会话，没有就新建（像 `claude -c`） |
| `ccdt -r` | 从这个项目的会话里选一个，方向键选择（像 `claude -r`）；加 `--all` 从全部会话里选 |
| `ccdt new [标题]` | 新建会话 |
| `ccdt sessions [--all] [--json]` | 列出这个项目的会话，或全部会话 |
| `ccdt online` | 不开终端，让这台电脑保持在线（见[保持在线](#保持在线)） |
| `ccdt forward` | 端口转发：列出、添加、删除、开关（见[端口转发](#端口转发)） |
| `ccdt mcp` | 管理这台电脑的本机 MCP 服务（见[本机 MCP](#本机-mcp)） |
| `ccdt memory` | 当前项目的记忆：单独一份还是与哪些项目共用，关联与取消（见[项目的记忆](#项目的记忆)） |
| `ccdt devices` | 你的各台电脑：名字、主机名、是否在线，给电脑起名（见[电脑的名字](#电脑的名字)） |
| `ccdt -p "任务"` 等 | 供程序和其他 agent 派发任务、跟进、审批（见[供程序和其他 agent 使用](#供程序和其他-agent-使用)） |
| `ccdt acp` | 作为 ACP agent 运行，供 Zed、JetBrains、acpx 等接入（见 [ACP](#acp)） |
| `ccdt usage [--here]` | 订阅额度的已用比例、重置时间与调用统计；`--here` 只统计这台电脑 |
| `ccdt account` | Claude 账号：当前用订阅还是 API key，在终端里用方向键切换、添加、更换或删除（见 [Claude 账号](#claude-账号)） |
| `ccdt config` | 查看和修改设置，方向键选择（见[设置](#设置)） |
| `ccdt config 名称 [值]` | 查看或修改一项，供脚本使用 |
| `ccdt upgrade [--yes] [--force]` | 升级服务端，再把 `ccdt` 换成与服务端相同的版本（见[升级](#升级)） |
| `ccdt upgrade --check` | 只检查有没有新版本 |
| `ccdt server` | 选择默认连接的服务端（见[多个服务端](#多个服务端)） |
| `ccdt --help` · `ccdt --version` | 全部命令 · 版本 |

“这个项目”指当前目录：与图形客户端里项目文件夹相同的路径。在一个目录里开会话会把它登记为项目，图形客户端里随即出现。进入 Claude Code 之前，`ccdt` 先显示一行项目和会话名，项目有名称时一并显示；不属于项目的普通会话显示它的文件夹。Claude Code 界面顶部显示的是服务端为这个项目建的工作目录（`/data/state/native/<编号>`），这是正常的：项目文件仍在你的电脑上，Claude 经执行通道在那里读写和执行。

## Claude 账号

服务端上的 Claude Code 可以用订阅登录，也可以用 Anthropic 的 API key（按用量计费）；两者可以同时保存，“当前使用”的那个对之后开始的对话和终端生效，正在运行的那一次不受影响。与图形客户端“设置 → 账号与额度”里的是同一份。

| 命令 | 作用 |
| --- | --- |
| `ccdt account` | 显示当前使用哪一个、订阅是否登录、API key 的末 4 位；在终端里接着用方向键选择切换、添加或更换、删除 |
| `ccdt account --json` | 同上，输出 JSON：`use`、`subscription`、`api_key.hint` |
| `ccdt account api-key` | 添加或更换 API key（输入时不显示；不在终端里时从标准输入读），保存后改用它 |
| `ccdt account api-key remove` | 删除服务端保存的 API key，改回订阅；在终端里会先确认。不会在 Claude Console 里吊销它 |
| `ccdt account use subscription\|api-key` | 切换，不退出任何一方 |

订阅的登录与退出在图形客户端的账号页里做，或在 `ccdt` 打开的 Claude Code 里用 `/login`。用 API key 时终端里不会再问“是否使用这个 API key”。

## 窗口与连接

和本地的 `claude` 一样：窗口开着它就一直运行，适合让它长时间无人值守地做事；退出 Claude Code（`/exit`）或关掉窗口，就结束这个终端，对话留在会话里，下次运行 `ccdt` 接着聊。

`ccdt` 同时是 Claude 回到这台电脑执行命令的通道，所以关掉窗口后不能让它在后台继续；要让这台电脑一直在线，用 [`ccdt online`](#保持在线)。断网不会结束它：`ccdt` 自动重连，服务端在宽限期内（与图形客户端的运行相同，默认 5 分钟）保留终端，连回来后画出原来的屏幕接着用。除了打开[本地输入框](#本地输入框)的 `Ctrl+]` 和粘贴本机剪贴板图片的 `Ctrl+V` / `Alt+V`（剪贴板无图片时原样交给 Claude Code），`ccdt` 不占其他快捷键。

### 粘贴剪贴板图片

在 `ccdt` 终端里（无论是否打开本地输入框），按 `Ctrl+V` 或 `Alt+V`（Windows Terminal 默认会截获 `Ctrl+V`，此时用 `Alt+V`，与原生 Claude Code 一致）：

- 本机剪贴板里有截图（或 Windows / macOS 下复制的图片文件；支持 PNG、JPEG、GIF、WebP，单张不超过 20 MB）时，`ccdt` 会把截图保存到本机配置目录下的 `pasted/` 中（7 天后自动清理），并把带引号的本机路径写入当前输入（跨电脑会话会注明这台电脑的名字），由服务端上的 Claude 经执行通道读取；
- 剪贴板里没有图片时，输入框收起状态会把原始按键原样传给 Claude Code，不影响原有文本粘贴。
- Linux 下读取剪贴板图片数据，需安装 `wl-paste`（Wayland）或 `xclip`（X11）；Windows 与 macOS 使用系统自带能力，无需额外依赖。

终端开着时，图形客户端和浏览器的会话列表显示终端状态。点输入框上方的“CLI”可以查看终端开在哪台电脑、在做什么。在那里的输入框写的消息发到这个终端里，和在终端里输入一样：一行按输入送入，多行或很长的按粘贴送入，Claude 正在做时由 Claude Code 自己排队；终端在等你确认时不能从那里发，要在终端里处理。在“CLI”菜单里选“接着聊”并确认，就关闭那边的终端，回到应用里继续。`ccdt sessions` 和 `ccdt -r` 也标出正在别处使用的会话和所在的电脑。会话正在图形客户端里运行时，`ccdt` 提示等这一轮结束后再打开。

会话被别处接过去时（在另一个窗口里用 `ccdt` 打开，或在客户端里点了“接着聊”），原来的 `ccdt` 不退出，停在待命：显示会话转到了哪里，保持登录；这台电脑没开图形客户端或 `ccdt online` 时，执行通道仍由它提供，Claude 在别处接着做时，命令照样能回到这台电脑。待命时按回车重新打开这个会话，把它接回来；按 `s` 选别的会话，按 `q` 退出。由图形客户端拉起的窗口也是这样。断网期间终端在别处被关掉的，`ccdt` 连回来后同样进入待命，不会再开一个终端把会话占回去。

### 本地输入框

服务端离得远时，在 Claude Code 里每打一个字都要等一次往返，中文输入尤其明显。按 `Ctrl+]` 在终端底部打开 `ccdt` 自己的输入框：

```text
  回复 1 第 23 行：Claude 正在输出，上方照常滚动。
  ⏸ manual mode on · ? for shortcuts
 ccdt 输入框 · Enter 发送 · Ctrl+] 收起 · Alt+Enter 或 Ctrl+J 换行 · Esc 清空
> 请把登录页的测试补上
  第二行
```

- 字在本机编辑，不逐键等网络；中文、emoji 按显示宽度排版；终端的光标停在草稿的光标处，供输入法放候选窗。可用退格、左右、Home/End、`Ctrl+A/E/U/K/W`；`Alt+Enter` 或 `Ctrl+J` 换行，粘贴的多行原样放进来。草稿最多显示 3 行，更长时在框内滚动。
- `Enter` 整条发出，和图形客户端的输入框一样经服务端送进 Claude Code（按粘贴送入再回车）；输入框留着，接着写下一条。Claude Code 在等确认、开着菜单或它自己的输入框里已有内容时不发，草稿留着，提示行写明原因。
- `Esc` 清空草稿，草稿空着时再按收起；`Ctrl+]` 收起，草稿留到下次打开（本次运行内）。
- 输入框打开时，按键都进输入框。要操作 Claude Code 自己的界面（确认审批、按 `Esc` 打断、用 `@` 和 `/` 的补全），先收起。
- 打开期间 Claude Code 在上方照常输出、滚动，它的终端相应少几行；鼠标滚轮等仍交给它。终端窗口太矮（放不下输入框和 5 行）时自动收起。

设置（`ccdt config`，都存在本机）：

| 设置 | 取值 | 说明 |
| --- | --- | --- |
| `ccdt.compose` 打开键 | `ctrl+]`（默认）、`f2`、`off` | 选中的键由 `ccdt` 留用，不再交给 Claude Code；`off` 不用输入框，按键全部交给 Claude Code。本次不用：`ccdt --no-compose` |
| `ccdt.composeOpen` 启动时打开 | `off`（默认）、`on` | 打开会话的终端时就带着输入框，Claude Code 的终端从一开始就少那几行；之后仍用打开键收起和再打开。只这一次：`ccdt --compose` |

`Ctrl+]` 在 Claude Code 里本身是一个快捷键（重新打开本会话最近的 artifact；按 2.1.321 的默认按键表），用它作打开键时这个快捷键在 `ccdt` 里按不到。`F2` 不在 Claude Code 的默认按键表里；它在 Windows 的终端层上能原样到达 `ccdt`（实测），其他终端是否把 `F2` 留给自己没有逐一核对。

已知限制：打开和收起时 Claude Code 要按新的行数重画，之间的一次往返里可能短暂错位；打开期间上方用的是终端的滚动区域，滚出顶部的行是否进终端的回看取决于终端（xterm.js 做的终端，如 VS Code 的，会放进去；其他终端没有逐一核对）；Claude Code 若自己设滚动区域（它有一个默认关着的实验性绘制方式会这样做），两者会冲突。

## 保持在线

`ccdt online` 不开终端，只让这台电脑在线：登录服务端、启动本机的 SSH 服务和执行通道，然后一直等着，断线自动重连（间隔逐渐拉长，最长一分钟），按 Ctrl+C 结束。它在线期间，你的会话（图形客户端、浏览器或别处的 `ccdt` 里的）都能让 Claude 在这台电脑上执行命令，与图形客户端开着时相同；凭据被拒或协议不兼容时它会退出。

同一台电脑对同一服务端只用一条执行通道，图形客户端优先，其次 `ccdt online`：它们连着时，在这台电脑上打开 `ccdt` 会话不再自己启动 SSH 服务，直接用它们的通道，所以进入得更快；图形客户端开着时 `ccdt online` 也只登录不开通道，它自己还持有后台服务时除外。持有通道的一方中途退出了，其余的在几秒内自动换成自己的通道，Claude Code 照常运行。

图形客户端没开时，Claude 用 `services` 命令交给这台电脑的后台服务（开发服务器、watch 等）由 `ccdt online` 持有，按 Ctrl+C 退出时一并结束。只开着 `ccdt` 终端时不能启动后台服务。

适合没有图形界面的服务器：登录一次后让它在后台运行。

```bash
# Linux、macOS：放到后台，输出写进日志
nohup ccdt online >> ~/ccdt-online.log 2>&1 &
```

```ini
# Linux：开机即在线，用 systemd 的用户服务，写到 ~/.config/systemd/user/ccdt-online.service
[Unit]
Description=ccdt online
After=network-online.target

[Service]
ExecStart=%h/.local/bin/ccdt online
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```

然后运行 `systemctl --user enable --now ccdt-online`；要在没有登录时也运行，再执行一次 `loginctl enable-linger`。凭据存在系统钥匙串里的电脑，后台服务可能读不到它；没有图形界面的服务器上凭据本来就存在设置文件里，不受影响。

```powershell
# Windows：不留窗口地运行，注销前一直在线
Start-Process ccdt -ArgumentList online -WindowStyle Hidden
```

## 端口转发

让服务器上的程序（包括 Claude）经服务器回环上的端口，访问这台电脑能到达的地址，比如本机的开发服务器或局域网里的数据库。规则保存在这台电脑，与图形客户端设置里的“端口转发”是同一份，按服务端分开；由持有执行通道的程序（图形客户端或 `ccdt online`）登记，随它启停。总开关默认关闭。

```bash
ccdt forward                                  # 列出规则和总开关
ccdt forward add 8080 127.0.0.1:3000 web      # 服务器 127.0.0.1:8080 → 本机 127.0.0.1:3000
ccdt forward on                               # 打开；off 关闭
ccdt forward remove web                       # 按名称或端口删除
```

添加和打开要在终端里由人确认，从脚本或经 ssh 调用会被拒绝。Claude 要转发时在服务器上运行 `forward`，由用户在图形客户端的弹窗里同意，见帮助里的“端口转发”。

## 本机 MCP

管理这台电脑上的本机 MCP 服务，配置文件与图形客户端共用同一份（`mcp.json`，一台电脑一份，每项记着给哪些服务端用）。修改后，运行中的图形客户端或 `ccdt online` 会通过文件监视即时重载并上报给服务端，无需重启。

新加的只给当前服务端用：经服务端在这台电脑上运行时是那个服务端（环境变量 `CC_DESK_TUNNEL_SERVICE`），否则是 `ccdt` 当前的服务端。`enable` / `disable` 同样只作用于当前服务端。加 `--server <名称>` 可指定服务端（与顶层 `--server` 同一套匹配，`list`、`get` 也按该服务端显示开关状态，`ccdt --server x mcp …` 与 `ccdt mcp … --server x` 效果相同）；加 `--all-services` 则作用于所有服务端（不能与 `--server` 同时使用）。没有 `services` 的旧条目对所有服务端开放。命令写法照 `claude mcp`，不要求交互式终端，Claude 可经 SSH 直接在设备上代用户配置。

```bash
ccdt mcp                                                           # 列出已配置的本机 MCP（运行中一并显示状态，密钥已打码）
ccdt mcp list --json                                               # 以 JSON 列出（环境变量、请求头与 URL 密钥均打码）
ccdt mcp list --server tokyo                                       # 按指定服务端查看开关状态
ccdt mcp get playwright [--json]                                   # 查看一项配置与实时状态
ccdt mcp add playwright -- npx -y @playwright/mcp@latest           # 添加 stdio MCP（-- 后为命令与参数）
ccdt mcp add -e DISPLAY=:0 --cwd /work demo -- node server.js      # 带环境变量与工作目录
ccdt mcp add -t http -H "Authorization: Bearer ${TOKEN}" figma http://127.0.0.1:3845/mcp
ccdt mcp add-json demo '{"type":"http","url":"http://127.0.0.1:3845/mcp"}'
ccdt mcp add --server tokyo figma http://127.0.0.1:3845/mcp        # 指定给某个服务端用
ccdt mcp add --all-services figma http://127.0.0.1:3845/mcp        # 给所有服务端用
ccdt mcp disable playwright                                        # 在当前服务端停用；enable 重新启用
ccdt mcp disable --all-services playwright                         # 在所有服务端停用
ccdt mcp remove playwright                                         # 删除（别名 rm）
```

名称仅允许 ASCII 字母、数字、`-` 和单个 `_`（以字母或数字开头，最长 48 字符，禁止连续 `__`），每台电脑最多 32 个；`${VAR}` 与 `${VAR:-default}` 占位符原样保存，仅在启动上游时于本机展开。

## 项目的记忆

同一个项目在几台电脑上可以共用一份自动记忆：Git `origin` 地址相同的自动共用，也可以手动关联（规则见[设计记录](research/shared-memory.md)）。图形客户端在项目菜单的“记忆…”里管理，`ccdt` 里是：

```bash
ccdt memory                                   # 当前文件夹所在项目：仓库地址、单独一份还是与哪些项目共用（及原因）、索引是否过长
ccdt memory --json                            # 同上，JSON；不在项目里时 project 为 null
ccdt memory link laptop:/home/me/app          # 把当前项目关联到另一个项目的记忆
ccdt memory link                              # 不写项目时在终端里从列表选
ccdt memory unlink                            # 取消：改用自己的一份（当时共用记忆的副本），以后不再按地址自动共用
ccdt memory use laptop:/home/me/app --session 1a2b3c4d   # 让一个会话用别的项目的记忆
ccdt memory use default --session 1a2b3c4d    # 恢复默认
```

项目可以写路径（任何电脑的绝对路径，或本机相对当前文件夹的路径）、项目名，或“电脑名:路径”；对得上不止一个项目时列出候选，不替你选。会话按 ID 或开头几位指定，与 `ccdt status` 等相同。改动从下一次运行起生效。

## 电脑的名字

电脑默认用它的主机名。起一个好认的名字后，各个窗口、`ccdt` 和 Claude 都用它，主机名显示在旁边。图形客户端在侧栏电脑的菜单和“设置 → 设备名称”里改，`ccdt` 里是：

```bash
ccdt devices                                  # 各台电脑：名字、主机名（起了名时）、是否在线、Claude 连接用的主机名
ccdt devices --json                           # 同上，JSON
ccdt devices rename device-laptop-7q2 书房笔记本   # 起名
ccdt devices rename 书房笔记本                # 不写名字：恢复为主机名
```

电脑可以写现在的名字、主机名、Claude 连接用的主机名，或 ID 的开头几位；对得上不止一台时列出候选。名字不能与别的电脑的名字或主机名相同。Claude 连接一台电脑用的主机名（`device-…`）在它第一次连上服务端时定下，之后改名、换主机名都不变。

“当前文件夹所在项目”是当前文件夹本身或包含它的最近一个已登记项目；不在任何项目里时会说明，这时会话用 Claude Code 自己按文件夹记的记忆。打开一个记忆与别的项目共用（或为它选了别的项目的记忆）的会话时，`ccdt` 在开头那行项目和会话名下面多一行说明；`-p`、`--json` 和 `ccdt acp` 不输出这一行。

## 供程序和其他 agent 使用

其他 agent（Codex、Gemini CLI、DeepSeek Harness 等）和脚本可以把任务交给服务端上的 Claude：派发、查看进度、中途追加指示、处理审批、等结果。它们只需要会运行命令，经的是这台电脑上已登录的 `ccdt`，不用另配凭据，也不用了解服务端和多台电脑的关系。任务就是普通会话，图形客户端里能看到它在做什么，也能插话和审批。

派发的写法与 `claude -p` 相同：

```bash
ccdt -p "修复登录页的报错"                      # 当前目录的项目里新建会话，这一轮结束后输出 Claude 的回复
ccdt -p -c "再补上测试"                          # 接这个项目最近的会话；-r <会话 ID> 接指定会话
ccdt -p "整理文档" --bg                          # 发出后立即返回会话 ID
ccdt -p -r <会话> "再跑一遍测试" --queue          # 排进队列：前面的这一轮做完后作为新的一轮发出，等的是它那一轮
ccdt -p "…" --output-format json                # 一个 JSON：{"session_id","state","result","is_error","approval"?,"queued"?,"continues_at"?}
ccdt -p "…" --permission-mode acceptEdits --model sonnet --effort high
```

之后用会话 ID（可只写开头几位）跟进：

| 命令 | 作用 |
| --- | --- |
| `ccdt status <会话>` | 在做什么、在等什么、任务清单做到哪 |
| `ccdt wait <会话> [--timeout 秒]` | 等到这一轮结束，或 Claude 等人批准、回答，或 ccdt 终端在等确认 |
| `ccdt tell <会话> ["补充"]` | 追加指示：Claude 正在做时加进这一轮，用来中途纠偏；会话开在 ccdt 终端里时发进那个终端。加 `--queue` 改为排队。省略内容时从标准输入读取 |
| `ccdt approve <会话>` · `ccdt deny <会话> ["意见"]` | 批准或拒绝 Claude 等待的请求，再等到它下次停下；计划被拒时，意见是让它怎么改 |
| `ccdt answer <会话> "答案1" ["答案2" …]` | 按顺序回答 Claude 的提问，多选用逗号隔开，再等到它下次停下 |
| `ccdt logs <会话> [--last N]` | 最近的对话和工具调用 |
| `ccdt stop <会话>` | 停止这一轮；会话开在 ccdt 终端里时关闭终端；在等额度重置时，取消自动继续 |

多行指示请通过管道传入 UTF-8 文本。在 Windows 上，经 `ccdt.cmd` 传递的多行参数可能在换行处截断。命令行里已写了内容时，`tell` 优先使用它，不读取管道。每条消息最多 16,000 字。

```bash
printf '先复现问题\n再补上回归测试\n' | ccdt tell ab12cd34
cat notes.txt | ccdt tell ab12cd34 --queue
```

```powershell
# PowerShell 7
"先复现问题`n再补上回归测试" | ccdt tell ab12cd34
Get-Content -Raw -Encoding utf8 notes.txt | ccdt tell ab12cd34 --queue
```

这些命令都可以加 `--json`（`-p` 和 `wait` 用 `--output-format`，还有逐行输出事件的 `stream-json`：回复文字、工具调用与结果、状态和最后的结果；CLI 设置开了“显示思考过程”时也有思考）。结果写在标准输出，说明和下一步该怎么做写在标准错误。退出码：0 完成，2 在等批准或回答，3 失败，4 已停止，5 连不上或未登录，6 到 `--timeout` 时仍在运行。`ccdt help agents` 给出写给 agent 看的完整说明。

- **审批交给调用方**：Claude 请求批准或提问时，`ccdt -p` 和 `ccdt wait` 停下来（退出码 2），把要批准什么、为什么一并输出，由调用方用 `approve`、`deny`、`answer` 处理。这三个命令回复后像 `ccdt -p` 一样接着等到 Claude 再停下，输出和退出码相同，等待期间提供这台电脑的执行通道；加 `--bg` 只回复不等。图形客户端里同时也能处理，谁先回答算谁的。不想被问，派发时带 `--permission-mode`。
- **会话开在 ccdt 终端里**：`tell`、`-p -r` 和 `ccdt acp` 像在终端里输入一样把话发进去（经服务端的“发到终端”，和图形客户端一样；开头的 `!` 当普通文字，不会让 Claude Code 当作 shell 命令执行）；Claude 正在做时，Claude Code 把它加进这一轮，和在终端里输入的一样，`tell` 的 JSON 里 `joined` 为 `true`。`wait` 和 `-p` 等到 Claude 说完这一轮，输出它最后的话；终端在等确认时状态是 `awaiting_terminal`（退出码 2），要在终端里处理。发给空闲的终端时，`tell` 和 `-p` 等 Claude Code 开始处理才往下走，紧接着的 `wait` 等的就是这一轮。
- **排队**：`tell` 和 `-p` 加 `--queue`，消息进会话的队列（和图形客户端里排队的是同一个），等正在进行的这一轮和排在前面的都做完，再作为新的一轮发出；会话空闲、队列为空时立即发出。`-p --queue` 等的是它自己那一轮。停止、出错或服务重启后队列暂停，这条还没发时 `-p` 返回 `queue_paused`，在图形客户端点“继续”接着发；被撤回或删除时返回 `withdrawn`，两者退出码都是 4。结果和 `status --json` 里的 `queued`（`{"count","paused"}`）是会话队列里还排着的；`wait` 返回 `completed` 时队列里还有的，会紧接着开新的一轮。
- **额度用尽**：这一轮照常报 `failed`（退出码 3）。额度重置后，服务端会在同一会话里自动继续；会话所在的电脑另有图形客户端或 `ccdt online` 保持在线时，结果里有 `continues_at`（额度重置的时间），标准错误里也写明几点继续。`ccdt status --json` 的 `usage_limit` 是 `{"resets_at","continues"}`，`continues` 为 `false` 时是 ccdt 终端里的 Claude Code 自己在等。`ccdt stop` 取消，发新消息也会取消；`--queue` 排的消息等续上的那一轮做完再发。
- **长任务**：调用方把 `ccdt -p` 放进自己的后台任务里运行，结束时它的工具就会通知它；或者用 `--bg` 发出，之后 `ccdt wait`。Claude 这一轮结束、只剩它启动的后台任务时，状态是 `background`：后台任务结束后 Claude 会自动接着做，`ccdt wait` 可以等到那时。
- **执行通道**：任务在会话所在的电脑上执行，新建的会话就是运行 `ccdt` 的这台。`ccdt -p`、`wait`、`tell` 等待期间自己提供这台电脑的执行通道；用 `--bg` 发出后就退出的，要有图形客户端或 `ccdt online` 开着，否则服务端只等 5 分钟。
- **多个服务端**：从服务端发到这台电脑的命令里，`ccdt` 默认连接那个服务端，且不改写用户的当前服务端；`--server` 仍可指定其他服务端。没有登录来源服务端时会直接报错，不做回退连接，须用 `--server` 指定。

### ACP

`ccdt acp` 让 `ccdt` 作为 [Agent Client Protocol](https://agentclientprotocol.com) 的 agent 运行，经标准输入输出通信。会说 ACP 的编辑器和 agent 工具（Zed、JetBrains、[acpx](https://github.com/openclaw/acpx) 等）把它配成 agent 命令，就能像使用本地 agent 一样使用服务端上的 Claude：会话在启动目录对应的项目里新建，也可以列出这台电脑的会话（能按文件夹筛选）、加载已有会话（回放最近一页记录）或续接它（不回放，只给出标题、命令、没做完的计划和用量），会话改了标题也会同步；回复和工具调用逐条显示；审批作为权限请求交给客户端；发送的图片（PNG、JPEG、GIF、WebP，单张不超过 20 MB）保存在这台电脑 `ccdt` 配置目录下的 `pasted/` 中（7 天后自动清理），以加引号的路径写入消息由 Claude 经执行通道读取；提示超过一条消息的 16,000 字时，编辑器附带的文件内容也各存一份、只在消息里写路径，你自己写的话照常留在消息里，只有这部分本身就超长时才整段存成文件（每份不超过 20 MB），与图形客户端粘贴截图一致（会话在另一台电脑上时，路径后注明这台电脑的名字，Claude 到这台电脑上读），工具结果里包含的图片也会以 ACP 图片块回传给客户端；每轮结束后的上下文用量以 ACP 的 `usage_update` 交给客户端（载入会话时给出最近一次的），同时带上会话累计的估算费用（`cost`，美元；与图形客户端的会话统计相同，是 Claude Code 按 API 价格的估算，不是订阅的实际扣费）；这一轮用了多少 token 放在这一轮回复的 `usage` 里：`inputTokens` 只算没命中缓存的输入，缓存读取和写入分别是 `cachedReadTokens`、`cachedWriteTokens`，`totalTokens` 是这四项之和，包括子 agent 的请求。服务端在这一轮结束后一两秒才汇总好这些数，回复会等它，最多 5 秒，等不到就不带；会话开在 `ccdt` 终端里时没有这项。模型、推理强度和审批模式作为会话选项（ACP 的 session config options）给出，客户端显示成选择器：模型列表就是图形客户端里的那份，取自 Claude Code，这个 `ccdt acp` 进程里第一次新建会话时读一次（要几秒）；选的模型和强度存在会话上，和在窗口里选的一样，在窗口里改了也会同步到客户端。只认会话模式的旧客户端照常能切换审批模式。

```json
// acpx：项目目录里的 .acpxrc.json，之后 acpx ccdt "任务"、acpx ccdt exec "任务"
{ "agents": { "ccdt": { "argv": ["ccdt", "acp"] } } }
```

Windows 上 acpx 只接受可执行文件，写 `ccdt` 自带的 node 和脚本：`["%LOCALAPPDATA%\\Programs\\ccdt\\node.exe", "%LOCALAPPDATA%\\Programs\\ccdt\\ccdt.mjs", "acp"]`（把 `%LOCALAPPDATA%` 换成实际路径）。

```json
// Zed：settings.json
{ "agent_servers": { "CC Desk Tunnel": { "type": "custom", "command": "ccdt", "args": ["acp"] } } }
```

编辑器新建、载入或续接会话时，可以提供 MCP 服务（stdio、Streamable HTTP 或 SSE），仅供该会话中的 Claude 使用；编辑器连着期间，在图形客户端或浏览器里打开同一会话，Claude 也能用到它们。每次载入或续接会话时，编辑器给出的清单会替换原先的清单。关闭会话或断开编辑器连接时，这批服务随之撤销。请求头与环境变量只保存在运行 `ccdt acp` 的电脑内存中。服务端本机的会话不接入编辑器提供的服务，只用服务端自己的 MCP 配置。

编辑器的命令菜单列出会话里能用的斜杠命令和 skills，与图形客户端输入 `/` 看到的相同，另外多一个 `/compact`。新会话先用服务端最近一次从 Claude Code 读到的，每次运行会重新读取，有变化就更新。命令连同参数不能超过 16,000 字，超过时报错：存成文件就不再是命令了。

一个 `ccdt acp` 进程可以同时服务多个会话，各自的一轮、审批和取消互不影响。一轮还没结束就关闭会话，或再次载入同一会话时，那次提示以 `cancelled` 返回；Claude 在服务端继续做完，之后载入会话可以看到结果。

服务端和 Claude Code 的提示（如登录即将到期、服务器磁盘已满）以 ACP 的 `notice` 交给客户端，只在发生时给出，载入会话时不重复；上下文压缩以 `compaction_update` 给出开始、完成、失败或取消。两者都要客户端声明支持（`clientCapabilities.session` 的 `notices` 和 `compaction`），不支持的客户端里不显示。

与 ACP 的差别：Claude 提问时，客户端支持表单（ACP 的 elicitation）就用表单问，一个问题一栏，单选、多选或自己填写，答完这一轮接着进行；不支持表单的客户端，问题作为回复文字显示、这一轮结束，下一条消息就是回答；ACP 不能往进行中的一轮追加内容，要纠偏就取消后重发（图形客户端照常可以插话）。

## 设置

`ccdt config` 列出全部设置和当前值，用方向键选中一项后回车修改：开关和选项从列表里选，时间和文字直接输入，写 `default` 恢复默认。在脚本里用 `ccdt config 名称 值`，例如 `ccdt config connection.ssh 30`；`ccdt config 名称` 显示这一项的说明和可选值，不在终端里运行 `ccdt config` 时列出全部名称。

| 分组 | 设置 | 保存在 |
| --- | --- | --- |
| 本机 | `ccdt` 的语言（默认跟随系统：`LANG` 等环境变量），[本地输入框](#本地输入框)的开关，连接服务器、本机 SSH 服务启动、执行通道就绪的等待时间 | `ccdt` 自己的设置文件，只影响 `ccdt` |
| 服务端 | 缓存过期前自动压缩（开关、空闲时间、上下文大小）、浏览器访问的开关 | 服务端，与图形客户端相同 |
| Claude Code | 云端 Claude Code 的常用设置，与图形客户端“CLI 设置”的各项相同 | 云端 CLI 的用户设置文件 |

选项、默认值和说明文字与图形客户端相同。全局说明（`CLAUDE.md`）、Claude 账号、浏览器访问的地址与两步验证和证书暂不支持在 `ccdt` 里设置，列表里标着“暂不支持”，选中会说明在哪里设置：前两项也可以在 Claude Code 里用 `/memory`、`/login` 完成，API key 用 [`ccdt account`](#claude-账号)。连不上服务端时只列出本机的设置。

## 升级

进入 Claude Code 之前和退出之后，服务端有新版本时 `ccdt` 会提示一行；终端开着时，`ccdt` 和图形客户端一样，至少每小时请服务端查一次新版本。`ccdt upgrade --check` 立即查一次。

两端协议不兼容时，在终端里运行的 `ccdt` 会直接问是否升级；也可以运行 `ccdt upgrade`，它依次做两件事：

1. **服务端**：有更新的正式版本时，先问你是否升级（`--yes` 不问），确认后服务端下载并安装新版本，然后重启，约一分钟后可以重新连接。这和图形客户端“设置 → 关于与更新”里的升级相同：有会话正在运行（正在回答、等你确认，或终端里的 Claude Code 正在执行）时，`ccdt` 列出这些会话，可以选择强行升级，正在运行的会被中断（`--force` 直接强行升级）；只是开着终端、或在等后台任务的，不挡升级，它们随重启结束，会话本身保留。服务端是 0.3.14 及更早的版本时，开着的终端和后台任务也会挡住升级，不能强行升级；需要更新镜像的版本，会提示在服务器上执行 `sudo cc-desk-tunnel upgrade`。服务端比这个 `ccdt` 新时，跳过这一步。
2. **`ccdt` 自己**：从发布页下载与服务端相同版本的包，按发布页的 `SHA256SUMS` 校验后，用包里的安装脚本装到原来的位置。其他开着的 `ccdt` 窗口不影响安装，关掉重开就是新版本。服务端比 `ccdt` 旧、又没有升级时，`ccdt` 换回服务端的版本，最早到 0.3.9。

下载走 GitHub。需要代理时，设置 `HTTPS_PROXY` 并加上 `NODE_USE_ENV_PROXY=1`。从源码运行的 `ccdt` 只升级服务端，不替换自己。图形客户端自带的 `ccdt` 也只升级服务端，然后提示升级图形客户端：图形客户端连接时会提供服务端版本的安装包，`ccdt` 随它更新。

## 与图形客户端共用会话

- 图形客户端的会话菜单里有“用 ccdt 打开”：用图形客户端当前的连接登录 `ccdt`（不用再输凭据，也不再连一次去验证），在系统的终端窗口里打开这个会话。用的是图形客户端自带的 `ccdt`，版本总是对得上。
- 两边接续的是同一段原生对话，上下文完整：终端里能看到图形客户端聊过的内容，图形客户端的下一轮也知道终端里聊了什么。
- 终端里的对话随 CLI 写下的记录分段记入会话，图形客户端里随即可见：问题、回答、工具调用和结果、压缩，问题标着“终端”，时间是当时的时间。一轮结束后和图形客户端里的一样折成“问题—用时—回答”，提示缓存的计时也从这一轮算起。`/model`、`/effort`、`/context` 这类在终端里执行的命令，显示成回答下面的一行说明；Claude Code 不认识的 `/` 命令不会发给模型，显示它给出的提示。记下的内容比图形客户端里直接运行的少：回复按段出现而不是逐字出现，也没有审批记录和每轮的用量统计。
- 会话的名字各端是同一个。没有指定名字的新会话（`ccdt`、不带标题的 `ccdt new`、不带 `--title` 的 `ccdt -p`）先用文件夹名或任务开头顶着，一轮结束后换成 Claude Code 给它起的标题，只在终端里用的会话也一样；在 Claude Code 里用 `/rename` 起的名字算你自己改的名，各端随即跟着改，之后不再被自动标题替换（`ccdt` 没有另设改名命令，改名就用它）。在图形客户端里改的名字同样会写回 Claude Code 的记录；会话还没运行过就改了名的，第一次运行时把名字告诉 Claude Code，它的终端标题和 `/resume` 列表里也是这个名字。
- 在 Claude Code 里用 `/clear` 或 `/resume` 换到另一段对话后，那之后的内容不属于这个会话，会话里会记一条提示；在终端里回退对话（`/rewind`）也会提示。要换会话，退出后用 `ccdt -r` 或 `ccdt new`。
- 调用统计里，终端的请求和图形客户端的一样算在这个会话名下。终端的请求以交互式 Claude Code 的身份发出，和在终端里直接运行 `claude` 相同；图形客户端经官方 Agent SDK 运行。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `CCDT_TOKEN` | 服务凭据，代替保存的凭据 |
| `CCDT_LOG` | 一个文件路径：把连接过程写进去，用于排查连不上或断线 |
| `CCDT_CONFIG_DIR` | 设置目录，代替默认位置 |
| `CC_DESK_TUNNEL_SERVICE` | 执行通道为服务端发来的命令自动设置的服务端地址：`ccdt` 默认跟随它且不改写当前服务端（未登录时报错），`ccdt mcp` 用它作为默认服务端 |
| `https_proxy` / `all_proxy`、`no_proxy` | 经 HTTP 代理连接服务端；回环地址和 `no_proxy` 里的地址直连 |

## 常见情况

- **第一次在一个项目里打开时，Claude Code 问是否信任工作目录**：这是 Claude Code 自己的对话框，用方向键选“Yes, I trust this folder”再回车；默认选项是退出。每个项目只问一次。
- **连不上**：报错会说明原因（凭据、证书指纹、网络、版本）。原因不明时设置 `CCDT_LOG` 再试一次，日志里有每一步。
- **提示版本不一致**：在终端里选“升级”，或运行 `ccdt upgrade`；0.3.8 及更早的 `ccdt` 要下载同一版本的包，再运行一次安装脚本。

## 已验证与未验证

- Windows：在一套真实部署上验证过登录、新建与选择会话、与图形客户端交替接续、断网 55 秒后接回、关窗口即结束、请求身份与调用统计；打包、安装脚本与安装后的启动在 GitHub 的 Windows 机器上检查。
- Linux（x64）：在一台没有图形界面、经 SSH 登录的 Ubuntu 上，用 GitHub 打出的包验证过安装、登录（系统密钥服务用不了时凭据存进设置文件）、新建与选择会话、Claude 的命令经执行通道在这台电脑上运行、终端状态与每一轮的导入、服务端断开 50 秒后接回、关窗口即结束。arm64 的包在 GitHub 的 arm64 机器上打包、安装并启动过。
- macOS：打包、安装脚本与安装后的启动，钥匙串的保存与读取，以及在真实终端里按键原样传过去（Ctrl+C 交给 Claude Code，不结束 `ccdt`）、窗口尺寸传过去，都在 GitHub 的 Mac 上检查；手头没有 Mac，需要有人操作的部分（连接真实服务端、在“终端”或 iTerm2 里使用、关窗口）没有实际用过。执行通道是与 macOS 图形客户端同一套代码。

- [本地输入框](#本地输入框)：在 Windows 上，用服务端自己的终端代码（`NativeTerminal`）跑真实的 Claude Code（接模拟的模型接口），`ccdt` 的转发经 ConPTY 接上，按脚本试过收起时的原生输入（打字、`@` 补全、Shift+Tab、`/` 菜单、↑ 历史）与关掉这个功能时一致，打开后中文与 emoji、退格与左右、`Alt+Enter`、粘贴多行、连续发出、Claude 等确认时被拒、改变窗口大小、Claude 工作中打开和收起都按预期，Claude 收到的文字与草稿一致；也在 Windows Terminal 里实际显示过。没有连真实部署试过；输入法的候选窗位置、conhost、Linux 与 macOS 的终端没有试过。
- 供程序和其他 agent 使用（`ccdt -p` 与跟进命令、`ccdt acp`）：在离线模拟服务上有自动测试，覆盖派发、续接、事件流输出、工具审批、按顺序回答提问、退回计划、停止、超时，以及 ACP 的新建、列出、加载与续接会话、斜杠命令、逐条回复、权限请求、提问表单（以及不支持表单时的文字提问）、切换模式、模型与推理强度的选项、提示与上下文压缩、图片提示保存与清理、工具返回的图片块。在 Windows 上连接真实部署验证过：`ccdt -p` 得到回复；“每次询问”模式下停在审批，`approve` 后接着拿到结果；`--bg` 发出后 `tell` 中途改了指令，Claude 照新指令完成；用 acpx 0.22 经 `ccdt acp` 一次性和持久会话各跑通，权限请求的拒绝和批准都生效；`ccdt acp` 第一次新建会话时给出了账号可用的模型和各自的推理强度，选择后存在会话上。在 Linux 上用真实的 Claude Code（接第三方模型）验证过：Claude 经 ccdt 的执行通道在这台电脑上运行命令，`approve`、`deny`、`answer` 回复后接着拿到结果，`ccdt online` 开着时 `--bg`、`tell`、`stop` 生效，acpx 经 `ccdt acp` 的批准和拒绝生效。在 macOS 上连接真实部署验证过 `ccdt acp` 发送 PNG（图文混排）与 JPEG（纯图片）提示由远端 Claude 经执行通道读取并准确识别内容，以及 `Read` 工具结果和 `session/load` 回放以 ACP 图片块回传。在 Windows 上用 T3 Code 0.1.17 和 acpx 0.27 连接离线模拟服务验证过：命令菜单、列出会话并接着聊、提示、上下文压缩，以及只读命令的审批同样停下来等批准（T3 Code 的 Supervised）。在 Linux 上用真实的 Claude Code（接模拟的模型）验证过命令列表、`/context`、`/usage`、`/compact`、带参数的 skill、列出与续接会话；在 Windows 上连接真实服务端（同样接模拟的模型）验证过两个会话同时让 Claude 在这台电脑上运行命令，以及中途断线后各自接着完成。Zed 和 JetBrains 没有实际接入过。

## 致谢

`ccdt` 来自社区一次次提出的终端需求，感谢：

- @jiangan-code：[#9](https://github.com/sun168567/cc-desk-tunnel/pull/9) 最早做出了 Linux 上的 `ccdt`，并在自己的分支上继续实践。重新接入时还原整屏、用 hooks 跟踪会话的做法都采纳自那里。
- @MomentDerek：[#97](https://github.com/sun168567/cc-desk-tunnel/issues/97) 希望像 SSH 上去一样使用完整的 Claude Code。
- @3558L：[#136](https://github.com/sun168567/cc-desk-tunnel/issues/136) 反馈了经 SDK 运行时 5 小时额度消耗更快，并提出改进原生终端。
- @Kimi-Bo：[#139](https://github.com/sun168567/cc-desk-tunnel/pull/139) 在 Windows Terminal 里使用服务端的 Claude Code，并接入用量统计（整理后见 [#140](https://github.com/sun168567/cc-desk-tunnel/pull/140)）。
