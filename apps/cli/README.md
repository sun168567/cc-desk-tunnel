# `ccdt` 终端客户端

在自己的终端里使用 CC Desk Tunnel 服务端上的原版 Claude Code：界面、快捷键和斜杠命令与本地 `claude` 一样，Claude 的命令经执行通道在这台电脑上运行。与图形客户端共用会话：终端里接着图形客户端的对话，终端里聊的内容结束后也记入会话。设计见[设计记录](../../docs/research/standalone-cli.md)。

开发阶段从源码运行，需要 Node.js 24；Windows 上还需要 `npm run prepare:windows` 准备的 OpenSSH 组件。

```bash
node apps/cli/bin/ccdt.mjs login      # 地址和证书指纹取自图形客户端；也可以写 login <wss 地址> --fingerprint <指纹>
cd D:\work\my-project
node apps/cli/bin/ccdt.mjs            # 接着这个项目最近的会话；没有就新建
node apps/cli/bin/ccdt.mjs -r         # 从这个项目的会话里选一个
```

用法和本地的 `claude` 一样：窗口开着它就一直运行，断网会自动接回；退出 Claude Code 或关掉窗口就结束。运行 `ccdt --help` 查看全部命令。

程序和其他 agent 用 `ccdt -p` 与跟进命令（`tasks.mjs`）或 `ccdt acp`（`acp.mjs`）把任务交给服务端上的 Claude；两者共用 `agent.mjs`：经服务端自己的对话发消息，从会话事件里跟到 Claude 停下等人或这一轮结束。用法见 [docs/cli.md](../../docs/cli.md#供程序和其他-agent-使用)。

`ccdt memory`（`memory.mjs`）查看和改动项目的记忆共用，与图形客户端的“记忆…”发同样的命令（`project.memory.link` / `unlink`、`session.memory`）；谁和谁共用由 `apps/desktop/src/shared-memory.ts` 从服务端的项目列表读出，两边共用。用法见 [docs/cli.md](../../docs/cli.md#项目的记忆)。

`compose.mjs` 是终端里按 `Ctrl+]`（可改）打开的本地输入框，由 `terminal.mjs` 的转发在打开时接上；收起时转发只多判断打开键与 `clipboard.mjs` 的剪贴板图片粘贴键（`Ctrl+V` / `Alt+V`），剪贴板图片与 `acp.mjs` 共用 `pasted.mjs` 落盘与 7 天清理。用法见 [docs/cli.md](../../docs/cli.md#本地输入框)。

`acp-mcp.mjs` 为 ACP 会话在本机共享 MCP hub 登记编辑器提供的服务，通过控制连接只上报该会话的服务名与路由标识。`acp-commands.mjs` 把 Claude Code 的斜杠命令和 skills 整理成编辑器的命令菜单；隐藏名单与 `apps/desktop/src/commands.ts` 相同，只多留 `compact`。`acp-updates.mjs` 把提示和上下文压缩转成 ACP 的 `notice` 与 `compaction_update`。
