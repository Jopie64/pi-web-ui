# 分支对话画布（Branch Canvas）

> 一句话：「从一个消息节点分叉出多条独立会话，并在画布里并列查看 / 继续聊」。
> 本文只定义模块边界与数据流，不写实现细节；默认单对话体验一个字节都不变。

**接口边界一句话**：工作区只存结构与布局，`BranchHost` 只接引擎现有能力，`branchId` 是唯一路由键，窗格快照复用主对话的同一份投影与出帧闸。

## 一、背景与问题

现有 `fork_session`（[`server/core/runtime/domains/sessions/fork.ts`](../server/core/runtime/domains/sessions/fork.ts)）已经能「从某条消息派生一份新转录」，但它有两个结构性限制：

1. **派生完立刻切走**：`forkSession` = 建新转录 + `rebind` 到新会话，原对话被置换。用户想「两边都留着、并排比较」时，只能在两个会话之间来回切。
2. **一个连接只有一个活动对话**：`ConversationRegistry` 只有 `activeId`；前端 [`ChatState`](../web/src/state/chat/types.ts) 也只装一份 `UiState`（`cachedStates` 只是切走后的缓存，后台对话不会继续收帧）。

因此现在做不到：

- 从同一个节点分出 A / B / C 三条分支，各自保留自己的上下文与历史，互不干扰；
- 同时看到两条分支的实时输出，并在各自的输入框里继续对话；
- 关掉画布后回到普通对话，原有体验不受影响。

**目标**：新增一个独立的分支对话模块，提供「分支创建 / 切换 / 消息路由 / 多窗格出帧」，前端以画布形式并列展示；默认仍是普通对话，点「同步分支」才进入画布。

**非目标**：

- 不做分支合并、上下文回灌或自动对齐；
- 不把分支做成子代理（分支是用户拥有的普通会话，不是一次性 run）；
- 不替代现有 `fork_session`（单分支快速分叉并切走仍然保留）；
- 不在分支工作区里持久化消息副本（转录仍归引擎）。

## 二、方案

### 2.1 术语与产品语义

| 术语                              | 含义                                                                                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **分支节点（BranchNode）**        | 画布里的一个窗格，对应一条真实会话（`SessionKey`）。                                                                                           |
| **分支工作区（BranchWorkspace）** | 一张画布：节点、父子结构、布局、视口。按「项目 + 引擎」归档。                                                                                  |
| **分叉点（ForkPoint）**           | 父分支里的某条消息 + `before` / `at`。                                                                                                         |
| **同步分支**                      | 入口动作：在当前消息处派生一条新分支，并把画布从单栏切成「源分支 + 新分支」并列实时视图。                                                      |
| **同步发送（mirror）**            | 另一个可选开关：同一句提示词同时发到多条分支。**v1 不做**，协议预留。                                                                          |
| **转录内分支**                    | 单份转录里的 entry 树（[`server/core/runtime/session-branch.ts`](../server/core/runtime/session-branch.ts)）。与本文的「会话分支」不是一回事。 |

「同步」在这里指**视图同步**，不是内容同步：分叉瞬间两份历史相同，之后各自增长、互不覆盖。用户点「同步分支」时，源对话与新分支都保持实时，并列显示。

```
普通对话（默认）
┌──────────────────────────────┐
│  对话 A                       │
│  ├─ 消息 1                    │
│  ├─ 消息 2  ◀── 点「同步分支」 │
│  └─ 消息 3                    │
└──────────────────────────────┘
                 ↓
分支画布（点「同步分支」后）
┌─────────────┐      ┌─────────────┐
│ 分支 A       │─────▶│ 分支 B       │
│ 消息 1..2    │ 分叉 │ 消息 1..2    │
│ [输入框]     │      │ [输入框]     │
└─────────────┘      └─────────────┘
      再点一次 ──▶  ┌─────────────┐
                   │ 分支 C       │
                   │ 消息 1..2    │
                   └─────────────┘
```

### 2.2 分层与模块边界

依赖方向仍然是 `shared ← server ← web`。分支模块只依赖既有单源，不反向依赖主对话状态。

| 层                            | 模块                                                             | 职责                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `shared/`                     | `protocol-branches.ts`                                           | 分支载荷类型 + `BranchWorkspace`；消息变体并入 `ClientMessage` / `ServerMessage` 联合，由 `protocol.ts` 统一出口。 |
| `shared/`                     | `branch-graph.ts`                                                | 纯函数：校验、增删节点、取子树、派生边、自动布局输入。无 IO、无 server/web 依赖。                                  |
| `server/branches/`            | `contracts.ts`                                                   | `BranchHost` 端口、运行时视图、命令类型。                                                                          |
| `server/branches/`            | `branch-store.ts`                                                | 工作区 JSON 的加载 / 原子保存 / rev 冲突。                                                                         |
| `server/branches/`            | `branch-workspace.ts`                                            | 每个客户端一份的工作区会话：打开、分叉、激活、移除、布局、租约。                                                   |
| `server/branches/`            | `branch-views.ts`                                                | 每个分支一条 `SnapshotPublisher` + `SnapshotChannel` 基线；出帧。                                                  |
| `server/branches/`            | `branch-dispatch.ts`                                             | `branch_*` 客户端消息 → 工作区 / `BranchHost` 的唯一路由点。                                                       |
| `server/branches/`            | `pi-host.ts` / `universal-host.ts`                               | 引擎适配：只把既有能力接成 `BranchHost`，不重新实现分叉 / 喂轮 / 投影。                                            |
| `web/src/features/branches/`  | `branch-store.ts`                                                | 独立 reducer：工作区 + 每个窗格的 `UiState` / live 输出 / 工具状态。**不进 `ChatState`**。                         |
| `web/src/features/branches/`  | `branch-frame-router.ts`                                         | 按 `conversationId` 认领会话帧；未认领的仍走主对话。                                                               |
| `web/src/features/branches/`  | `BranchCanvas.tsx` · `BranchNodeCard.tsx` · `BranchComposer.tsx` | 画布、窗格、最小输入框。                                                                                           |
| `web/src/styles/branches.css` | 样式                                                             | 由 `web/src/styles.css` `@import`；只用现有 token。                                                                |

```
shared/branch-graph.ts  ←  server/branches/contracts.ts  ←  web/src/features/branches/branch-store.ts
        ↑                         ↑                                    ↑
shared/protocol-branches.ts   BranchHost（pi / universal）        MessageList + 共享 UiState 类型
                              ├─ SessionSurface.forks()
                              ├─ submitPromptToConversation / prompt(target)
                              └─ SnapshotPublisher + SnapshotChannel
```

**明确不复用工作流画布的数据模型**：`CanvasGraph` / `CanvasOrchestrator` 是「节点跑智能体」的 DAG 工作流；本文是「会话窗格」的布局。两者共享视觉语言（节点、连线、视口），不共享运行态。可复用的只有纯几何函数（见 §2.7）。

### 2.3 数据模型与持久化

```ts
// shared/protocol-branches.ts
export type BranchId = string; // "br-<8hex>"

export interface BranchNode {
	id: BranchId;
	/** 身份单源：engine + 引擎内稳定 id（pi = 转录 uuid；universal = 对话 id）。 */
	session: SessionKey;
	/** 画布结构：父节点在画布里的 id。根节点没有。加载时用会话血缘校验修正。 */
	parentId?: BranchId;
	/** 分叉点：只有非根节点有。messageId 是 UI 消息 id。 */
	fork?: { messageId: string; position: "before" | "at"; at: number };
	/** 纯布局；不带运行态。 */
	layout: { x: number; y: number; width: number; height?: number };
	createdAt: number;
	/** 创建幂等键：网络重试返回同一节点。 */
	requestId?: string;
}

export interface BranchWorkspace {
	version: 1;
	id: string;
	project: string; // 归一化后的 cwd
	engine: EngineId;
	rev: number;
	updatedAt: number;
	viewport: { x: number; y: number; zoom: number };
	nodes: BranchNode[];
}

/** 运行态投影：只出现在内存帧里，永不落盘。 */
export interface BranchRuntimeView {
	branchId: BranchId;
	/** 运行时句柄（pi = c-N）；重启后重新解析，不是身份。 */
	conversationId?: string;
	displayName: string;
	resident: boolean;
	streaming: boolean;
	queued: number;
	pendingQuestion?: boolean;
	pendingApproval?: boolean;
	heldElsewhere?: string;
	missing?: boolean;
}
```

**落盘只存「作者数据」**：节点成员、父子结构、分叉点、布局、视口。消息、上下文、运行态、标题、流式状态一律不存。

| 数据                                   | 位置                                                                                      | 说明                                         |
| -------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------- |
| 分支消息 / 上下文                      | 引擎自己的转录 / 会话存储                                                                 | 分支就是普通会话，复用现有生命周期。         |
| 画布成员与布局                         | `<dataDir>/branches/<sha256(normalizePathKey(project) + "\0" + engine).slice(0,16)>.json` | 原子写；损坏文件按空工作区处理并提示，不抛。 |
| 运行态（streaming / queued / pending） | 内存 `BranchRuntimeView`                                                                  | 每次 `branch_workspace` 帧现算。             |

- **工作区按「项目 + 引擎」隔离**：一个工作区只包含同一引擎的会话，避免跨引擎路由与 `switch_conversation` 换工作区的连锁反应。切引擎时画布关闭并提示。
- **同一转录只有一个持有者**：打开工作区时，若某节点的会话正是当前活动对话，直接绑定主对话句柄，**不再** `openInBackground`（否则撞 #1040「session file already held」）。其余节点才后台打开。
- **身份用 `SessionKey`**（[`shared/session.ts`](../shared/session.ts)），不用 `c-N` 句柄。
- **血缘校验**：创建时同时写引擎的 `parentSession` / `forkFrom` 与画布的 `parentId`。加载时以会话血缘为准修正画布边；父节点不在工作区时该节点按根节点展示。`fork` 点只有画布知道，保留作者数据。
- **上限**：节点 ≤ 12、同时打开的窗格 ≤ 4、深度 ≤ 16、工作区文件 ≤ 256KB。超限拒绝而不是截断。

### 2.4 服务端接口：分支创建、切换、消息路由

#### 2.4.1 端口

分支服务不认识任何具体引擎，只认 `BranchHost`：

```ts
// server/branches/contracts.ts
export interface BranchTarget {
	key: SessionKey;
	conversationId: string;
	title: string;
	cwd: string;
}

export interface BranchHost {
	readonly engine: EngineId;
	/** 在内存 / 目录里找一条会话；找不到 = undefined。 */
	resolve(session: SessionKey): BranchTarget | undefined;
	/** 不抢活动对话地打开（pi：openBackgroundConversation + ensure；universal：loadConversation + 驱动）。 */
	openInBackground(session: SessionKey): Promise<BranchTarget | undefined>;
	/** 复用既有分叉原语，派生后**不激活**。失败必须自行清理新转录。 */
	fork(source: BranchTarget, point: BranchForkPoint): Promise<BranchTarget | undefined>;
	/** 与活动快照同一个投影函数（pi：snapshotStateFor；universal：buildSnapshotStateFor）。 */
	project(target: BranchTarget, rev: number): UiState | null;
	submit(target: BranchTarget, input: BranchPromptInput): Promise<void>;
	abort(target: BranchTarget): Promise<void>;
	retry(target: BranchTarget): Promise<void>;
	editMessage(target: BranchTarget, messageId: string, text: string, attachments?: PromptAttachment[]): Promise<void>;
	deleteMessage(target: BranchTarget, messageId: string): Promise<void>;
	rollback(target: BranchTarget, messageId: string): Promise<void>;
	removeQueued(target: BranchTarget, kind: "steer" | "followUp", text: string, index?: number, id?: string): void;
	setModel?(target: BranchTarget, modelId: string): Promise<void>;
	setThinking?(target: BranchTarget, level: string): void;
	setPlanMode?(target: BranchTarget, enabled: boolean): Promise<void>;
	setDelegateMode?(target: BranchTarget, enabled: boolean): Promise<void>;
	setApprovalPolicy?(target: BranchTarget, allowAll: boolean, categories?: string[]): void;
	/** 唯一允许改变活动对话的方法；其余分支操作一律不碰 activeId。 */
	activate(target: BranchTarget): Promise<void>;
	/** 被别的客户端 / 席位持有（只读查看的判据）。 */
	heldElsewhere?(target: BranchTarget): string | undefined;
	/** 释放驻留（不删盘）。 */
	release?(target: BranchTarget): void;
	deleteSession?(target: BranchTarget): Promise<void>;
}
```

`BranchHost` 是**能力子集**，不是第二套引擎接口：pi 的实现直接调用 `SessionSurface.forks()`、`submitPromptToConversation`、`snapshotStateFor`；universal 的实现调用 `UniversalSession.prompt(..., targetConv)`、`sharedSnapshotState` 的底层投影。缺能力就返回 `unsupported` 并回提示，不假装成功。

#### 2.4.2 工作区会话

```ts
export interface BranchWorkspaceSession {
	open(): Promise<void>;
	closeView(): Promise<void>;
	fork(input: BranchForkInput): Promise<BranchForkResult>;
	prompt(input: BranchPromptInput): Promise<void>;
	command(input: BranchCommandInput): Promise<void>;
	activate(branchId: BranchId, closeView?: boolean): Promise<void>;
	remove(branchId: BranchId, deleteSession?: boolean): Promise<void>;
	saveLayout(patch: BranchLayoutPatch): Promise<void>;
	/** transport 边界唯一的一处 tap：会话帧到达时标记对应分支待刷新。 */
	noteOutboundFrame(msg: ServerMessage): void;
	dispose(): void;
}
```

接线点只有一个：`DispatchSession.branch?: BranchWorkspaceSession`。`ws-gateway` 看到 `branch_*` 就交给它；没有这个属性 = 引擎不支持，回 `branch_notice`。分支模块由此不需要 import 任何引擎运行时。

#### 2.4.3 路由表（关键）

| 操作                                                                                                                        | 目标                                                | 切活动对话？   | 说明                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `branch_fork`                                                                                                               | source → `host.fork`                                | **否**         | 派生后 `openInBackground` + 工作区加节点。                                                                                         |
| `branch_prompt`                                                                                                             | branch → `host.submit`                              | **否**         | pi：`submitPromptToConversation(convId, {controllerId: "branch:<id>"})`；universal：`prompt(..., targetConv, ..., controllerId)`。 |
| `branch_command`（abort / retry / edit / delete / rollback / queue_remove / model / thinking / plan / delegate / approval） | branch → 对应 `host.*`                              | **否**         | 不支持的能力回提示。                                                                                                               |
| `branch_activate`                                                                                                           | branch → `host.activate`                            | **是（唯一）** | 调既有 `switch_conversation` / `switchConversation`。                                                                              |
| `branch_remove`                                                                                                             | 工作区节点 + `host.release`（可选 `deleteSession`） | 否             | 活动分支只摘节点，不 dismiss；`deleteSession` 对活动分支或非叶子分支拒绝。                                                         |
| `branch_layout`                                                                                                             | 只改工作区文件                                      | 否             | rev 校验，冲突回最新工作区。                                                                                                       |

**安全边界**：除 `branch_fork` 的 `sourceConversationId`（必须是本客户端此刻持有的会话）外，分支消息只给 `branchId`，服务端从工作区解析出 `SessionKey` / 对话句柄；**不接受**客户端直接传 `conversationId` / `sessionFile`，避免借分支通道操作别的会话。解析后仍走既有的路径边界 / 转录所有权判定。

#### 2.4.4 创建一条分支（同步分支）

1. `branch_fork { requestId, sourceConversationId | sourceBranchId, messageId?, position? }`。
2. 工作区队列（[`server/workspace-queue.ts`](../server/workspace-queue.ts)）串行执行；同一 `requestId` 已有节点 → 直接返回（幂等）。
3. 解析源会话 → 确保源节点存在（根节点布局）。
4. 源对话在跑 / 压缩 → 拒绝并提示「等这一轮结束再分叉」。
5. `host.fork(source, point)`：
   - pi：`createBranchFile()`（[`session-opener.ts`](../server/core/runtime/adapters/sdk/session-opener.ts)）→ `openBackgroundConversation({ sessionFile })` → `sessions.ensure()`；
   - universal：`forkUniversalSession` 的「创建」段（克隆消息 + 尾部驱动 fork + 保存），**不** `setActiveConversationId`。
6. 失败：删掉新转录 / 新对话，工作区不变；成功：写节点、保存工作区（rev+1）、加租约、建出帧器、推 `branch_workspace` + 首帧全量快照。
7. 返回 `branch_forked { requestId, branchId, workspaceRev }`。

#### 2.4.5 激活与状态所有权转移

`branch_activate` 是唯一改变活动对话的操作。切换前后必须做一次**所有权交接**：

```
激活前：主 ChatState = A，分支窗格 = B
branch_activate(B)
  1. 服务端：为 A 新建分支出帧器（它要从「主」变成「分支」；旧基线不存在，首帧必为全量）
  2. 服务端：销毁 B 的分支出帧器（它要从「分支」变成「主」）；switch_conversation(B)
  3. 客户端：branchStore 丢弃 B 的窗格状态（之后 B 读主 ChatState）
  4. 客户端：A 的窗格等待下一帧全量
激活后：主 ChatState = B，分支窗格 = A
```

不变量：**同一条会话的 `UiState` 同一时刻只存在一个状态容器里**（主 reducer 或 branchStore 之一）。服务端按分支维护独立 `SnapshotChannel` 基线；交接时销毁 / 新建出帧器（等价于基线重置），避免拿旧 `baseRev` 发增量。

#### 2.4.6 驻留、租约与淘汰

- 画布打开时，每条分支都持一个租约：`ResidencyRegistry.open(key, "branch:<workspaceId>")`；淘汰判据把 `branch:` owner 视为受保护（[`server/residency.ts`](../server/residency.ts) 与两个引擎的 `resident-eviction` 宿主各加一个 `isBranchHeld?` 判据）。
- 画布关闭只释放租约，不 dismiss 分支会话；空闲后由现有淘汰策略回收。活动对话永不因分支关闭而被 dismiss。
- 分支工作区里最多 4 个窗格同时驻留；其余节点显示为「未打开」，点开再驻留。

### 2.5 出帧与订阅

**核心思路**：复用 `SnapshotPublisher` + `SnapshotChannel`，每个分支一条独立基线；快照帧带一个可选的 `branchId` 分流标记，其余会话帧按 `conversationId` 分流。

```
                 ┌────────────── 每分支一份 ──────────────┐
会话 A/B/C ──▶ BranchViews
                 ├─ SnapshotPublisher(A) ─ SnapshotChannel(A) ─┐
                 ├─ SnapshotPublisher(B) ─ SnapshotChannel(B) ─┼─▶ 同一 socket
                 └─ SnapshotPublisher(C) ─ SnapshotChannel(C) ─┘
                                                                │
客户端 branch-frame-router ◀───────────────────────────────────┘
   snapshot 带 branchId                → branchStore（未知 branchId 丢弃）
   其余会话帧 conversationId ∈ 分支    → branchStore（按窗格分派）
   其余                                → 主 ChatState（原样）
```

- **投影单源**：`SnapshotPublisher` 的 `build` 用 `runtime.snapshotStateFor(conversationId, rev)`（pi）或 `buildSnapshotStateFor(conv, rev)`（universal）。分支窗格与主对话的 `MessageList` 看到的是同一个 `UiState` 形状。
  - 现状 `snapshotStateFor(convId)` 固定 `rev = 0`，本方案只加一个可选 `rev` 参数，行为不变。
- **每分支一个 `SnapshotPublisher`**：rev、节流、全量/增量判定全部复用，不手写第二套。
- **`BranchTransport`**：`publishSnapshot` 把 product 交给该分支自己的 `SnapshotChannel.push()`，`send` 直接走连接；不经过主 `SnapshotHost`，因此不会污染主对话的基线。`deliver` 在快照帧上补 `branchId`（只加字段，不改帧种类）。
- **tap 点**：pi 在 [`client-assembly.ts`](../server/core/runtime/app/client-assembly.ts) 的 `deliver` 边界包一层 `branch.noteOutboundFrame(msg)`；universal 用 `UniversalSession.observe()`。只观察、不改帧；对分支快照帧不再触发自己（防环）。
- **协议补两个可选字段**：
  - `snapshot` / `snapshot_delta` 增加 `branchId?: BranchId`：只由分支出帧器在 `deliver` 里打标，主对话帧永远不带。客户端据此确定性地把「会整体替换主 state」的快照分流走，不依赖「当前哪些会话算分支」的时序。
  - `tool_status` 增加 `conversationId?`：目前它不带会话 id，分支路由无法判定，而主 reducer 又没有 guard。其余 session 级帧（`message_delta` / `tool_delta` / `plan_updated` / `question_pending` …）已带 `conversationId`。
- **背压**：`SnapshotChannel.push()` 的 `deliver` 返回 `false` 时不提交基线，下一次 flush 自动补全量（既有语义）。

新增帧只有控制面：

```ts
// client → server
| { type: "branch_open" }
| { type: "branch_close_view" }
| { type: "branch_fork"; requestId: string; sourceConversationId?: string; sourceBranchId?: string;
    messageId?: string; position?: "before" | "at" }
| { type: "branch_layout"; baseRev: number; nodes?: { id: BranchId; x: number; y: number; width: number; height?: number }[];
    viewport?: { x: number; y: number; zoom: number } }
| { type: "branch_activate"; branchId: BranchId; closeView?: boolean }
| { type: "branch_remove"; branchId: BranchId; deleteSession?: boolean }
| { type: "branch_prompt"; branchId: BranchId; text: string; attachments?: PromptAttachment[]; queue?: boolean }
| { type: "branch_command"; branchId: BranchId; op: BranchCommandOp; /* op 专属字段 */ }
// server → client
| { type: "branch_workspace"; workspace: BranchWorkspace; runtime: BranchRuntimeView[] }
| { type: "branch_forked"; requestId: string; branchId: BranchId; workspaceRev: number }
| { type: "branch_notice"; branchId?: BranchId; level: "info" | "warning" | "error"; text: string; textEn: string }
| { type: "branch_removed"; branchId: BranchId; sessionDeleted: boolean }
```

`branch_workspace` **先于**该工作区的首帧分支快照发出：客户端要先知道 `conversationId → branchId` 的映射才能分流。

### 2.6 前端状态与帧路由

#### 2.6.1 独立 store

```ts
// web/src/features/branches/branch-store.ts
export interface BranchPaneState {
	branchId: BranchId;
	conversationId: string;
	state: UiState;
	liveOutputs: Map<string, { toolName: string; text: string }>;
	toolStatuses: Map<string, ToolStatus>;
}

export interface BranchViewState {
	status: "closed" | "loading" | "ready" | "error";
	open: boolean;
	workspace: BranchWorkspace | null;
	runtime: Record<BranchId, BranchRuntimeView>;
	focused: BranchId | null;
	panes: Record<BranchId, BranchPaneState>;
	notice: string | null;
}
```

它**不进** `ChatState`，也不 dispatch 主 reducer 的 action。主对话继续用原来的 `useChat` / `reducer`。`useBranchWorkspace` 通过 `chat.registerFrameRouter(router)` 注册分流器；分支模块关闭时路由器恒返回 `false`。

#### 2.6.2 帧路由策略

| 帧                                                                                                                     | 分支认领？                   | 处理                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `snapshot` / `snapshot_delta`                                                                                          | 是（帧上带 `branchId`）      | 分支 reducer 合并到该窗格；未知 `branchId` 丢弃                                                          |
| `message_delta` / `tool_delta` / `tool_status`                                                                         | 是                           | 更新该窗格的 live 输出 / 工具状态                                                                        |
| `plan_updated` / `prompt_queued` / `earlier_messages` / `compacted_messages_result`                                    | 是                           | 分支 reducer 的对应子集                                                                                  |
| `question_pending` / `question_retracted` / `tool_approval_pending` / `tool_approval_resolved` / `global_interactions` | **否（全局）**               | 仍由主交互收件箱处理；窗格只从快照的 `pendingQuestion` / `pendingApprovals` 显示横幅，并刷新所有分支快照 |
| `notice` / `dialog` / `session_rows` / 模型 / 设置 / 终端 / 插件帧                                                     | 否                           | 主路径原样处理                                                                                           |
| 未登记且带分支 `conversationId` 的帧                                                                                   | 认领后丢弃 + `console.debug` | 绝不能漏进主 reducer                                                                                     |

判据只有一句：**带 `branchId` 或分支 `conversationId` 的会话帧，要么由 branchStore 明确处理，要么明确丢弃；只有白名单里的全局交互帧可以回主收件箱。** 主 reducer 不为分支新增任何分支判断。

这里的「分支 `conversationId`」不含主活动对话：主活动对话的帧永远归主 `ChatState`（服务端也不为非活动 → 活动的交接保留旧基线）。

#### 2.6.3 复用主 reducer 的纯合并逻辑

[`web/src/state/chat/reducer/snapshots.ts`](../web/src/state/chat/reducer/snapshots.ts) 里的快照 / 增量合并、[`reducer/messages.ts`](../web/src/state/chat/reducer/messages.ts) 里的 `tool_delta` 累积，都是纯函数。先原样抽到：

- `web/src/state/chat/snapshot-merge.ts`：`applySnapshot(prev, incoming)`、`applySnapshotDelta(prev, delta)`；
- `web/src/features/messages/tool-live-output.ts`：`applyToolDelta(prev, delta)`。

主 reducer 与 branchStore 同时调用这两份。行为等价由现有单测 + 新增分支单测钉住。

#### 2.6.4 状态所有权与生命周期

- 分支 store 只保存**非活动**会话；活动会话永远归主 `ChatState`。`branch_activate` 后丢弃对应窗格状态。
- 画布关闭：丢弃分支 UI 状态、服务端释放分支出帧器与租约；主对话无需 resync（它全程都在收帧）。路由器**不立即失效**：它保留一份「分支会话 id 隔离集」，继续把这些会话的非活动帧丢掉（否则关掉画布后 `tool_delta` / `tool_status` 会漏进主 reducer），直到连接结束；重新打开画布时复用同一集合。
- 重连：`ready` 后分支 store 清空并重发 `branch_open`；服务端重建出帧器 = 全量首帧。
- v1 不做分支级乐观回显：输入后等首帧快照；失败用 `branch_notice` 回执。

### 2.7 画布 UI 与对话展示复用

- **`BranchCanvas`**：视口（拖拽 / 缩放 / 适配）、节点、SVG 贝塞尔连线、缩略图、工具栏（自动布局、从聚焦节点分叉、关闭画布）。交互语言与工作流画布一致，但数据是 `BranchWorkspace`。
- **`BranchNodeCard`**：
  - 头部：标题（来自 `session_rows` 的展示名，不在工作区里再存一份）、引擎徽标、运行态点、分支菜单（设为主对话 / 从此节点分叉 / 关闭子树 / 删除会话）；
  - 主体：`<MessageList state={pane.state} … />`，props 与主界面同形，消息动作传分支绑定回调；`TurnStreamingProvider` 每窗格一份；
  - 底部：`BranchComposer`。
- **`BranchComposer`**：复用 [`ComposerTextArea`](../web/src/features/composer/ComposerTextArea.tsx)，只提供文本、发送、停止、排队指示。v1 不支持斜杠命令（回提示「在主对话执行」）、附件、@ 菜单；草稿复用 `draft_update { sessionId }`，不另建草稿存储。
- **交互层保持单例**：问答 / 审批仍由全局 `QuestionDialog` / `ToolApprovalDialog` 处理，不在每个窗格里复制一份。窗格显示待答横幅，点击聚焦全局对话框。
- **消息动作不泄漏**：[`MessageList`](../web/src/components/MessageList.tsx) / [`use-message-actions.tsx`](../web/src/features/messages/use-message-actions.tsx) 里还有少量 `appSend` 直呼。v1 窗格对这些动作传 `readOnly`（只读查看），保留输入框；v2 引入 `ConversationScope`（`{ conversationId, send }`）后，把这几处 `appSend` 换成 `useConversationSend()`，主对话传全局 send、分支窗格传分支 send，动作才能全量开放。
- **布局**：桌面默认横向树（源在左、子分支在右），节点高约 560px、宽 380–720px，可拖拽缩放；手机端改为纵向堆叠 + 横向 snap，一次只显示一个窗格（画布仍可平移）。
- **i18n / 样式**：所有文案进 `web/src/i18n/catalog.ts`（`branches.*`）；`web/src/styles/branches.css` 只使用现有颜色 / 间距 token，实底文字用 `--accent-contrast`，浮层用 `useOverlayZIndex()`。
- **几何函数复用**：把 [`canvas-p0.ts`](../web/src/components/canvas/canvas-p0.ts) 的 `computeMinimap` / `fitCanvasViewport` / `autoLayout` 参数从 `CanvasNode` 收窄成结构类型 `{ id; x; y; width?; height? }` 与 `{ sourceNodeId; targetNodeId }`，两处画布共用同一份数学。连线渲染器各自保留（分支没有端口 / 连线编辑）。

### 2.8 生命周期

| 时机           | 行为                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 点「同步分支」 | `branch_fork`（隐含 `branch_open`）→ 工作区帧 → 首帧快照 → 画布打开、聚焦新分支输入框。                                                                 |
| 打开已有画布   | `branch_open` → 载入工作区 → 逐节点解析 / 后台打开 → 租约 → 订阅 → 工作区帧 + 全量快照。                                                                |
| 关闭画布       | `branch_close_view` → 丢分支 UI 状态、释放分支出帧器与租约；路由器保留隔离集继续丢弃这些会话的非活动帧；活动对话不变。                                  |
| 设为主对话     | `branch_activate` → 所有权交接 → 主界面切到该会话；可选关闭画布。                                                                                       |
| 刷新 / 重连    | 内存工作区丢；客户端 `ready` 后重新 `branch_open`；服务端全量重发。                                                                                     |
| 引擎切换       | 画布关闭并提示（工作区按引擎隔离）。                                                                                                                    |
| 多端同时打开   | 工作区布局共享；同一分支同一时刻只能由一个客户端持有。后打开的一端显示「在另一处运行」，提供在主对话里附着共享视图的入口。v1 不在画布内做多端共享视图。 |

## 三、成本与取舍

| 备选                                                               | 不选的理由                                                                                                                                      |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 每个窗格开一条 WebSocket                                           | 每窗格一个 `ClientRuntime`：重复的 presence、终端、租约、设置，还会因同一转录多持有者触发 #1040。内存与语义成本都高。                           |
| 直接复用共享会话视图（`SharedViewerRegistry` / `SharedSeatViews`） | 共享视图是「看别人的对话」，一个客户端只有一份，带 readOnly / 控制权交接语义；画布要的是同一客户端内 N 份对等窗格。强行合并会把两件事揉成一件。 |
| 只读 `cachedStates`（切走后的缓存）                                | 后台分支不收帧，不能继续对话，等于静态截图。                                                                                                    |
| 复用工作流 `CanvasGraph`                                           | 节点语义（跑智能体的 DAG）与窗格（会话布局）不同；会被工作区执行器、节点角色、材料协议拖进来。                                                  |
| 给分支帧再套一层 `branch_frame` 信封                               | 每种会话帧都要重复一遍，且 `tool_status` 仍缺 `conversationId`；不如补一个字段 + 客户端按 id 分流。                                             |
| 分叉后同步上下文（两边始终一致）                                   | 与「互不干扰」矛盾；比较 / 并行探索正是要它们独立。                                                                                             |

**已知代价与限制**：

- 前端多一个独立 reducer（但只覆盖会话帧子集，不复制整套 `ChatState`）。
- 协议新增一组控制面消息；`tool_status` 增加可选字段（向后兼容）。
- v1 只做 pi 引擎；universal 通过同一个 `BranchHost` 端口后续接入。
- v1 分支窗格的输入框是精简版，不支持斜杠命令 / 附件 / 完整消息动作。
- 多端同时操作同一分支受既有「一份转录一个持有者」限制；画布内共享视图留到后续。
- 画布打开时最多 4 个驻留分支，避免 N 份会话同时吃内存。

## 四、不变量与守卫

对照 [`docs/design-philosophy.md`](../docs/design-philosophy.md) §3：

1. **身份单源**：分支节点只认 `SessionKey`；`conversationId` 不落盘。
   - 守卫：`server/branches/branch-workspace.test.ts`（重启后按 session 重解析）。
2. **转录单源**：工作区文件不含消息 / 上下文 / 运行态；只存成员、边、分叉点、布局。
   - 守卫：`server/branches/branch-store.test.ts`（序列化键白名单、文件大小上限）。
3. **分叉单源**：分支创建只调用既有 `createBranchFile` / `forkUniversalSession` 的创建段；不出现第二份「复制消息 / 写转录」实现。
   - 守卫：`server/branches/pi-host.test.ts`（spy 既有原语；失败时新转录被清理）。
4. **路由单源**：分支消息只按 `branchId` 解析目标；除 `branch_activate` 外任何分支操作都不调用 `switch_conversation`。
   - 守卫：`server/branches/branch-workspace.test.ts`（activate 之外 switch spy 为 0；未知 branchId 被拒）。
5. **状态所有权唯一**：一条会话的 `UiState` 同一时刻只在主 reducer 或 branchStore 之一；激活时交接。
   - 守卫：`web/src/features/branches/branch-store.test.ts`（activate 丢弃窗格、主快照不被分支认领）。
6. **出帧单源**：每分支复用 `SnapshotPublisher` + `SnapshotChannel`；不手写全量/增量判定。
   - 守卫：`server/branches/branch-views.test.ts`（首帧全量、纯追加增量、baseRev 失配回全量、关闭后不发）。
7. **投影单源**：分支窗格与主对话用同一个 `snapshotStateFor` / `buildSnapshotStateFor`。
   - 守卫：`pi-host.test.ts` / `universal-host.test.ts`（spy 投影函数）。
8. **不污染主对话**：分支帧不得进入主 reducer；分支模块不得 import `ChatState` / `ChatInput`。
   - 守卫：`web/src/features/branches/branch-frame-router.test.ts` + `dependency-boundaries.test.ts` 白名单。
9. **驻留安全**：活动对话不会被分支关闭 / 淘汰；分支打开期间有租约。
   - 守卫：`branch-workspace.test.ts`（close 不 dismiss 活动对话；`isBranchHeld` 为真）。
10. **幂等**：同一 `requestId` 重试不产生第二条会话。
    - 守卫：`branch-workspace.test.ts`（两次 fork 只调一次 host）。
11. **失败可回滚**：分叉失败不留半条分支（转录、对话、节点、租约都不留）。
    - 守卫：`pi-host.test.ts` / `branch-workspace.test.ts`。
12. **行数预算**：每个新文件 ≤ 600 行；画布组件按职责拆分。
    - 守卫：既有行数棘轮 + code review。

## 五、实施步骤

1. **协议与纯模型**：`shared/protocol-branches.ts`、`shared/branch-graph.ts`，并入 `ClientMessage` / `ServerMessage` 联合与 `protocol.ts` 出口；`branch-graph.test.ts`。
2. **服务端工作区骨架**：`contracts.ts`、`branch-store.ts`、`branch-workspace.ts` + 假 host 单测（创建 / 幂等 / 移除 / 布局 / rev 冲突 / 损坏文件 / 上限）。
3. **pi host 适配**：
   - 把 `forkSession` 拆成「创建分支（不激活）」与「激活」两步，原命令 = 两步串联（行为不变）；
   - `snapshotStateFor(convId, rev?)`；
   - `openBackgroundConversation` + `ensure` + 租约；
   - `BranchHost` 实现 + `branch-workspace.test.ts` / `pi-host.test.ts`。
4. **出帧**：`branch-views.ts`（每分支 publisher / channel）、transport tap、`tool_status.conversationId`；`branch-views.test.ts`。
5. **前端 store 与路由**：`branch-store.ts`、`branch-frame-router.ts`、`useBranchWorkspace`；抽 `snapshot-merge.ts` / `tool-live-output.ts`；单测覆盖路由表与所有权交接。
6. **画布 UI**：`BranchCanvas` / `BranchNodeCard` / `BranchComposer` / 布局与样式 / i18n；「同步分支」入口挂在消息动作与顶栏；手机端堆叠。
7. **持久化与恢复**：重连、工作区 rev 冲突、缺失会话、多端「在另一处运行」提示。
8. **universal host**：同一端口接 `UniversalSession`；能力不支持项回提示。
9. **收尾**：`prettier`、`npm run typecheck`、相关 `vitest`；同步 `docs/project-outline.md`、`docs/common-components.md`、`AGENTS.md` 的单源行。

## 六、待确认

- 「同步分支」是否还想要**同步发送**（同一提示词广播到多条分支）？本文按「视图同步」设计，mirror 作为后续独立开关，协议可加 `branch_broadcast` 而不改现有消息。
- 多端同时看同一画布时的共享视图，是否要在画布内做（需要把共享视图从「每客户端一份」扩成「每客户端多份」）？
- 分支窗格是否需要完整 `ChatInput`（附件 / 斜杠命令 / @ 菜单）？这取决于是否先做 `ConversationScope` 与 composer 桥的按窗格命名空间。
