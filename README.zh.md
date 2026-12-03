# Mayfly

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="website/public/brand/banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="website/public/brand/banner-light.svg">
    <img src="website/public/brand/banner-light.svg" width="720" alt="Mayfly — ephemeral agents, enduring works">
  </picture>
</p>

[![CI](https://github.com/Ephemeral-AI-Lab/mayfly/actions/workflows/ci.yml/badge.svg)](https://github.com/Ephemeral-AI-Lab/mayfly/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ephemeral-ai/mayfly?label=npm)](https://www.npmjs.com/package/@ephemeral-ai/mayfly)
[![downloads](https://img.shields.io/npm/dm/@ephemeral-ai/mayfly)](https://www.npmjs.com/package/@ephemeral-ai/mayfly)
[![Node](https://img.shields.io/badge/node-24.22.3%2B-339933)](#统一命令)
[![pnpm](https://img.shields.io/badge/pnpm-11-F69220)](#统一命令)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) | 中文

Mayfly 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的独立终端前端。产品由两个进程组成：原生 dsh **Host** 和通过官方 HTTP/WebSocket Client 连接的独立 **TUI**。Host 持有 Agent、模型、工具和 Session；TUI 持有输入、主题、面板与终端渲染。关闭 TUI 只解除连接，Host 上的工作继续运行。

当前开发分支面向官方 Harness `0.2.3-alpha.3`。端到端验证通过真实 HTTP/WebSocket 传输与 PTY 场景驱动分体 Host 和独立 TUI；详见[分体式端到端验证](docs/split-e2e-validation.md)。

## 统一命令

新 CLI 自动启动后台 Host 并连接独立 TUI。在构建后的 checkout 中运行：

```sh
pnpm install --frozen-lockfile
pnpm run build
node packages/cli/lib/bin.js --profile mayfly-dev
node packages/cli/lib/bin.js server status --profile mayfly-dev
node packages/cli/lib/bin.js server stop --profile mayfly-dev
```

匹配发布集发布后，全局安装 `@ephemeral-ai/mayfly-cli` 即可使用 `mayfly` 与 `mayfly server start|stop|restart|status|logs|enable|disable|upgrade`。Linux 使用 systemd 用户服务，macOS 使用 LaunchAgent，Windows 使用隐藏窗口的 Mayfly 监督进程。登录自启默认关闭。数据默认放在 `~/.mayfly`，可通过 `MAYFLY_HOME` 修改；凭据通过私有本机发现交接。实例、日志、远程连接和生命周期限制见 [CLI 手册](packages/cli/README.zh.md)。

升级已有安装时，先停止旧 Host 并备份 `MAYFLY_HOME`，通过外部安装器安装新 CLI，再对原 profile 执行 `mayfly server upgrade` 以保留 Session。CLI 托管的链接安装使用这条显式更新路径，不能通过 `/update` 升级。具体命令、回退与旧 `~/.dsh` 数据边界见[升级与旧数据](website/guide/upgrade.md)。

## 原生开发启动

使用 Node `^24.22.3 || >=26.13.1`、锁定的 pnpm `11.7.0` 和独立安装的官方 dsh `0.2.3-alpha.3` 可执行文件。分体包目前是开发产物，应从本工作区或经过验证的发布 tarball 安装。安装器会检查 dsh 版本，不修改全局安装。

```sh
pnpm install --frozen-lockfile
DSH_BIN=/path/to/dsh PROFILE=mayfly-split-accept script/install-dev.sh
```

安装器构建工作区，从原生 Web 模板创建专用 profile，再添加 `@ephemeral-ai/mayfly-host`。已有 profile 会复用，共享的 `mayfly` 和 `default` profile 会被拒绝。分别启动两个进程：

```sh
# 终端 1：Host
/path/to/dsh --profile mayfly-split-accept

# 终端 2：TUI；复制 Host 打印的认证 URL
MAYFLY_DSH_STARTUP_URL='<Host 打印的 URL>' script/mayfly-tui.sh
```

模型凭据、provider 设置、权限预设和 session 文件归 Host 所有。Host 就绪后打印一行 `mayfly host: <url>`。认证 URL 通过 `MAYFLY_DSH_STARTUP_URL` 提供；TUI 拒绝通过命令行参数传入凭据。`--host` 只接受不含密钥的 HTTP(S) URL，token 仍从环境变量取得。

TUI 支持初始任务、恢复已有 Session，以及指定 Host 工作目录：

```sh
# 在当前终端设置一次认证 URL
export MAYFLY_DSH_STARTUP_URL='<Host 打印的 URL>'
script/mayfly-tui.sh '解释这个仓库'
script/mayfly-tui.sh --resume <session-id>
script/mayfly-tui.sh --cwd /path/on/host '运行相关检查'
```

对应参数缺省时，`MAYFLY_SESSION_ID`、`MAYFLY_CWD` 和 `MAYFLY_TASK` 提供默认值。没有初始任务和恢复 id 时，启动界面在第一条 prompt 前不创建 Session。`/new` 和 `/clear` 返回该界面，不创建空 Session，也不停止已有工作。修改源码后运行 `pnpm run build`，依赖图变化后重新运行安装器。统一 CLI 在启动并发现本机后台 Host 后，通过同一个 TUI 入口连接。

## 使用 TUI

共享布局包括会话、活动与通知行、编辑器，以及状态与视图栏。支持 Markdown 表格、完整 Mermaid 代码块、工具卡片、文件 diff、审批和问题表单。切换主题会保留原生编辑器的草稿、光标、撤销、历史、粘贴和补全状态。`/theme custom <path> [<base theme>]` 读取 TUI 所在机器的调色板文件；`/theme` 只改变当前展示，不保存 Host 默认值。持久首选项通过 `/settings` 或首次设置向导修改。

`/help` 与斜杠补全反映所选 Host 的实际命令目录和已挂载的本地功能。可写 Session 会补充 Host 原生命令；只读视图不声明可写命令。规范命令名保持单数：`/model`、`/provider`、`/preset` 和 `/plugin`。

| 工作流 | 命令与行为 |
| --- | --- |
| Session 导航 | `/sessions`（`/resume`）打开 workspace/session 浏览器，带 id 时直接恢复。`/rename <title>` 重命名所选 Session；`/fork` 在当前原生分叉边界创建并切换到分支，忽略额外参数；`/rewind` 打开参照中的早期轮次选择器，显示 prompt/response 预览，创建并切换到分支，保留原 Session。 |
| 模型与配置 | `/model [name]`、`/effort [level]`（`/thinking`）、`/provider`、`/preset [name]`、`/permissions` 与 `/settings` 使用 Host 原生目录与写入。Session 尚不存在时，模型和 preset 选择设置 Host 默认值。 |
| 计划模式 | `/plan` 进入，`/plan off` 退出，`/mode` 或 Shift+Tab 切换。`/plan <message>` 在已有 Session 中通过原生命令发送计划 prompt；尚无 Session 时会提示先发送普通消息。启动界面的模式选择会在第一条普通 prompt 前完成原生接纳；接纳失败不会发送 prompt。Alt+M 在当前 provider 内循环切换模型。 |
| 信息查看 | `/context`、`/stats`、`/skills`、`/tools`、`/mcp`、`/files`、`/changes [seq]`、`/trace [copy <seq>\|copy all]` 与 `/version` 查看原生状态或只读 Host 投影。 |
| 工作与旁支会话 | `/jobs`、`/goal` 与 `/schedule` 使用 Host 已启用的服务。`/goal` 保留原生解析、状态输出与目标附件；状态栏的编辑操作把目标放回输入框。`/schedule` 显示所选 Session 的提醒。`/btw <question>` 打开继承当前完整历史的旁支会话，包括尚未完成的首个 turn；`/agents` 浏览完整的原生后代树。F7 返回上一个会话，F8 关闭当前视图；关闭视图不停止 Host 工作。 |
| 本地输出与退出 | `/copy` 写入 TUI 所在机器的剪贴板；`/export [full] [<path>]`（`/save`）写入 TUI 所在机器：相对路径以其工作目录为基准，支持绝对路径，自动创建父目录并覆盖已有文件。`/quit`（`/q`、`/exit`）解除连接并退出。 |
| 附加 Remote 控制 | `/host`、`/attach`、`/detach`、`/host-status`、`/account`、`/language` 与 `/onboarding` 显示在帮助的 Remote 分组。 |

Enter 通过官方 Client 排队发送 prompt，Ctrl+Enter 发送 steer。只读会话保留草稿并拒绝写入。冷的 continuable 子会话只有在用户通过原生地址明确回复后才恢复。`/agents stop <id>` 只 drain 活跃的 continuable 叶节点；有活跃后代的子节点会被拒绝。中断所选会话使用原生取消权限并保留排队输入。

支持附件的原生命令会按原始顺序接收图片和已上传文件的 receipt。接纳前的拒绝会恢复草稿和附件；已接纳的命令会消费草稿和附件，即使其原生结果报告错误。`/skills` 显示当前 Session 的原生来源、provider 元数据和目录完整性；Host 未提供可选的 Mayfly 目录能力时，会明确标注缺失的元数据。

`/changes [seq]` 只读原生 Host 服务仍保留的比较，不激活 Session。Host 重启或 Session 释放后，比较可能不可用，此时浏览器显示空态。

## 部分实现与上游限制

以下是尚存的官方 API 限制。补充能力归 Mayfly Host composition 及可序列化 Remote 方法所有，并使用公开原生 API；本项目不向 dsh 上游补齐这些能力。

| 范围 | 已实现行为与剩余边界 |
| --- | --- |
| `/mcp` 连接信息 | 官方 alpha.3 没有已配置服务器或传输健康状态的公共目录。面板只能列出通过工具 schema 发现的服务器，连接状态显示未知，transport/endpoint 缺省。资源、模板和明确的资源读取走原生工具；提供可选脱敏目录的组合可补充连接信息。 |
| TUI 扩展热挂载 | Host bundle 变更使用原生 plugin manager。官方 API 没有动态 TUI 扩展挂载入口，preset 浏览器会明确标注此限制。TUI 插件通过源码组合加入，并需要重启 TUI。 |
| 冷子会话工具卡片与控制 | 原生历史和投影可被动读取。没有活跃子 Agent 时，自定义 presenter 降级为通用持久工具卡片，依赖 Agent 的控制报告不可用。浏览不会激活子 Agent 或借用父 Agent；明确的 continuable 子会话回复走原生寻址路径。 |
| `/update` Host 启动检查 | `/update [<version>]` 先准备并检查前端精确发布依赖图，经确认后升级两端、验证版本，并在失败时补偿恢复。`/update recover` 在原 Host 上恢复中断的事务。官方 Host API 没有独立 Host 启动检查；确认页和结果页会明确要求重启两进程并验证 Host 启动。链接、只读或非 npm 前端安装使用原安装方式升级。 |

`/plugin` 已通过原生 plugin manager 安装、更新、移除和启停 Host bundle；`/settings` 已支持绑定 revision 的表单写入，以及用本地外部编辑器修改实际 Host settings 文档。原始文档保存会取得原生 profile 锁，在锁内比较 revision，再原子替换文件。这只是部分冲突保护：不遵守该锁的外部编辑器仍可能在最后一次 revision 检查后并发写入。冲突时保留编辑草稿供用户检查。插件修改会说明重启边界；取消或过期写入不会静默重试。`/schedule` 等可选功能会说明所需 Host 服务是否缺失。

`/stats` 历史即使只查看当前工作区，也需要 Host 全局授权，因为它可能暴露其他 Session。只有所选 Session 的权限时，只允许读取该 Session 自身的统计；历史请求被拒绝时会明确说明，并且不会开始扫描。

更新从准备依赖到安装、验证和补偿恢复，全程持有同一个跨进程锁。中断的事务保留恢复标记和日志。旧 npm 写入进程仍存活时，恢复会被拒绝；无法确认写入进程是否已启动时，会给出标记文件路径，要求先人工检查再修复。

## 架构与扩展

发布集包含四个包：

| 包 | 职责 |
| --- | --- |
| `@ephemeral-ai/mayfly-host` | 原生 Host composition、持久 Mayfly 投影、生成的 `mayflyHost` Remote 方法，以及 TUI 导入的 DTO 与对话 fold。 |
| `@ephemeral-ai/mayfly` | 独立 TUI：官方 Client transport、Host/Session 选择、功能控制器、renderer、主题和编辑器/会话控制器。公共入口为根入口、`./client` 和 `./bin`；不发布 Host 插件、dsh bundle、patch 或 preset 载荷。 |
| `@ephemeral-ai/mayfly-ui` | 渲染无关的节点契约、builder 和四个 UI service/provider。 |
| `@ephemeral-ai/mayfly-cli` | 统一管理后台 Host 并启动独立 TUI 的全局 CLI。 |

<!-- BEGIN diagram:mayfly-layers -->
<!-- single source: docs/diagrams/mayfly-layers.zh.mmd — edit the .mmd, then `pnpm run diagrams:sync` -->
```mermaid
flowchart TB
    HOST["原生 dsh Host 进程<br/>dsh-base · dsh-web-app · mayfly-host"]
    STATE["原生 Agent · Session · 模型 · 工具<br/>持久 Mayfly 投影"]
    WIRE["官方 Client HTTP/WebSocket<br/>可序列化 Host DTO · 原生文件路由"]
    REMOTE["独立 TUI 进程<br/>HostKey + SessionRef 选择 · 本地功能状态"]
    UI["四项 Mayfly 直接 UI 服务<br/>pane · status · overlay · editor extension"]
    CORE["共享 Mayfly core<br/>唯一 pi-tui · ANSI · 终端 · 宽度 owner"]
    TERM["终端"]

    HOST --> STATE
    STATE <--> WIRE
    WIRE <--> REMOTE
    REMOTE --> UI
    UI --> CORE
    CORE --> TERM
```
<!-- END diagram:mayfly-layers -->

Host 插件是使用原生 dsh service 的普通 Cordis 插件。TUI 插件在前端自己的 Cordis tree 中，通过 `mayflyPanes`、`mayflyStatus`、`mayflyOverlays` 和 `mayflyEditorExtensions` 贡献节点；源码组合把它们传给 `@ephemeral-ai/mayfly/bin` 的 `run(argv, { plugins })`，做法同 `examples/mayfly-ecosystem`。需要 Host 状态时，使用官方 Client/Remote 协议及可序列化 DTO；Agent、Session、Tool Definition、回调和 renderer 对象不跨进程。已移除的进程内 `mayflyCurrentAgent` 和 app/interaction 入口不再是公共扩展 API。当前边界见[架构](docs/mayfly-architecture.md)与[服务边界](docs/mayfly-seams.md)。

## 开发与验证

使用独立 worktree 和 `mayfly-<tag>` profile。运行 `PROFILE=mayfly-<tag> pnpm run dev` 可一键增量构建并拉起 Host 与 TUI。日常开发用 `pnpm run verify:round` 快速迭代，提交 PR 前用 `pnpm run verify:changed`，完整架构门禁用 `pnpm run verify:full`（`pnpm run verify:pack` 可按需本地运行打包与示例检查，CI 会在独立并行 job 中自动执行）。包名 import 解析构建后的 `lib/`；全新 checkout 在运行这类测试前需要构建。

[分体式端到端验证](docs/split-e2e-validation.md)说明了并行的真实 Host/TUI HTTP/WebSocket 与 PTY 回归套件（`pnpm run e2e:smoke` 与 `pnpm run e2e:core`）。

维护边界见 [AGENTS.md](AGENTS.md) 和各包指引。
