# 项目大纲

> 按功能定位代码：每个功能只有一个"从这里进去"的入口。**重构进行中**：完整的历史目录树仍在归档区 [archive/directory-reference.md](./archive/directory-reference.md)，每完成一块重构就把结果摘录回本文。设计原则见 [design-philosophy.md](./design-philosophy.md)。

## 1. 顶层分区

| 目录                                                                                      | 角色                                                                                                    |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `server/`                                                                                 | 运行时 + HTTP/WS 服务：协议、会话、快照、回合、工具、终端、插件、设备中心                               |
| `web/src/`                                                                                | 浏览器端 React 应用（`app/` 壳层、`state/` 状态机、`features/` 功能、`components/` UI、`styles/` 样式） |
| `desktop/`                                                                                | Electron 桌面壳（窗口、更新、系统集成、内置浏览器主进程）                                               |
| `mobile/`                                                                                 | 移动端壳与原生能力                                                                                      |
| `browser/`                                                                                | 内置浏览器的运行时与渲染层（vault、customize 等）                                                       |
| `shared/`                                                                                 | 跨端共享的纯函数与常量（目前只有 8 个杂项，**协议还没上收**）                                           |
| `keel-engine/`                                                                            | 独立 keel 引擎的目标形态（设计稿，见归档 architecture-keel-engine-target.md）                           |
| `durable/`                                                                                | durable 引擎实现                                                                                        |
| `plugins/` · `plugin-sdk/` · `plugin-registry/` · `extensions/`                           | 插件体系：内置插件、SDK、注册表、扩展                                                                   |
| `pipelines/`                                                                              | 出包/发布流水线                                                                                         |
| `scripts/` · `bin/`                                                                       | 开发脚本与 CLI 入口（`bin/keel.mjs` 是服务生命周期单源）                                                |
| `tests/`                                                                                  | `unit/`（vitest）、`integration/`、`browser/`（playwright）、守卫测试                                   |
| `docs/`                                                                                   | 活文档（本文等 4 份）+ `archive/` 归档                                                                  |
| `design/`                                                                                 | 设计文档（新功能先写这里）                                                                              |
| `themes/` · `locales/` · `assets/` · `artifacts/` · `native/` · `launcher/` · `release*/` | 主题、语言包、素材、原生件、启动器、发布产物                                                            |

## 2. 按功能找代码（单源）

| 功能                            | 入口                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| CLI / 服务生命周期 / 自升级     | `bin/keel.mjs`                                                                            |
| 协议类型（HTTP/WS 消息）        | `shared/protocol.ts`（已从 server 上收）                                                  |
| 快照/出帧/多对话并发            | `server/core/runtime/domains/snapshots/channel.ts`                                        |
| 会话退役 / 喂轮                 | `server/core/runtime/session-turns.ts`、`domains/turns/gate.ts`                           |
| 每轮事实                        | `server/core/runtime/turn-context.ts`                                                     |
| 路径边界 / 投影 / 转录所有权    | `server/core/runtime/path-boundary.ts`                                                    |
| 安全边界（口令/Cookie/Origin）  | `server/auth-throttle.ts`                                                                 |
| 工作区命令队列                  | `server/workspace-queue.ts`                                                               |
| 终端 PTY / 原生 CLI / bash 接管 | `server/terminal-query.ts`、`server/terminals.ts`                                         |
| 子代理 / 工作树 / 过户          | `server/core/runtime/app/subagent-settlement.ts`                                          |
| 工具开关 / 工具提示词           | `server/tool-manager.ts`                                                                  |
| 上下文预算                      | `server/soft-cap.ts`                                                                      |
| 前端 HTTP                       | `web/src/api-client.ts`                                                                   |
| 前端状态机                      | `web/src/state/chat/`（reducer、connection、navigation-ops）                              |
| 消息列表 / 虚拟窗口             | `web/src/components/MessageList.tsx`、`web/src/features/messages/list/use-lazy-window.ts` |
| 终端 UI                         | `web/src/components/TerminalPanel.tsx`、`TermXterm.tsx`                                   |
| 侧栏排序                        | `web/src/conversation-order.ts`                                                           |
| i18n                            | `web/src/i18n/catalog.ts`                                                                 |

## 3. 目标结构与迁移阶段

```
（目标，参照 keel）
  apps/
    server/  web/  desktop/  mobile/
  packages/
    protocol/      # 协议类型 + 纯函数，server/web 都只依赖它
    runtime-core/  # 引擎/运行时内核（成熟后从 server 抽出）
```

| 阶段    | 内容                                                                                                             | 状态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 0 | 依赖边界守卫测试（web 不得 import server，只减不增的白名单）                                                     | 已完成：根目录 `dependency-boundaries.test.ts`——web→server 白名单 4 个；server↛web；desktop↛web/server；browser/plugin-sdk/extensions↛server/web；modules 只能 type-only 引用组合根                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Phase 1 | 协议与纯函数上收 `shared/`（`protocol.ts`、text-quote、tool-args、审批默认规则、附件卡片契约、canvas 消息判定…） | 进行中：协议簇、文本工具、审批默认规则、设备中心桌面契约、tool-manager 等已迁 `shared/`，web→server 模块引用 41→3（剩余均为缠着运行时实例的模块，随 Phase 2 处理）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Phase 2 | `server/index.ts` 拆成组合根 + `modules/<feature>/{service,routes,index}.ts`                                     | 进行中：已抽出 `server/modules/web-static/`（静态资源 + 诊断页）、`kernel-boot/`（数据目录锁）、`request-auth/`（口令/会话校验）、`catalog-sync/`（插件/主题目录预同步）、`http-origin/`（Host/Origin 校验）、`shutdown/`（信号处理与资源释放顺序）、`client-push/`（带背压的广播单源）、`owner-routing/`（跨引擎回执与拒绝）、`engine-pool/`（ACP 系引擎实例池：懒建 + socket 补记 + 静默 + hook 接线）、`pi-engine/`（pi 内核 CoreEngine 装配面）、`ws-gateway/`（1348 行 WS 连接处理：握手/鉴权/分发/断开清理）、`engine-hooks/`（插件/推送/设备中心/调度器接线）、`http-auth-gate/`（口令/会话校验与 401 回执）、`http-auth-routes/`（setup 页 + 登录表单 + 会话换取/查看/注销/吊销）、`http-assets/`（主题/语言包/目录创建/主题 CSS 路由）、`http-plugins/`（插件 API/代理/前端与共享 SDK 文件）、`http-files/`（附件/文件/预览/office 媒体/后台任务日志与 stdin/文件管理器配置）、`engine-registry/`（`ensureEngine` 引擎分派与 pi 内核装配入口）、`background-boot/`（启动期后台执行者登记）、`plugin-client-ports/`（插件客户端能力端口）、`plugin-consent/`（插件授权/权限/DOM 同意状态机），`index.ts` 5082→1062 行；新模块一律放 `server/modules/<feature>/index.ts`，组合根只做组装 |
| Phase 3 | workspace 化 `apps/` + `packages/`（可选，Phase 0-2 完成后）                                                     | 未开始                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## 4. 重构前的量化底账

- `server/`：1046 个 TS 文件、约 11.3 万行，371 个文件平铺在根目录。
- `web/src/`：597 个文件，237 个平铺在根目录，179 个在 `components/`。
- 60 个 `web/src` 文件直接 import `server/`。
- 巨型单文件（按行数）：`server/plugins.ts`（5303）、`server/universal/universal-session.ts`（4373）、`server/device-center/hub.ts`（4312）、`shared/protocol.ts`（3975）。
- `server/universal/` 的分层（Phase 2 已完成）：`server/universal/composition.ts`（677 行，组合根：`composeUniversalSession` 服务装配（含子代理运行态接线）+ `bootstrapUniversalSession` 启动初始化，依赖运行态一律经 host 回读）、`turn-plan.ts`（单轮开场/入站副作用判定纯函数）、`turn-sink.ts`（回合事件 sink）、`turn-send.ts`（发送段 + 工具桥/MCP 注册）、`turn-slash.ts`（斜杠命令段）、`turn-run.ts`（单轮执行编排）、`subagent-runtime.ts`（子代理派发/驱动/停止/等待/交接/通知；位置参数解包点仍只有 `subagentSpawnSpecOf`）、`acp-subagent-runtime.ts`（ACP 运行态）、`driver-base.ts`（驱动基类）。`prompt()` 只按 `planTurnOpen` 的结论执行（41 行），`server/universal/universal-session.ts` 只留对外入口（`DispatchSession` 转发 + 状态容器，构造函数 44 行）。

## 5. 测试体系（重构期）

- **`tests-archive/`**：旧全量套件（1569 个测试文件、约 4.95 万行）整体归档，**冻结**：默认不跑、不参与 typecheck。显式跑归档时用 `npm run test:browser` / `test:integration` / `test:e2e`（对应配置已指向归档路径）。
- **就近测试**：新测试跟被测模块走，`<module>.test.ts` 放在它旁边（参照 keel 的 `src/modules/chat/approval-policy.test.ts`）——**没有 tests/ 目录**。原则：**写一个新功能，就测这个新功能**；守卫测试只钉不变量，不铺全量快照。
- 种子：根目录 `dependency-boundaries.test.ts`（依赖方向守卫，Phase 0）、`server/universal/universal-session.test.ts`（行数棘轮：`universal-session.ts` 物理行数只降不升，当前基线 4373；每拆出一块就下调到实测值，禁止上调）。
- 配置：`vitest.config.ts`（include `**/*.test.ts`，排除 `tests-archive/` 与嵌套 node_modules）· `vitest.setup.ts`（chrome.i18n 假实现）· `scripts/hide-windows.mjs`（Windows 子进程窗口预载）· `tsconfig.tests.json` 覆盖全仓测试，各应用 tsconfig 排除 `*.test.ts`。
- `npm test` 只跑新套件；`npm run test:all` 才会连归档套件一起跑。
