# 项目大纲

> 按功能定位代码：每个功能只有一个"从这里进去"的入口。**重构进行中**：完整的历史目录树仍在归档区 [archive/directory-reference.md](./archive/directory-reference.md)，每完成一块重构就把结果摘录回本文。设计原则见 [design-philosophy.md](./design-philosophy.md)。

## 1. 顶层分区

| 目录                                                                                      | 角色                                                                                                                              |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `server/`                                                                                 | 运行时 + HTTP/WS 服务：协议、会话、快照、回合、工具、终端、插件、设备中心                                                         |
| `web/src/`                                                                                | 浏览器端 React 应用（`app/` 壳层、`state/` 状态机、`features/` 功能、`components/` UI、`styles/` 样式）                           |
| `desktop/`                                                                                | Electron 桌面壳（窗口、更新、系统集成、内置浏览器主进程）                                                                         |
| `mobile/`                                                                                 | 移动端壳与原生能力                                                                                                                |
| `browser/`                                                                                | 内置浏览器的运行时与渲染层（vault、customize 等）                                                                                 |
| `shared/`                                                                                 | 跨端共享的协议类型、纯函数与常量（协议按域拆在 `protocol-*.ts`，统一出口 `protocol.ts`；提示词模板纯函数在 `prompt-template.ts`） |
| `keel-engine/`                                                                            | 独立 keel 引擎的目标形态（设计稿，见归档 architecture-keel-engine-target.md）                                                     |
| `durable/`                                                                                | durable 引擎实现                                                                                                                  |
| `plugins/` · `plugin-sdk/` · `plugin-registry/` · `extensions/`                           | 插件体系：内置插件、SDK、注册表、扩展                                                                                             |
| `pipelines/`                                                                              | 出包/发布流水线                                                                                                                   |
| `scripts/` · `bin/`                                                                       | 开发脚本与 CLI 入口（`bin/keel.mjs` 是服务生命周期单源）                                                                          |
| `tests/`                                                                                  | `unit/`（vitest）、`integration/`、`browser/`（playwright）、守卫测试                                                             |
| `docs/`                                                                                   | 活文档（本文等 4 份）+ `archive/` 归档                                                                                            |
| `design/`                                                                                 | 设计文档（新功能先写这里）                                                                                                        |
| `themes/` · `locales/` · `assets/` · `artifacts/` · `native/` · `launcher/` · `release*/` | 主题、语言包、素材、原生件、启动器、发布产物                                                                                      |

## 2. 按功能找代码（单源）

| 功能                            | 入口                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| CLI / 服务生命周期 / 自升级     | `bin/keel.mjs`                                                                                    |
| 协议类型（HTTP/WS 消息）        | `shared/protocol.ts`（统一出口；按域拆在 `protocol-*.ts`，已从 server 上收）                      |
| 快照/出帧/多对话并发            | `server/core/runtime/domains/snapshots/channel.ts`                                                |
| 会话退役 / 喂轮                 | `server/core/runtime/session-turns.ts`、`domains/turns/gate.ts`                                   |
| 每轮事实                        | `server/core/runtime/turn-context.ts`                                                             |
| 路径边界 / 投影 / 转录所有权    | `server/core/runtime/path-boundary.ts`                                                            |
| 安全边界（口令/Cookie/Origin）  | `server/auth-throttle.ts`                                                                         |
| 工作区命令队列                  | `server/workspace-queue.ts`                                                                       |
| 终端 PTY / 原生 CLI / bash 接管 | `server/terminal-query.ts`、`server/terminals.ts`                                                 |
| 子代理 / 工作树 / 过户          | `server/core/runtime/app/subagent-settlement.ts`                                                  |
| 通用对话投递 / 渠道会话所有权   | `server/core/runtime/conversation-delivery.ts`（过程/交互/结果信封；`plugin:*` 禁止过户）         |
| 多端共享会话 / 输入控制权租约   | `server/core/runtime/app/shared-conversation.ts`、`server/universal/shared-seat-view.ts`          |
| 工具开关 / 工具提示词           | `server/tool-manager.ts`                                                                          |
| 上下文预算                      | `server/soft-cap.ts`                                                                              |
| 前端 HTTP                       | `web/src/api-client.ts`                                                                           |
| 前端状态机                      | `web/src/state/chat/`（reducer、connection、navigation-ops）                                      |
| 消息列表 / 虚拟窗口             | `web/src/components/MessageList.tsx`、`web/src/features/messages/list/use-lazy-window.ts`         |
| 终端 UI                         | `web/src/components/TerminalPanel.tsx`、`TermXterm.tsx`                                           |
| 侧栏排序                        | `web/src/conversation-order.ts`                                                                   |
| 会话行（一条会话一行）          | `server/session-index.ts`（目录单源）、`server/session-frame.ts`（唯一出帧）、`shared/session.ts` |
| 跨引擎会话目录                  | `server/session-directory.ts`（无落盘索引；冷启动直读引擎存储 + `SessionFrameView` 帧聚合）       |
| 会话驻留 / 租约 / 自动淘汰      | `server/residency.ts`、`server/universal/resident-eviction.ts`（席位巡检）                        |
| 子代理血缘（父子边）            | `server/lineage.ts`                                                                               |
| i18n                            | `web/src/i18n/catalog.ts`                                                                         |

## 3. 目标结构与迁移阶段

```
（目标，参照 keel）
  apps/
    server/  web/  desktop/  mobile/
  packages/
    protocol/      # 协议类型 + 纯函数，server/web 都只依赖它
    runtime-core/  # 引擎/运行时内核（成熟后从 server 抽出）
```

| 阶段    | 内容                                                                                                             | 状态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 0 | 依赖边界守卫测试（web 不得 import server，只减不增的白名单）                                                     | 已完成：根目录 `dependency-boundaries.test.ts`——web→server 白名单 4 个；server↛web；desktop↛web/server；browser/plugin-sdk/extensions↛server/web；modules 只能 type-only 引用组合根                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Phase 1 | 协议与纯函数上收 `shared/`（`protocol.ts`、text-quote、tool-args、审批默认规则、附件卡片契约、canvas 消息判定…） | 已完成：协议簇、文本工具、审批默认规则、设备中心桌面契约、tool-manager、设备中心 Bot/群组协议类型、提示词模板纯函数等已迁 `shared/`，web→server 模块引用清零（`dependency-boundaries.test.ts` 白名单为空）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Phase 2 | `server/index.ts` 拆成组合根 + `modules/<feature>/{service,routes,index}.ts`                                     | 已完成：已抽出 `server/modules/web-static/`、`kernel-boot/`、`request-auth/`、`catalog-sync/`、`http-origin/`、`shutdown/`、`client-push/`、`owner-routing/`、`engine-pool/`、`pi-engine/`、`ws-gateway/`（含 `upgrade.ts` / `hello.ts` / `connection.ts` / `local-commands.ts` / `forward.ts`）、`engine-hooks/`、`http-auth-gate/`、`http-auth-routes/`、`http-assets/`、`http-plugins/`、`http-files/`、`engine-registry/`、`background-boot/`、`plugin-client-ports/`、`plugin-consent/`，`index.ts` 收窄为纯组合根；`universal-session.ts` 与 `device-center/hub.ts`（已拆出 `hub-auth-routes.ts` / `hub-bot-routes.ts` / `hub-blackboard-routes.ts` / `hub-webhook-routes.ts` / `hub-task-routes.ts` / `hub-integration-routes.ts` / `hub-conversation-routes.ts` / `hub-device-routes.ts`）持续按域分层 |
| Phase 3 | workspace 化 `apps/` + `packages/`（可选，Phase 0-2 完成后）                                                     | 未开始                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## 4. 重构前的量化底账

- `server/`：1046 个 TS 文件、约 11.3 万行，371 个文件平铺在根目录。
- `web/src/`：597 个文件，237 个平铺在根目录，179 个在 `components/`。
- 60 个 `web/src` 文件直接 import `server/`。
- 巨型单文件（按行数）：`server/device-center/hub.ts`（3528）、`server/universal/universal-session.ts`（3000）。`shared/protocol.ts` 已按域拆分（出口仍单源）。
- 插件宿主（Phase 4 收口）：入口 `server/plugins.ts`（10 行，只做装配与再导出）→ `server/plugins/` 下 19 个单一职责模块：`contracts.ts`（31 行：共享原语、常量与单向再导出）、`host-contract.ts`（308 行：PluginHost 宿主端口与注册面类型）、`loaded-plugin.ts`（54 行：已加载插件运行态记录）、`effect-stack.ts`（64 行：激活副作用栈）、`events.ts`（328 行：事件分发、登记与 UI 运行时）、`session-tools.ts`（29 行：插件工具同步进会话）、`plugin-diagnostics.ts`（55 行：诊断与日志）、`lifecycle.ts`（276 行：激活/反激活）、`manager-delivery.ts`（55 行：投递账本三元组与统计）、`manager-state.ts`（212 行：共享运行态、工作区上下文与服务注册表）、`http-serving.ts`（141 行：HTTP 请求派发与设置落盘）、`manager-host.ts`（185 行：PluginManagerHost 装配面与标量适配器）、`messaging.ts`（163 行：发送者登记、消息/日志下行与广播去重）、`manager.ts`（336 行：PluginManager 门面/组合根）、`host-assembly.ts`（152 行：activatePlugin 编排并再导出契约）、`activation-host.ts`（195 行：PluginActivationHost 契约、PluginHost 组装与失效守卫）、`activation-preflight.ts`（214 行：manifest/API/requires/engines 预检）、`activation-workspace.ts`（118 行：工作区文件授权边界）、`builtin-sync.ts`（101 行：随包插件同步）。实测：入口 10、最大模块 `manager.ts` 336、总计 3027 行；行数棘轮与分层守卫在 `server/plugins/plugin-split.test.ts`（入口 ≤10、单模块 ≤344、总计 ≤3034、模块数 ≥18，只降不升）。
- `server/universal/` 的分层（Phase 2 已完成）：`server/universal/composition.ts`（677 行，组合根：`composeUniversalSession` 服务装配（含子代理运行态接线）+ `bootstrapUniversalSession` 启动初始化，依赖运行态一律经 host 回读）、`turn-plan.ts`（单轮开场/入站副作用判定纯函数）、`turn-sink.ts`（回合事件 sink）、`turn-send.ts`（发送段 + 工具桥/MCP 注册）、`turn-slash.ts`（斜杠命令段）、`turn-run.ts`（单轮执行编排）、`subagent-runtime.ts`（子代理派发/驱动/停止/等待/交接/通知；位置参数解包点仍只有 `subagentSpawnSpecOf`）、`sandbox-ops.ts`（受管沙盒操作：创建/重置/转永久/导出/差异/写回源项目/销毁，端口 `SandboxOpsHost`）、`page-call-bridge.ts`（页面/手机请求的挂起表，端口 `PageCallBridgeHost`）、`plan-ops.ts`（计划清单增删改与出帧取舍，端口 `PlanOpsHost`）、`tool-introspection.ts`（工具详情/提示词/压缩消息回放，端口 `ToolIntrospectionHost`）、`session-tool-bridge.ts`（工具桥接候选、磁盘技能目录与内部 MCP 工具装配，端口 `SessionToolBridgeHost`）、`preset-ops.ts`（设置预设增删改与分享端口，端口 `PresetOpsHost`）、`snapshot-projection.ts`（`UiState` 快照状态投影，端口 `SnapshotProjectionHost`）、`workspace-ops.ts`（工作区切换/根目录/工作树移除，端口 `WorkspaceOpsHost`）、`market-ops.ts`（MCP/Skill 市场拉取，端口 `MarketOpsHost`）、`session-resources.ts`（斜杠模型列表/技能发现与资源重载，端口 `SessionResourcesHost`）、`model-ops.ts`（模型列表/切换/思考档位/默认模型，端口 `ModelOpsHost`）、`settings-bridge.ts`（设置投影为 `settings_state` 帧与补丁提交，端口 `SettingsBridgeHost`）、`compaction-ops.ts`（压缩生命周期：开始/摘要流入/收尾，端口 `CompactionOpsHost`）、`turn-finalize.ts`（回合收尾：撤回合、结算子代理与用量、关孤儿工具调用、落盘接续，端口 `TurnFinalizeHost`）、`conversation-meta.ts`（重命名/置顶/草稿保存，端口 `ConversationMetaHost`）、`conversation-removal.ts`（删除/收尾对话与项目会话，端口 `ConversationRemovalHost`）、`conversation-branching.ts`（回滚/持久化/分叉/编辑重发，端口 `ConversationBranchingHost`）、`session-list.ts`（左栏会话摘要帧、历史行分页记账与左栏搜索，端口 `SessionListHost`）、`acp-subagent-runtime.ts`（ACP 运行态）、`approval-queue.ts`（工具审批队列：待批表/超时/决议/快照投影，端口 `ApprovalQueueHost`）、`model-registry.ts`（模型目录与上下文窗口解析）、`turn-stats.ts`（统计零值/上下文占用唯一写法/回合成本结算）、`scm-commit-message.ts`（提交信息生成）、`detach-grace.ts`（断开宽限）、`handoff.ts`（跨引擎交接）、`turn-steer.ts`（回合中注入）、`skill-install.ts`（技能文件安装/卸载）、`turn-messages.ts`（流式段收口）、`turn-checkpoint.ts`（回合检查点落盘）、`driver-base.ts`（驱动基类）。`prompt()` 只按 `planTurnOpen` 的结论执行（41 行），`server/universal/universal-session.ts` 只留对外入口（`DispatchSession` 转发 + 状态容器，构造函数 44 行）。

## 5. 测试体系（重构期）

- **`tests-archive/`**：旧全量套件（1569 个测试文件、约 4.95 万行）整体归档，**冻结**：默认不跑、不参与 typecheck、**CI 也不跑**（`.github/workflows/ci.yml` 只剩 `checks` + `unit` 两个 job，`unit` 就是 `npx vitest run` 跑本文件说的新体系）。要回归老套件只能本地手动：`npm run test:browser` / `test:integration` / `test:e2e`（对应配置指向归档路径）。
- **就近测试**：新测试跟被测模块走，`<module>.test.ts` 放在它旁边（参照 keel 的 `src/modules/chat/approval-policy.test.ts`）——**没有 tests/ 目录**。原则：**写一个新功能，就测这个新功能**；守卫测试只钉不变量，不铺全量快照。
- 种子：根目录 `dependency-boundaries.test.ts`（依赖方向守卫，Phase 0）、`ci-workflow.test.ts`（`.github/workflows/*.yml` 守卫：不许再指向归档套件 + 命令里写死的仓库路径必须在场 + `npm run <script>` 必须真存在）、`server/universal/universal-session.test.ts`（行数棘轮：`universal-session.ts` 物理行数只降不升，当前基线 3000；每拆出一块就下调到实测值，禁止上调）。
- 配置：`vitest.config.ts`（include `**/*.test.ts`，排除 `tests-archive/` 与嵌套 node_modules）· `vitest.setup.ts`（chrome.i18n 假实现）· `scripts/hide-windows.mjs`（Windows 子进程窗口预载）· `tsconfig.tests.json` 覆盖全仓测试，各应用 tsconfig 排除 `*.test.ts`。
- `npm test` 只跑新套件；`npm run test:all` 才会连归档套件一起跑。
