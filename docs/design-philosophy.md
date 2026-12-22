# 项目设计思路

> 本文只放「原则与不变量」。细则在归档区（`docs/archive/`），按主题查 [archive/README.md](./archive/README.md)。本文与归档冲突时以本文为准，并顺手修正归档引用。

## 1. 是什么

pi 编码智能体（`@earendil-works/pi-coding-agent` SDK）的 Web 聊天界面：浏览器对话、文件树、附件、内置终端、模型管理、插件市场、设备中心/群组、画布工作流，外加 Electron 桌面壳与移动端。技术栈：Node（>= 22.19.0）+ Express + `ws` · React 19 + Vite · xterm.js + node-pty · 单文件 `web/src/styles.css`（按 domain 拆成 `web/src/styles/*.css` 引入）。

## 2. 分层与依赖方向

目标（参照 keel 的单一方向）：

```
shared（协议类型 + 纯函数） ← server ← web
```

- `shared/` 只放跨端共享的协议类型与纯函数，**不得** import `server/` 或 `web/`。
- `server/` **不得** import `web/`。
- `web/` 只能依赖 shared 里的协议与纯函数，**不得** import `server/` 的运行时实现（类型也只能走 shared/protocol）。
- `desktop/`、`mobile/`、`browser/` 各自是独立入口，不反向依赖 `web/src` 的业务组件。

**现状**：`web/src` 已不再直接 import `server/` 的模块，边界守卫 `dependency-boundaries.test.ts` 的白名单为空。协议簇与跨端纯函数都在 `shared/`（`protocol.ts` 为统一出口，按域拆在 `protocol-*.ts`：附件/后台/调度/canvas/引擎目录/引擎契约/设备中心/UI/客户端消息/服务端消息/插件/设置等；提示词模板在 `prompt-template.ts`）：新增跨端引用必须先上收，不得直接引 `server/`。迁移顺序与阶段见 [project-outline.md](./project-outline.md)。

## 3. 不变量（能力 → 单源）

每个能力只有一个实现入口；其他地方只做 re-export 或适配：

| 能力                                           | 单源                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| 出帧 / 快照 / 多对话并发                       | `server/core/runtime/domains/snapshots/channel.ts`                    |
| 喂一轮 / 会话退役                              | `server/core/runtime/session-turns.ts` · `domains/turns/gate.ts`      |
| 每轮事实                                       | `server/core/runtime/turn-context.ts`（持久、位置唯一、禁请求期追加） |
| 路径/回包/投影/错误/转录所有权                 | `server/core/runtime/path-boundary.ts`                                |
| 安全边界（loopback/Origin/Cookie/appUrl/口令） | `server/auth-throttle.ts`                                             |
| 前端 HTTP 请求                                 | `web/src/api-client.ts`                                               |
| 工作区命令（set_cwd/new_chat/switch_*/沙盒）   | `server/workspace-queue.ts`（串行 FIFO）                              |
| 终端 PTY 生命周期 / 原生 CLI / bash 接管       | `server/terminal-query.ts` · `server/terminals.ts`                    |
| 子代理 / 工作树 / 过户                         | `server/core/runtime/app/subagent-settlement.ts`                      |
| 上下文预算 / 延迟加载                          | `server/soft-cap.ts` · `server/tool-manager.ts`                       |
| 完整性                                         | `server/core/runtime/versioned-doc.ts`                                |
| 终端防卡死 / 硬超时 / 后台托管                 | `server/bg-tasks/`                                                    |

硬规则（完整细则见归档 [agent-rules.md](./archive/agent-rules.md)）：

- `details` payload ≤ 64KB；服务端返回的 URL 必须包 `appUrl()`；口令表单必须原生 `POST /__pi/auth`。
- 提示词/工具：三处职责分离、纯英文精简；schema 只留字段名/类型；只走结构化槽位；卡片类工具 `exposure="model-only"`。
- 回合收口看最后一条 assistant（`lastAssistantError`）；服务端禁同步子进程（长驻走 `bash({background:true})`，死命令走 `safe-exec`）。
- 前端：实底文字走 `--accent-contrast`；叠栈浮层走 `useOverlayZIndex()`；失效门面拒而不抛。
- 文档：中文单版本（不再维护 `.en.md` / `.zh-TW.md`）；UI 文案必须走 i18n（`web/src/i18n/catalog.ts` + `messages/core/{en,zh}.json`）。

## 4. 数据与持久化

| 数据       | 位置                                                                                      | 读写方                                         |
| ---------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 会话转录   | `~/.keel/keel-sessions/<sessionId>.jsonl`（引擎格式，追加写）                             | 引擎                                           |
| 统一会话   | `~/.keel/universal-sessions/<engine>/<projectHash>/<uconvId>.json`                        | 引擎（读写）/ `SessionDirectory`（冷启动直读） |
| 会话目录   | 不落盘：`server/session-directory.ts` 冷启动直读引擎存储（通用引擎 mtime 缓存 + pi 转录） | server（`SessionDirectory`）                   |
| 输入框草稿 | `~/.keel/composer-drafts.db`（按会话持久化，切工作区不丢）                                | server                                         |
| 客户端状态 | `client-state.json` / localStorage（主题、快捷键、最近会话缓存）                          | web                                            |
| 附件       | 数据目录 `attachments/`、`files/`，消息里只存 `/files/...` URL                            | server                                         |
| 配置       | 环境变量（`server/env-registry.ts` 是注册表，表在 [env-vars.md](./env-vars.md)）          | 全端                                           |

## 5. 新增功能检查清单

- [ ] 它属于哪一层？跨端类型进 `shared`（长期）或先加进 `protocol.ts`，不复制第二份。
- [ ] 这个能力已有单源吗？加到单源文件里，而不是在旁边再写一份。
- [ ] 协议先行：先改 `protocol.ts`，再改 server，再改 web。
- [ ] 出帧走快照通道；喂轮走 turns 门；每轮事实走 `turn-context`。
- [ ] 服务端不跑同步子进程；长驻命令用后台 bash。
- [ ] UI 文案进 i18n；样式遵循 `agent-rules` 红线。
- [ ] 新增可复用组件/工具 → 同步 [common-components.md](./common-components.md)。
- [ ] 新增模块、文件或功能入口 → 同步 [project-outline.md](./project-outline.md)。
- [ ] 有架构取舍或新交互范式 → 先在 [design/](../design/README.md) 写设计稿。
- [ ] 能写守卫测试就别靠自觉；更新「禁令 → 守卫测试」对照。
- [ ] 提交前三连验：`npx prettier --write <改动文件>`、`npm run typecheck`、`npx vitest run <相关单测>`。

## 6. 文档纪律

- `AGENTS.md` 只是热层路由：改什么、去哪读；不堆细则（有体量与死链守卫）。
- `docs/` 只保留四份活文档（本文、README、project-outline、common-components）。
- 归档区只读：历史文档不维护，新结论写回活文档；需要细节时从归档引用。
