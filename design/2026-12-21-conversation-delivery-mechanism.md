> 注：本文中「禁止过户 / 只读共享视图」的部分已被 [`2026-12-22-shared-conversation-control-lease.md`](./2026-12-22-shared-conversation-control-lease.md) 取代：对话所有权留在服务端宿主运行态，多端附着为可写共享视图，只锁「同一时刻只有一个活跃运行 / 一个输入控制端」。

# 通用对话投递机制（过程投递与结果投递）

## 一、背景与问题

### 1.1 现场问题：QQ 会话过户后能接消息但无法回包

当前 `plugin:*` 伪客户端持有的会话在左侧栏「运行中的对话」里展示，用户在 Web 端点击后，前端 [ConversationRow.tsx](file:///Volumes/P/project/pi-web-ui/web/src/features/sidebar/components/ConversationRow.tsx) 会对 `isPseudo` 行直接触发 `take_over_conversation`：

1. [engine-takeover.ts](file:///Volumes/P/project/pi-web-ui/server/core/runtime/app/engine-takeover.ts)（`executeTakeOverConversation`）把会话所有权 `conv.meta.clientId` 从 `plugin:qq:<acct>` 迁给浏览器端 `clientId`（必要时重编 `conv.id`）。
2. [engine-sessions.ts](file:///Volumes/P/project/pi-web-ui/server/core/runtime/app/engine-sessions.ts) 中 `subscribePluginSessionEvents` 在打开会话时把当时的 `clientId` 与 `opened.sessionId`（UUID）写死在闭包中；过户时 `onTransferred` 仅搬迁 `unsubscribers` 句柄，并未同步更新订阅闭包里的 `clientId`。
3. 过户后 QQ 再次收到消息，[chatFromPlugin](file:///Volumes/P/project/pi-web-ui/server/core/runtime/app/plugin-engine-hooks.ts) 会在浏览器 runtime 中找到该会话，返回 `{ clientId: 浏览器clientId, sessionId: conv.meta.sessionFile, ... }`；而会话跑起来后 `subscribePluginSessionEvents` 发出的 `PluginRunEvent`（pi 引擎不带 `runId`）仍携带旧的 `plugin:qq:<acct>` 与 UUID 形态的 `sessionId`。
4. [plugins/qq/index.mjs](file:///Volumes/P/project/pi-web-ui/plugins/qq/index.mjs) 的 `resolveRunKey` / `handleRunEvent` 用 `clientId` 和 `sessionId` 匹配全部落空，事件被静默丢弃——**能起轮但永远回不到 QQ**。

此外，从产品语义上讲，渠道插件（`plugin:qq:*` 等）是无头接入端，会话所有权应当留在插件/服务端。浏览器点开渠道会话的诉求是**直接查看/协同观察**，而不是把所有权过户到某个随时会关闭或刷新的浏览器标签页。

### 1.2 架构根因：有底层重试队列，缺中间「对话 → 渠道」投递编排层

目前系统已有 [DeliveryQueue](file:///Volumes/P/project/pi-web-ui/server/plugin-delivery.ts)（`host.delivery`）负责出站退避重试与死信持久化，但**引擎运行态与渠道插件之间缺少统一的投递编排层**。宿主只通过 [PluginRunEvent](file:///Volumes/P/project/pi-web-ui/server/core/runtime/contracts/plugin.ts) 广播原始内核事件，导致 `qq`、`feishu`、`dingtalk`、`wecom`、`telegram`、`discord` 等十余个渠道插件各自重复实现了一套脆弱的状态机：

- 各自维护 `pendingRuns`、`runIdIndex`、`earlyRunEvents`、`sessionRoutes` 来对齐轮次与目标；
- 各自拼接 `accumulatedText`、清洗内部标记、实现超时安抚（如「任务还在深度执行中」）、格式化失败/中止/无文本结局；
- 一旦发生过户、`clientId` 变化或 `sessionFile` 与 `sessionId` 不同形，各插件都会各自静默丢包。

---

## 二、方案

### 2.1 核心原则

1. **渠道会话只查看、不过户**：`plugin:*` 会话仿照 `scheduler:` 的做法禁止 `takeOverConversation`，Web 端点击直接以只读/观察视图打开，所有权始终留在服务端渠道持有方。
2. **投递绑定跟会话走，与 `clientId` 解耦**：投递路由锚定在稳定的会话身份（`sessionFile` / 宿主分配的 `bindingId`）与轮次句柄（`runId`）上，不依赖易变的 `clientId`。
3. **过程投递与结果投递分级**：宿主统一负责事件聚合、节流、文本收口与结局判定，输出标准化的投递信封（`progress` / `interaction` / `result`），插件只需接入通用投递接口并负责平台侧发送。
4. **下接现有 `DeliveryQueue`**：出站重试、幂等、TTL、死信继续复用 [server/plugin-delivery.ts](file:///Volumes/P/project/pi-web-ui/server/plugin-delivery.ts)，不另起炉灶。

### 2.2 架构与数据流

```mermaid
flowchart LR
    Engine["会话运行态 (pi / universal)"] -->|"原始事件 (agent_start / message / tool / agent_end)"| Router["宿主投递编排层 (ConversationDeliveryRouter)"]
    Router -->|"1. 匹配会话投递绑定 (sessionFile / runId)"| Policy{"投递策略过滤与聚合"}
    Policy -->|"过程投递 (progress: 阶段/工具/长耗时心跳)"| Envelope["标准化投递信封 (DeliveryPayload)"]
    Policy -->|"交互投递 (interaction: ask_user / 审批)"| Envelope
    Policy -->|"结果投递 (result: 终稿 + stopReason)"| Envelope
    Envelope -->|"按 pluginId + channel 入队"| Queue["现有 DeliveryQueue (退避 / 幂等 / 死信)"]
    Queue -->|"调用插件注册的 sender"| Plugin["各渠道插件 (QQ / Feishu / Telegram / ...)"]
    WebUI["Web 端侧栏点击 plugin:*"] -.->|"只读/观察查看 (禁止过户)"| Engine
```

### 2.3 模块边界与单源设计

#### 1. 禁止 `plugin:*` 会话过户，改为直接查看

- **后端单源**：在 [engine-takeover.ts](file:///Volumes/P/project/pi-web-ui/server/core/runtime/app/engine-takeover.ts) 中，与 `ownerId.startsWith("scheduler:")` 对齐，拒绝 `ownerId.startsWith("plugin:")` 的过户请求。
- **前端入口**：在 [ConversationRow.tsx](file:///Volumes/P/project/pi-web-ui/web/src/features/sidebar/components/ConversationRow.tsx) 中，`plugin:*` 行不再发送 `take_over_conversation`，而是走「查看渠道对话」通道（复用或泛化现有 `open_scheduled_conversation` / 共享观察视图机制，直接加载其转录与实时快照）。

#### 2. 宿主投递编排层（`ConversationDeliveryRouter`，单一事实源）

由服务端插件运行时统一持有，替代各插件内部的 `pendingRuns` / `sessionRoutes` / `accumulatedText`：

- **绑定注册（Binding）**：
  - **随请求绑定**：插件调用 `host.chat(req)` 时可附带 `delivery` 配置（`channel`、`target`、`mode`、`progressPolicy`）。宿主在起轮瞬间即把 `(sessionFile, runId) → deliveryBinding` 建好，彻底消除「起轮瞬间早到事件（`earlyRunEvents`）」竞态。
  - **会话级持久化订阅（可选）**：当插件希望「Web 端在同一会话里发消息时也同步回渠道」（原 `webRunTexts` / `sessionRoutes` 逻辑），可按 `sessionFile` 注册持久绑定，无需插件自己猜 `sessionRoutes`。
- **过程投递（Progress Delivery）**：
  - 宿主监听会话事件，按插件声明的 `progressPolicy` 决定是否触发：
    - `silent`：不发过程投递，仅发结果；
    - `milestones`（默认推荐）：长耗时心跳（如超过 `heartbeatMs` 仍未结束时发一次「仍在处理」提示）、关键工具阶段摘要（节流合并，避免刷屏）；
    - `streaming`：按最小间隔（如 `minIntervalMs`）节流推送增量正文/状态，供支持编辑消息的渠道（Telegram / 飞书卡片 / Discord 等）原地更新。
- **交互投递（Interaction Delivery）**：
  - 当会话触发 `ask_user_question` 或工具审批等待时，宿主直接结构化提取问题/选项/操作提示，作为 `kind: "interaction"` 投递给绑定的渠道目标，不再依赖插件自己解析 `argsText` 并全频道广播。
- **结果投递（Result Delivery）**：
  - `agent_end` 时由宿主统一通过 `lastAssistantOutcome` 与最终 assistant 文本收口：
    - 清洗内部标记；
    - 明确区分 `stop`（正常正文或「无文本输出」）、`error`（携带 `errorMessage`）、`aborted`；
    - 生成幂等键（如 `conv:<runId>:result`）投递给插件。

#### 3. 插件接入契约草案（`host-contract.ts`）

插件只需两步即可接入通用投递：

```ts
export type DeliveryKind = "progress" | "interaction" | "result";

export interface ConversationDeliverySpec {
	/** 渠道标识，对应 delivery.register 的 channel */
	channel: string;
	/** 平台侧投递目标（由插件定义、宿主透传），如 { userOpenid, groupOpenid, msgId } */
	target: unknown;
	/** 是否同时订阅同一 sessionFile 上由其他端（如 Web）发起的轮次 */
	followSession?: boolean;
	progress?: {
		mode: "silent" | "milestones" | "streaming";
		/** 超过该毫秒数未结束时触发一次长耗时心跳（仅 milestones/streaming） */
		heartbeatMs?: number;
		/** 过程投递最小间隔，防止触发平台限流 */
		minIntervalMs?: number;
	};
}

export interface ConversationDeliveryPayload {
	kind: DeliveryKind;
	conversationId: string;
	sessionFile?: string;
	runId: string;
	/** 触发来源：插件本轮发起 or 其他端（如 web）发起 */
	source: "plugin" | "external";
	/** progress 细分：heartbeat / tool / delta */
	stage?: "heartbeat" | "tool" | "delta" | "question" | "final";
	text: string;
	stopReason?: "stop" | "toolUse" | "error" | "aborted";
	errorMessage?: string;
	toolName?: string;
	at: number;
}
```

接入方式：

1. 插件启动时调用 `host.delivery.register({ channel: "qq", send: async (item) => { ... } })`（复用现有 `DeliveryQueue`）；
2. 收到平台消息时，调用 `host.chat({ text, sessionId, ..., delivery: { channel: "qq", target: replyTarget, followSession: true, progress: { mode: "milestones", heartbeatMs: 90_000 } } })`；
3. 插件侧原有的 `onRunEvent` 手写状态机可逐步移除（`onRunEvent` 保留给 `run-trace`、`live2d`、`response-speed` 等观测类插件）。

---

## 三、成本与取舍

| 备选方案                                                  | 优点                                                                  | 不选的理由                                                                                            |
| --------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **A. 仅在 `qq/index.mjs` 与 `engine-sessions.ts` 打补丁** | 改动最小，能快速修好 QQ 过户后回包                                    | 其余 10+ 渠道插件仍各自维护 `pendingRuns` / `sessionRoutes`，且浏览器抢占渠道会话所有权的问题依然存在 |
| **B. 通用投递编排层 + 渠道会话禁止过户（本方案）**        | 一处解决所有渠道的关联、过程/结果投递、防丢包与重试；插件代码大幅瘦身 | 需要先在宿主新增 `ConversationDeliveryRouter` 并保持向后兼容                                          |

**兼容性**：`host.onRunEvent` 与不带 `delivery` 参数的 `host.chat` 保持原样，现有插件零破坏，可按渠道逐个迁移（QQ 作为首个试点）。

---

## 四、不变量与守卫

1. **所有权不变量**：`plugin:*` 与 `scheduler:*` 会话永远不能被浏览器 `takeOverConversation` 抢占所有权（单测覆盖 `engine-takeover.ts`）。
2. **绑定必达与不重不漏**：无论 pi 引擎（无引擎 `runId`）还是 universal 引擎（带 `runId`），起轮即绑定，不因 `sessionFile` 与 `sessionId` 格式差异或早到事件丢弃 `result` 投递；同一 `runId` 的 `result` 幂等只投一次。
3. **失败路径可见**：模型失败（`stopReason === "error"`）与中止（`aborted`）必须原样携带原因进入 `result` 信封，绝不降级成「任务已完成」；平台发送瞬时失败走 `DeliveryQueue` 退避重试，不可重试错误立即死信并记录 `lastError`。
4. **守卫测试**：
   - 宿主侧：`ConversationDeliveryRouter` 单元测试（覆盖 `milestones` 心跳、`streaming` 节流、`result` 结局、跨端查看不丢投递）。
   - 插件侧：`plugins/qq/qq-run-outcome.test.ts` 迁移/保留核心回归用例，验证失败轮、中止轮、正常轮的投递行为。

---

## 五、实施步骤

1. **止血与查看解耦（Step 1）**
   - `engine-takeover.ts` 禁止 `plugin:*` 过户；`ConversationRow.tsx` 将 `plugin:*` 行改为直接查看（不抢所有权）。
   - 同步修补 `subscribePluginSessionEvents` 在会话身份与引用更新上的不一致，确保过户前后的历史残留也不丢事件。
2. **宿主通用投递编排层落地（Step 2）**
   - 在 `server/core/runtime/contracts/plugin.ts` 与 `server/plugins/host-contract.ts` 补充 `ConversationDeliverySpec` / `ConversationDeliveryPayload`。
   - 实现 `ConversationDeliveryRouter`，接入 `chatFromPlugin` 与 `subscribePluginSessionEvents`，下接 `DeliveryQueue`。
3. **QQ 插件试点迁移（Step 3）**
   - `plugins/qq/index.mjs` 接入 `chat({ ..., delivery })` + `delivery.register`，移除本地冗余的 `pendingRuns` / `earlyRunEvents` / `sessionRoutes` 关联状态机。
   - 跑通 `npm run typecheck` 与 QQ 相关 Vitest 回归。
4. **其他渠道插件推广（Step 4）**
   - 依次迁移 `feishu`、`wecom`、`dingtalk`、`telegram`、`wechat-ilink` 等渠道插件，并同步更新 `docs/project-outline.md` 与插件开发文档。
