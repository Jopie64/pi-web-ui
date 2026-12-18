<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/hero.svg" />
    <img src="./assets/readme/hero.svg" alt="keel — 为好工作留出空间" width="1200" />
  </picture>
</p>

<h1 align="center">把 AI 编码工作放在一起。</h1>

<p align="center">在浏览器或桌面里，串起对话、工具与协作。</p>

[English](./README.md) · **简体中文** · [繁體中文](./README.zh-TW.md) · [官网](https://xing-shuyin.github.io/pi-web-ui-site/) · [使用文档](https://xing-shuyin.github.io/pi-web-ui-site/docs.html) · [下载](https://github.com/xing-shuyin/keel/releases)

![keel 工作区实录](./assets/readme/workspace.gif)

[观看演示 · MP4](./assets/readme/showcase.mp4)

## 项目所需，就在手边

| 保持工作连贯                                                                                         | 给更多可能留空间                                                                                                           |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **有条理的对话。** 按项目树、智能体与群组组织并行对话，支持安静模式、统一计划面板与随手问。          | **选择适合的引擎。** 支持 pi、Claude Code、Codex、Antigravity、OpenCode、DSH 与 Pi Durable，支持零重启热切换与多引擎聚合。 |
| **对话旁的工具。** 多标签组浏览和编辑文件、预览改动、查看 Git 状态与差异，终端抽屉支持底/左/右停靠。 | **看得见的协作。** 在画布上串联工作，通过 Bot 群组协调任务，连接远程设备。                                                 |
| **顺手的工作区。** 可选主题与语言，适配桌面和移动端布局。                                            | **按需扩展。** 用 Skills、MCP、插件与 UI 扩展补齐自己的工作流。                                                            |

## 两条命令开始

需要 **Node.js 22.19.0 或更高版本**。在你的项目目录中运行：

```bash
npm install -g keel-agent@latest
keel .
```

主命令是 `keel`；`pwu`、`piwebui`、`pi-web-ui` 是兼容别名，所有子命令和选项通用。用 `keel [目录]` 或 `keel start [目录]` 即可在指定项目目录启动。

```bash
keel status                 # 查看已安装服务与运行状态
keel stop                   # 停止已安装的服务
keel restart                # 重启已安装的服务
keel upgrade                # 升级全局安装
keel upgrade --dry-run      # 查看解析出的版本与下载源
keel upgrade --version 0.129.0
```

现有脚本使用的 `keel server start|stop|restart|status` 继续保留，旧 `update` 命令作为 `upgrade` 的别名。版本始终以官方 npm registry 为准，下载按已配置 registry 和受支持镜像依次回退。请在含 `package.json` 的目录中执行 `upgrade`。

默认打开浏览器，地址为 `http://127.0.0.1:8787`。
首次使用，在设置中配置模型提供商、凭据与模型，即可开始对话。

偏好安装包？可以选择 [Electron 桌面版或 Windows 便携包](https://github.com/xing-shuyin/keel/releases)。

[安装指南](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#installation) · [工作台文档](https://xing-shuyin.github.io/pi-web-ui-site/docs.html)

## 不止一种工作方式

用单个对话处理眼前任务，用并行对话展开不同线索，用子代理委派工作。
计划模式、目标模式与审查委派，为不同规模的任务提供组织方式。
工具审批让你在执行过程中检查工具操作。

工作区通过各自的集成支持 **pi、Claude Code、Codex、Antigravity（`agy`）、OpenCode、DSH 与 Pi Durable（`durable`）**，并在同一侧栏聚合各引擎的运行中对话与历史会话，支持零重启热切换。
不同引擎的会话格式、配置、工具和可用控制项有所区别。

在 pi 宿主工作区中，也可以创建原生 CLI 对话，运行本地 `pi`、`claude`、`codex`、`agy`、`opencode` 或已配置的 `dsh` 终端 profile。
这类对话是交互式终端会话，使用 CLI 自身的安装、登录与权限配置；并非所有聊天功能都适用。

[运行模式](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#modes-guide) · [原生 CLI 说明](./docs/archive/architecture-terminal.md#原生-cli-工作台)

## 在同一个工作区切换多个引擎

无需重启服务，即可在 **Pi、Claude Code、Codex、Antigravity（`agy`）、OpenCode、DSH 与 Pi Durable** 之间热切换，并在同一侧栏聚合各引擎的运行中对话与历史会话。

![keel 多引擎对话与配置实录](./assets/readme/engines.gif)

各引擎保留自身的会话格式、模型配置与原生能力，同时共用工作区的文件预览、Git 差异视图、统一计划面板与可停靠终端。

## 连接人、代理与设备

通过设备中心连接其他机器，使用其支持的远程桌面与文件能力。
Bot 群组把设备上的代理带入共享对话，用于协调与任务派发。

通过 **Skills、MCP 与插件**扩展工作区：增加工具、复用指令，或添加自己的界面能力。
可以浏览[社区插件目录](https://github.com/xing-shuyin/pi-web-ui-plugins)，也可以从 [插件 SDK](./plugin-sdk/README.md) 开始。

[设备中心](./docs/archive/device-center.md) · [Bot 群组与协作](./docs/archive/device-collaboration.md) · [MCP 与浏览器工具](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#mcp-and-browser)

## 在合适的地方打开

| 入口                  | 适合的场景                                          |
| --------------------- | --------------------------------------------------- |
| **Web**               | 在浏览器中打开本地工作区，或访问已配置的服务。      |
| **Electron 桌面版**   | 使用带内置浏览器和本地工作流集成的桌面应用。        |
| **Windows 便携版**    | 使用打包好的 Windows 入口；随包组件以发布说明为准。 |
| **后台服务 / Docker** | 在自己的机器或服务器上持续提供工作区。              |

安装应用后，仍需单独配置模型凭据。
远程访问的鉴权与网络入口设置，请按部署文档完成。

[后台服务](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#daemon-service) · [Docker 安装](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#docker-source-install) · [部署指南](./docs/archive/deployment.md) · [CLI 与环境变量](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#cli-and-env)

## 一起开发

从源码运行：

```bash
git clone https://github.com/xing-shuyin/keel.git
cd keel
npm ci
npm run dev
```

默认开发前端地址是 `http://localhost:5173`。
检查、构建和贡献约定见[开发指南](./docs/archive/development.md)，其他主题见[文档索引](./docs/README.md)。

## 交流与反馈

- **QQ 交流群：**1126050727
- **Bug 与功能建议：**[GitHub Issues](https://github.com/xing-shuyin/keel/issues)
- **问题与想法：**[GitHub Discussions](https://github.com/xing-shuyin/keel/discussions)
- **版本更新：**[下载与发布说明](https://github.com/xing-shuyin/keel/releases)

感谢上游 [pi](https://github.com/badlogic/pi-mono) 及其贡献者提供编码智能体基础。

采用 [MIT 许可证](./LICENSE)。
