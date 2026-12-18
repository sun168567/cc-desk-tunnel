# 开发约定

## Git

- 主线为 `main`，只通过 GitHub 上的合并请求更新，不直接推送。每批相关的工作从最新主线建立 `dev/<主题>` 分支。
- 提交信息用中文，小批次，一个提交表达一个清楚的变更目的。
- 开合并请求前运行下面的检查，并用 `git diff main...HEAD` 做一次静态审阅：核对范围、文档、秘密和未实现的内容。
- 合并请求由维护者审阅后以“合并提交”方式合入，保留批次边界；分支合并后自动删除。

## 代码与依赖

优先使用成熟组件，业务胶水保持直接可读。不为假想的扩展建立层层接口，不为开发中的短命错误保留兼容兜底。一个问题反复打补丁仍不稳定时，回到全局设计重新考虑。

取舍原则见[架构](architecture.md#取舍原则)：按实际发生的概率、后果和实现与运维成本决定投入，先简单可用，出现具体问题再加必要的措施。

代码组织：一个文件一个职责，入口文件（`server.ts`、`App.tsx`）只做编排和分发，具体处理放具名函数或所属模块；同一段逻辑出现第二次就提取，但不为只有一处使用的代码预留抽象。协议里的事件类型从 `@cc-desk-tunnel/protocol` 引用具名类型。注释写约束和原因，不复述代码；模块结构见各模块 README，改动结构时同步更新。

各 npm workspace 共享根目录的 `package-lock.json`，用 `npm ci` 复现依赖，不引入第二种包管理器。Node 24 直接运行可擦除的 TypeScript，`npm run typecheck` 仍是必须的静态检查。第三方二进制的下载来源、版本和校验值写在使用它的脚本里。不提交依赖目录、构建产物或凭据。

用户看到的文字写在 `packages/i18n` 的文案里，代码只写键；服务端发给客户端的是代码和参数。写法、检查与术语表见[界面语言与文案](i18n.md)。

Windows 上的 shell 命令与脚本使用 `pwsh.exe`（PowerShell 7）。终端、管道、子进程和文本文件一律 UTF-8。

## 文档

- `README.md` 是总览、快速开始和文档索引。
- 跨模块的说明放 `docs/`，模块细节跟随模块目录。
- 工作清单、核对过程放在被忽略的 `.local/`，收尾清理；文档只保留功能说明、必要取舍和待验证事项。
- 区分已验证的事实与尚未验证的实现，后者记在[路线](roadmap.md)。
- 过时的内容直接删除或改写，不在旁边追加“已过时”的说明；历史由 Git 保留。

## 发布

带来新功能的版本，发布前在客户端的帮助里写好用法。新功能，尤其是入口不好找的，不只写一段文字：配一张界面示意图（`apps/desktop/src/HelpFigures.tsx`，用窗口自己的组件和样式画），再给直达的按钮（打开对应设置，或直接做这件事）或可以直接试的提示词，界面上相应的地方放一个通往这一段的 ?。帮助的结构（文章、段落的顺序、图、链接到哪里）只写一份，在 `apps/desktop/src/help-content.ts`；各语言的文字在 `packages/i18n/src/locales/<语言>/help.json`，每一段按它的名字（标题按 `id`）对应。整篇新文章或旧文章里新加的段落标上 `since: '<版本>'`，段落再标 `news: true`，并在各语言的 `news.<段落名>` 里写一句是什么功能。帮助里的“新”标记和“这一版新增”页都由这些标记生成，到下一版自动消失；发布脚本发现这一版没有标记时会提醒；上次发布以来改过的界面文件若带有通往帮助的“?”，也会列出它们指向的文章，供核对文字是否还对。文章上方的 `Sources` 注释写着事实来自 Claude Code 官方文档的哪几页，Claude Code 的行为变了时据此复核。

版本号以 `apps/desktop/package.json` 为准，两端共用；[变更记录](../CHANGELOG.md)里要有同名的一节，按该文件开头说明的结构书写（一句概括，然后是新增功能、优化改进、问题修复、升级说明）。发布脚本把这一节放进固定的发布说明模板：项目简介、本版变化、下载与升级，因此每一版的发布页读起来是同一个样子。

1. 在合并请求里改好版本号与变更记录，合入 `main`。
2. 在任意一台电脑上检出最新的 `main`，准备好已登录的 `gh`。发布的文件不在本机构建。
3. `npm run release` 先建一个草稿发布，写好发布说明，再启动 GitHub 上的 `package` 工作流：它从同一提交打出 Windows 安装包、macOS 的两个 dmg、Linux 的 deb、`ccdt` 的各个包、服务端程序包和服务端镜像，每个客户端都实际启动一次作检查，然后连同 `deploy/` 下的三个安装脚本（`install.sh`、`install-ccdt.sh`、`install-ccdt.ps1`；README 里的一行安装命令从最新的正式版下载它们，脚本因此总与它安装的版本相符）、`release.json`（版本、协议版本、提交、各文件的大小与 SHA256）和 `SHA256SUMS` 一起挂到草稿上，约十五分钟。任何一个文件没有打出或检查没过即中止，草稿留在原处，删掉后可重来。默认停在草稿，核对无误后在发布页点发布，或直接用 `npm run release -- --publish`。`--dry-run` 只把发布说明写到 `artifacts/release/notes.md`，不动 GitHub。

发布的文件只来自 GitHub 的机器：谁来发布、在哪台电脑上发布，得到的都是同一提交按同一流程构建的文件，构建记录留在该次运行里。

服务端镜像也在这一步发布，不需要另外操作：`package` 调用 `images.yml`，在 GitHub 的 x86_64 和 arm64 机器上各自构建、跑完部署测试（`deploy/test.sh`、`deploy/test-image.sh`）后推送，合成一个双架构标签 `ghcr.io/sun168567/cc-desk-tunnel:X.Y.Z`。镜像没有打出或测试没过，草稿同样不会挂上文件。已经存在的版本标签不会被覆盖：重跑时只核对它属于同一提交。正式发布（或把预发布转正）后，`image-latest.yml` 把 `latest` 指向 GitHub 显示为 Latest 的版本；部署脚本只按版本号拉取，不依赖 `latest`。

GHCR 上的包已设为公开，部署时不需要登录；`images` 推送后会匿名检查一次，万一哪天变成私有会在这里失败。手动运行 `images` 时，标签留空只构建和测试，填 `verify-名称` 会推送一个测试用的镜像，不影响正式版本。

`release.json` 里的 `runtime` 是该版本所需的镜像级别，取自 `deploy/docker/runtime-level`。改动 Dockerfile、镜像入口脚本或 Node.js 的版本时把这个数字加一：旧镜像上的服务端会提示在服务器上升级，而不是自行安装。只更换 Claude Code 的版本不需要加，升级时会把所需版本装进数据目录。

发布在此时才打上 `v<版本>` 标签。已发布的版本不改文件，有问题就递增版本重新发布。

不在本机构建时，GitHub 上的 `package` 工作流可以代为打出 Windows 安装包、两种架构的 macOS 安装包、Linux 的 deb、四个系统的终端客户端包（`npm run package:cli`，在哪个系统上运行就打哪个系统的）与服务端程序包：在 Actions 页手动运行，或在 `dev/**` 分支上改动打包脚本时自动运行；文件随该次运行保留 3 天，不签名；只有发布脚本启动的那一次会把文件挂到草稿发布上。

新版本先作为预发布放出：`npm run release -- --publish --prerelease`。预发布不标记为 Latest，服务端不会把它当作更新提供，安装脚本的下载入口也仍指向上一个正式版，试用的人从发布页手动下载两端的文件。确认没有问题后在发布页取消“预发布”并设为 Latest，它就成为正式版。发布说明从一开始就按正式版书写，转正时不改一个字，文件也不重新构建。

## 凭据与本机文件

开发用的服务器地址、账号、令牌等只放在被忽略的 `.local/`，不进入版本库、日志或文档。一次性的人工测试入口和与具体机器相关的脚本也放在那里；可复用的回归测试才提交。

## 日常选测

修改代码时先跑改动直接影响的用例。按功能选一组或多组，先用 `--plan` 核对文件，再去掉它执行。多个组共享的文件只跑一次。只改了某个模块的逻辑时，可用 `--unit` 先跑 Node 测试。分组是常用组合，跨模块的改动要按实际影响补选。

```sh
npm run test:focus
npm run test:focus -- input idle --plan
npm run test:focus -- input --unit
npm run test:focus -- input
node --test apps/server/test/native-input.test.ts
npm run test:ui -- mid-turn-message.spec.ts
```

| 改动 | 常用分组 |
| --- | --- |
| 插话、排队、撤回、斜杠命令 | `input` |
| 主要操作、布局、回复信息 | `app`、`layout`、`replies` |
| 审批与计划、后台任务 | `approvals`、`background` |
| 链接、帮助、插件、共享记忆 | `links`、`help`、`plugins`、`memory` |
| 升级、隧道、移除检查、通用服务逻辑 | `updates`、`tunnel`、`safety`、`service` |
| 草稿保存、会话切换、附件 | `drafts` |
| 消息历史、滚动、显示 | `history` |
| 长会话查找、展开和输入速度 | `performance` |
| 文件面板、路径 | `files` |
| 登录窗口、连接、设备 | `connections`、`devices` |
| 空闲压缩、额度、设置 | `idle`、`account`、`settings` |
| 内置浏览器的面板、权限、工具 | `panel`、`guard`、`tools`，整组用 `browser` |
| 服务端网页、终端、命令行、桌面打开 ccdt、MCP | `web`、`terminal`、`cli`、`ccdt`、`mcp` |
| 协议或文案 | `protocol`、`i18n`，另选使用它们的功能 |

调整共用布局、窗口、输入或通信机制等影响面广的代码，以及发布前，在日常选测通过后运行一次完整的 `npm run test:ui`。不要在同一工作目录同时启动两次界面测试。内置浏览器同一文件内的用例共用窗口状态，优先按文件验证。真实账号和安装包测试需要单独配置，跳过的用例不算已验证。

新增测试文件时，更新 `scripts/test-focus.mjs` 里的对应分组。用到 Electron 或构建产物的组要标上 `build: true`。全套界面测试仍由 Playwright 自行收集，新文件默认进桌面组。

## 提交前检查

```sh
npm run check
npm run typecheck
npm run format:check
npm test
git diff --check
```

`npm run check` 检查的是 Git 索引，新增文件要先暂存。它只识别少数秘密特征。涉及界面行为时按上表验证，首次使用先 `npm run setup:desktop`，并安装 Playwright 浏览器或设置 `PLAYWRIGHT_CHANNEL=chrome`。记录测试范围、跳过项和失败原因，分别说明模拟服务与真实 Claude 的验证结果。提交前在本地定位可复现的失败，需要其他系统时先取得对应环境，不靠反复推送调试。
