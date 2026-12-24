# 会话树导航（/tree）

> 一句话：把当前会话的**条目树**摊开给用户看，点哪条就跳到哪条（含压缩之前、被放弃的分支），跳转可选「先总结被弃路径」。
> 本文只定义模块边界与数据流，不写实现细节；默认单对话体验一个字节都不变，也不新增任何状态容器。

**接口边界一句话**：树只读 `MessageEditSession.allEntries()` / `labelOf()`，导航只调 `MessageEditSession.navigateTree()`；前端只有一份 feature store，**不进 `ChatState`**。

## 一、背景与问题

pi 的 TUI 自带 `/tree`：在会话的条目树里移动叶指针，选中 user 消息会把它的文本放回编辑器，选中其它条目就从那条之后继续；离开分支时可以让模型把被弃路径总结成一条 `branch_summary`。keel issue [#1231](https://github.com/xing-shuyin/keel/issues/1231#issuecomment-7995046903) 要的正是这个：

> "we could go up our history and right click a turn and select 'Rollback to here' and continue a chat and then switch back again to the previous msg we were at or even switch to the turn from before we compacted our session."

> "So this lets us jump to previous point in history while summarizing the turns in between … it's one of Pi's most useful features that is missing in Keel."

现状盘点：

| 能力               | 现状                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 回到某一轮         | **有**：`host:msg-ctx-rollback` → `rollback_session` → [`server/core/runtime/domains/sessions/rollback.ts`](../server/core/runtime/domains/sessions/rollback.ts)（叶指针改到某条目 + 重载） |
| 切回刚才离开的分支 | **没有**：回滚后界面只显示活动分支，被放弃的条目在 UI 上消失了，点不回去                                                                                                                    |
| 跳到压缩之前       | **没有**：`contextEntries()` / `entryIdOf` 都基于压缩感知的上下文，压缩前的消息解析不到、也看不到                                                                                           |
| 总结被跳过的内容   | **没有入口**（`branch_summary` 的序列化与渲染已有：`server/core/runtime/serialize.ts`、`web/src/features/messages/message-helpers.tsx`）                                                    |
| 树视图             | **没有**                                                                                                                                                                                    |

为什么现在做、而且比想象中便宜：SDK 已经把整套导航做成了单源 `AgentSession.navigateTree()`（[`agent-session.d.ts`](../node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts)）：它自己负责在飞校验（流式 / 压缩 / 预检）、条目校验、no-op 判定、分支总结的模型调用、`branchWithSummary` / `branch` / `resetLeaf`、label 落盘、上下文重算（`_refreshFinalizedContext`）、扩展事件（`session_before_tree` / `session_tree`），并返回要回填编辑器的 `editorText`。我们**不重写其中任何一步**，只接一个视图、一个薄域和一层前端。

## 二、方案

### 2.1 产品语义

- **树是条目树**：节点是 session entry（消息、压缩摘要、分支总结、自定义条目），父子关系就是 `parentId`。它不是会话列表，也不是画布上的多条会话（[`2026-12-23-conversation-branch-canvas.md`](./2026-12-23-conversation-branch-canvas.md) 解决的是并行窗格，本文不碰）。
- **只有一个活动位置**：叶指针（`leafId`）。同一时刻界面显示叶链上的那一条。
- 选中一条 **user 消息**：叶移到它的父节点，文本回填输入框；改完提交 = 在原分支旁边长一条新分支（pi 的语义，由 `resolveTreeNavigationTarget()` 决定）。
- 选中 **assistant / 其它条目**：叶移到该条目，输入框不动，从它之后继续。
- **可选总结**：跳转前把「旧叶 → 与新目标的公共祖先」之间的条目交给模型总结，结果作为 `branch_summary` 挂在目标位置；可附一个 label。
- **跳到压缩之前是自然结果**：压缩条目只是叶链上的一个节点。把叶指到它之前的条目后，压缩条目不再在叶链上，上下文自然回到压缩前的完整历史。反过来，点压缩条目之后的节点就又回到压缩后的视图。
- 与另外两个命令的边界：

| 动作                       | 结果                         | 用途                             |
| -------------------------- | ---------------------------- | -------------------------------- |
| `/tree`（本文）            | 同一份转录内移动叶指针       | 回到过去、再切回来、比较几种改法 |
| `fork_session`（已有）     | 派生一份**新转录文件**并切走 | 备选方案要独立成一份会话         |
| `rollback_session`（已有） | 单向截断到某条消息           | 快速丢弃后续内容                 |

### 2.2 分层与模块边界

依赖方向仍是 `shared ← server ← web`。

| 层                                                           | 模块                                                          | 职责                                                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `shared/`                                                    | `protocol-session-tree.ts`                                    | 树 DTO（`SessionTreeView` / `SessionTreeEntry` / `SessionTreeFilter`）+ 导航入参类型；由 `protocol.ts` 统一出口 |
| `shared/`                                                    | `protocol-client-messages.ts` / `protocol-server-messages.ts` | 2 条客户端消息 + 1 条服务端帧（控制面，只有一个）                                                               |
| `server/core/runtime/contracts/turns.ts`                     | `MessageEditSession`                                          | 两个**可选**成员：`allEntries?()`、`navigateTree?()`。缺省 = 该引擎不支持，不假装成功                           |
| `server/core/runtime/adapters/sdk/session-edits.ts`          | SDK 适配                                                      | 把 `SessionManager.getEntries()` / `AgentSession.navigateTree()` 逐项接上，不写编排                             |
| `server/core/runtime/domains/sessions/session-tree-model.ts` | 树模型（纯）                                                  | `buildSessionTree()`：过滤 / 折叠计数 / 活动路径 / 预览 / 标签 / `abandons`；无 IO                              |
| `server/core/runtime/domains/sessions/leaf.ts`               | 叶指针复位                                                    | `restoreLeaf()` 从 `rollback.ts` 上收，回滚与树导航的失败恢复共用一份                                           |
| `server/core/runtime/domains/sessions/tree.ts`               | 树域                                                          | 读树（纯构建 + 过滤）、导航（调窄面、回执、失败恢复叶）；不认识引擎                                             |
| `server/core/runtime/app/session-surface.ts`                 | 装配                                                          | `trees(): SessionTreeHandlers`，与 `forks()` / `rollbacks()` 同一层、同一份 `editorOf`                          |
| `web/src/features/session-tree/`                             | 前端 feature                                                  | store（收帧 / 选中 / 过滤 / 开关）、面板、行、命令；**不进 `ChatState`**                                        |

```
shared/protocol-session-tree.ts
        ↑                     ↑
server/.../contracts/turns.ts → adapters/sdk/session-edits.ts
        ↑
domains/sessions/session-tree-model.ts（纯）
        ↑
domains/sessions/tree.ts  ←  app/session-surface.ts  ←  dispatch（wire）
        ↑
web/src/features/session-tree/  ←  state/chat/frames/session.ts（一行转发）
```

明确**不**复用：工作流画布的数据模型（`CanvasGraph` 是跑智能体的 DAG）、分支画布的工作区（那是多条会话的布局）、`ChatState`（主 reducer 不为树新增任何分支判断）、快照通道（不新建出帧器）。

### 2.3 协议与 DTO

```ts
// shared/protocol-session-tree.ts
export type SessionTreeFilter = "default" | "all" | "user";

export interface SessionTreeEntry {
	id: string;
	kind: "message" | "compaction" | "branch_summary" | "custom" | "other";
	role?: string; // message 条目才有：user / assistant / toolResult …
	preview: string; // 单行，≤ 120 字符
	timestamp?: number;
	label?: string;
	active: boolean; // 在当前叶链（root → leaf）上
	hidden: number; // 被过滤掉的后代数量（UI 显示「+N」）
	abandons: number; // 跳到这条会弃掉多少条（「先总结」的条数，与 SDK 同口径）
	fillsEditor: boolean; // 跳转会把文本回填编辑器（user / 自定义消息）
	children: SessionTreeEntry[];
}

export interface SessionTreeView {
	conversationId: string;
	leafId: string | null; // 树的「当前节点」（叶指针停在 label 元数据上时往上找到第一个真节点）
	supported: boolean; // 会话已开且条目树可读
	canSummarize: boolean; // navigateTree 可用且当前有模型
	total: number; // 转录条目总数（不含 label 元数据）
	depth: number; // 当前叶在第几层（叶链长度，不含 label 元数据）
	filter: SessionTreeFilter;
	roots: SessionTreeEntry[];
}

export interface SessionTreeNavigateResult {
	ok: boolean;
	editorText?: string; // 仅成功且目标要回填编辑器时出现
}
```

消息（只走控制面，不改任何现有帧）：

```ts
// client → server
| { type: "get_session_tree"; conversationId?: string; filter?: SessionTreeFilter }
| { type: "navigate_session_tree"; entryId: string; conversationId?: string; summarize?: boolean; customInstructions?: string; label?: string; filter?: SessionTreeFilter }

// server → client
| { type: "session_tree"; view: SessionTreeView; result?: SessionTreeNavigateResult }
```

- `result` 只在回复导航时出现（`ok` 决定界面关不关面板）——`editorText` 只对 user / 自定义消息有，不能拿它当成功信号。
- 导航消息带 `filter`：回执里那份视图沿用客户端当前口径，不用再发一次读树。
- 不落盘：树是转录的现算视图，工作区文件、客户端状态都不新增字段。
- 载荷有界：默认过滤 + 预览截断；`all` 是用户显式选择的。
- `conversationId` 缺省 = 当前活动对话；服务端只解析本客户端持有的会话，不接受客户端传 `sessionFile`。

### 2.4 服务端：读树

`tree.ts` 的 `getSessionTree(conversationId?, filter?)`：

1. 解析对话 → `editorOf(conversationId)`；会话没开 / 引擎没给条目树 → 回一帧 `supported:false` 的空视图（**恒出帧**，界面才不会一直转圈）。
2. `editor.allEntries()`：原始条目（**不是**压缩感知的 `contextEntries()`），所以压缩前的历史天然在树里。
3. 纯函数 `buildSessionTree({ entries, leafId, filter })`（`session-tree-model.ts`）：
   - 按 `id` 建索引；`parentId` 缺失或指向不存在的条目 → 当成根（与 SDK `getTree()` 同口径）；
   - 子节点按文件顺序（即时间顺序）排列；
   - 叶指针先经 `effectiveLeafId()`：`appendLabelChange` 会把叶推进到 label 条目上，`label` 这类元数据条目本身永远不进视图，往上找到第一个真节点当「当前」；
   - 从该叶沿 `parentId` 上溯得到 `active` 集合；
   - 标签按文件顺序从 `label` 条目解析（后者覆盖前者，空标签 = 清除）贴到目标节点；
   - `abandons` = 旧叶链与目标新叶链（`fillsEditor` 时为父节点）的公共前缀之后剩下多少条，与 SDK `collectEntriesForBranchSummary()` 同口径；
   - `fillsEditor` 与 SDK `resolveTreeNavigationTarget()` 同口径：user 消息 / 自定义消息为真；
   - 过滤后保留的节点挂到**最近的保留祖先**，没有则成根；被丢掉的后代计入 `hidden`；
   - `preview` 从消息内容取第一段文本（string 或 text block），压成单行并截断。
4. 组装 `SessionTreeView`：`supported`、`canSummarize`（`navigateTree` 存在且 `editor.model` 非空）、`total`、`depth`、`leafId`、`filter`、`roots`。

过滤口径（v1，一份实现）：

| 模式      | 可见                                                                                   |
| --------- | -------------------------------------------------------------------------------------- |
| `default` | user / assistant 消息、`compaction`、`branch_summary`、`display === true` 的自定义条目 |
| `all`     | 全部条目                                                                               |
| `user`    | 只有 user 消息（其它节点折叠成 `hidden` 计数）                                         |

`toolResult`、`context_edit`、模型/思考档变更等状态条目在 `default` 下隐藏，`all` 能看到；`label` 条目是元数据，两种口径下都不成节点（值贴在目标上）。

### 2.5 服务端：导航

`navigateSessionTree({ entryId, conversationId?, summarize?, customInstructions?, label?, filter? })`：

1. 解析对话与 `editor`；`editor.navigateTree` 不存在 → 提示「当前引擎不支持会话树」并回执 `result.ok:false`（拒而不抛）。
2. 记住 `previousLeaf = editor.leafId()` 与 `sessionToken()`（跨 await 复核用）。
3. `await editor.navigateTree(entryId, { summarize, customInstructions?, label })` —— **单源**，在飞校验、总结、改叶、label、上下文重算全在 SDK 里。
4. 结果（都回一帧带 `result` 的 `session_tree`）：
   - `cancelled` / `aborted` → 提示「已取消跳转」，`result.ok:false`；
   - 成功 → 先 `flushSnapshot()` 再 `sessionsChanged()`（叶变了 → 非纯追加 → 出全量），回执 `{ ok: true, editorText? }`；
   - 抛错 → 用 `restoreLeaf(editor, previousLeaf)` 把叶指针放回去（与回滚同一份 helper），提示错误原文，`result.ok:false`；
   - 跨 await 会话被切走/换掉 → 不刷快照、不复位新会话的叶，`result.ok:false`。
5. 不清消息队列：跳转不是截断，队列是用户的后续意图；在飞时 SDK 自己会拒绝。

说明与限制（写进文件头注释）：

- 不带总结的跳转**只在本次运行内有效**：`branch()` 只改内存游标，重开文件时叶仍是文件里最后一条。带总结的跳转会落一条 `branch_summary`，重开后仍停在目标分支；跳转后继续对话，新条目成为文件末尾，也就成了下次的默认叶。这与现有 rollback 的口径一致，不新造持久化。
- 多端共享同一会话时，叶指针是会话级状态：与 rollback / fork 一样由 `runWorkspaceCommand` 串行执行，受共享会话控制权租约约束。
- 扩展钩子（`session_before_tree` / `session_tree`）由 SDK 照常触发，插件不用改。

### 2.6 前端

```
web/src/features/session-tree/
  session-tree-store.ts   // 外部 store（同 rollback-state 模式）：open / close / filter / selected / collapsed / summarize / instructions / label / 收帧
  session-tree-layout.ts  // 布局纯函数：渲染顺序、泳道/分支元数据、gutter；另含抽屉宽度夹取与持久化
  SessionTreePanel.tsx    // 面板：过滤、分支图例、SVG 轨道、底部动作（桌面右侧抽屉 / 窄屏底部 sheet）
  SessionTreeRow.tsx      // 一行：头像/图标、分支芯片、工具胶囊、标签、+N、时间、当前徽标、折叠箭头
```

- **帧路由**：`web/src/state/chat/frames/session.ts` 加一行 `session_tree: (_ctx, msg) => receiveSessionTree(msg)`；`receiveSessionTree` 把视图写进 feature store，`result.ok` 且带 `editorText` 时发既有的 `pi-web:fill` 事件（输入框回填的唯一通道）。主 reducer 不参与。
- **入口**：`/tree` 进服务端 `NATIVE_COMMANDS`（`server/slash-commands.ts`，让它进菜单与 `/help`），网页端在 `use-composer-submit.ts` 里与 `/copy` 并列拦截、调 `openSessionTree(conversationId)`（`/copy` 的既有口径）；服务端 `case "tree"` 只是接住不让它漏进模型。`ChatInput` 只按能力位过滤：`treeFork !== true` 时把 `tree` 从菜单里摘掉。消息右键的「查看分支」留到第二步（`ui-slot-catalog.ts` 的 `host:msg-ctx-*`）。
- **面板**：默认全部展开（折叠状态由用户点，存在 store 里）；点击选中，底部「跳转」执行；`canSummarize` 且选中项 `abandons > 0` 时才能勾「先总结」和填 label；勾上「先总结」后多出一行**总结提示词**输入（可选、随跳转发 `customInstructions`，空 = 只用默认提示词，与 pi 的「Summarize with custom prompt」同义）；`supported === false` 显示空态而不是报错。跳转成功后关闭面板，过滤与折叠状态留在 store 里，下次打开沿用；取消/报错保持打开。
- **被折叠的后代**：贴在行尾的极小计数（`+N` 芯片，悬停看说明，点一下切到「全部」），**不再每节点占一整行提示**——长对话里每个 assistant 都藏了工具结果，整行提示会变成一片噪声（issue 现场：912 节点的会话刷满屏「+1 条被折叠」）。
- **头部元信息**：只报节点总数（`{total} 个节点`）。原来的「当前在第 N 层」用的是叶链长度，长对话下就是「第 912 层」，没意义（`depth` 字段仍在，只给「是否跳回根之前」的判据用）。
- **按钮底座**：本仓没有全局 `button` 重置（各组件自带），组件内用 `.session-tree-backdrop :where(button)` 降权重重置（背景 / 边框 / padding / appearance），否则会吃到浏览器默认的灰底凸边（设计稿的 `tokens.css` 有全局重置，所以当时没暴露）。
- **视觉（Git 轨道图口径）**：抽屉用 `color-mix(bg-elev 90%, transparent)` + `backdrop-filter: blur(24px)`（玻璃感）；左侧 gutter 画 SVG 泳道：主干沿泳道 0，分叉处用曲线接到新泳道（每个分支一色，`TREE_BRANCH_COLORS`），节点圆点按类型变大小/空心/菱形；过滤条下是**分支图例**（色点 + 分支名 + 节点数，点一下只看该条分支，再点取消）；侧支就地贴在分叉点旁，行内用分支芯片（有标签用标签，否则通用的「分支」）+ 等宽工具胶囊降噪；主路径文字提亮、被弃分支压暗，选中态是柔和的 `--accent-soft` 色块；「当前」是蓝点胶囊；折叠箭头只在**真分叉**（≥2 个子节点）上出现。
  - 坑：`--text-strong` 只在 `styles.css` 的暗色 `:root` 里定义、主题文件不覆盖它，浅色主题下用它会变成近白色字——统一用 `--text`。
- **长对话的轨道布局**：`buildSessionTreeLayout(roots, collapsed)`（`session-tree-layout.ts`，纯函数）把服务端过滤后的森林摆成渲染顺序：**节点 → 内联子项（工具结果 / 状态条目，同分支同泳道）→ 侧分支（新分支 id + 新色 + 最靠左空闲泳道，分支就地展开在分叉点旁，不落到列表末尾）→ 主干继续**；每棵树重置泳道，第二棵起插入分隔行（`另一棵树 · {名字}` + 节点数/未在当前路径上）。行高固定为单行（随 `--fs-*` 缩放），`SessionTreePanel` 在 `useLayoutEffect` 里量每行中心点重画 SVG 轨道（ResizeObserver 跟进折叠 / 换过滤 / 改宽）；`aria-level` 仍报真实结构层级；行加 `content-visibility: auto`，上千行只渲染视口附近；打开面板 / 换选中时把当前节点滚进视野。
- **抽屉宽度可拖**：左缘拖拽调宽（pointer capture，夹在 340–900 且不超视口），双击还原默认 440，键盘 ←/→ 也能调；宽度记在 `localStorage`（`pi-web-ui:session-tree:width`）。窄屏底部 sheet 宽度恒 100%，拖拽条隐藏。
- **手机端**：底部 sheet（同一个组件，只换容器），一次一个面板。
- **i18n / 样式**：新模块 `web/src/i18n/messages/session-tree/{zh,en}.json`（`catalog.ts` 加一行 import + 一行模块表，`npm run i18n:sync` 同步 12 个语言包）；`web/src/styles/session-tree.css`（面板外壳 + 头部/过滤/图例/底部；`styles.css` 加一行 `@import`），树内容在 `web/src/styles/session-tree-row.css`（由 `session-tree.css` 顶部 `@import`，两个文件都在 600 行内），只用现有 token，浮层走 `useOverlayZIndex()`。

### 2.7 生命周期

| 时机            | 行为                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------- |
| `/tree`         | `open()` → 发 `get_session_tree` → 收 `session_tree` → 渲染（默认选中当前叶）                     |
| 跳转            | 乐观禁用按钮（busy）→ 发 `navigate_session_tree` → 收带 `result` 的帧 → `ok` 才关面板、回填输入框 |
| 取消 / 失败     | 保留面板与选中项，提示原文（`result.ok:false` 只复位 busy）                                       |
| 切换对话 / 引擎 | 关闭面板并清空视图（陈旧树不应被操作）；别的会话的帧直接丢掉                                      |
| 重连            | 面板关闭；下次打开重新请求（服务端现算）                                                          |

### 2.8 集成点清单（耦合预算）

这是本方案对既有代码的**全部**接触点；除此之外的改动都在新文件里。

| 文件                                                                 | 改动                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------- |
| `shared/protocol-session-tree.ts`（新）                              | DTO 与类型                                              |
| `shared/protocol-client-messages.ts` / `protocol-server-messages.ts` | 各 1–2 个联合成员                                       |
| `shared/protocol.ts`                                                 | 1 行 re-export                                          |
| `server/core/runtime/contracts/turns.ts`                             | 2 个可选成员 + 2 个结果类型 + `TurnEntry` 4 个可选字段  |
| `server/core/runtime/adapters/sdk/session-edits.ts`                  | 2 个方法的直通 + `toTurnEntry` 补字段                   |
| `server/core/runtime/domains/sessions/leaf.ts`（新）                 | `restoreLeaf` 从 `rollback.ts` 上收（两份调用共用一份） |
| `server/core/runtime/domains/sessions/rollback.ts`                   | 删本地 `restoreLeaf`，改 import                         |
| `server/core/runtime/domains/sessions/session-tree-model.ts`（新）   | 树模型（纯）                                            |
| `server/core/runtime/domains/sessions/tree.ts`（新）                 | 域实现                                                  |
| `server/core/runtime/domains/sessions/index.ts`                      | 3 个 export                                             |
| `server/core/runtime/app/session-surface.ts`                         | `trees()` + 装配 + 一个可选 `emit` 选项                 |
| `server/core/runtime/app/client-runtime.ts`                          | 1 个 `emit` 直通                                        |
| `server/core/runtime/app/dispatch-handlers.ts`                       | 2 个映射                                                |
| `server/core/runtime/adapters/wire/dispatch-surface.ts`              | 2 个名字（生成器产出）                                  |
| `server/core/runtime/engine-service.ts`                              | 2 个可选方法                                            |
| `server/dispatch-domain-handlers.ts`                                 | 2 个 case                                               |
| `server/slash-commands.ts`                                           | 1 个命令条目 + 1 个 case                                |
| `server/workspace-queue.ts`                                          | 注释里的排队命令清单                                    |
| `web/src/state/chat/frames/session.ts`                               | 1 个帧 handler（一行）                                  |
| `web/src/features/composer/use-composer-submit.ts`                   | 1 个 `/tree` 分支                                       |
| `web/src/components/ChatInput.tsx`                                   | 菜单按 `treeFork` 过滤一行                              |
| `web/src/app/AppModals.tsx`                                          | 渲染 `<SessionTreePanel />`                             |
| `web/src/styles.css` / `i18n/catalog.ts`                             | 各 1 行                                                 |

`treeFork` 能力位复用：树导航和分叉都是「转录支持任意叶」（[`engine-capabilities.ts`](../server/core/contracts/engine-capabilities.ts)），不再加新的能力位；前端按 `treeFork` 决定入口是否出现，服务端的 `supported` 字段是权威兜底。

## 三、成本与取舍

| 备选                                                   | 不选的理由                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| 自己拼 `branch()` + `branchWithSummary()` + 总结提示词 | SDK 的 `navigateTree()` 已是单源，且自带在飞校验、扩展钩子、上下文重算；自己拼一定漂 |
| 把树塞进 `rollback_session`                            | 回滚语义是「丢弃后续」，树是「可逆移动」；混在一起后确认框和提示都没法自洽           |
| 在 `ChatState` 里存树                                  | 主 reducer 会被迫为树加分支判断，违反「主对话一个字节不变」                          |
| 每条分支开一份会话 / 出帧器（画布方案）                | 解决的是并行实时比较，不是 #1231 要的「切回上一条」；成本高一个量级                  |
| 只做线性消息列表（不做树）                             | 被放弃的分支看不见，`switch back` 做不到；压缩前的条目也回不去                       |
| 一次把全部条目原样下发                                 | 大树会把帧撑爆；过滤 + 预览截断已经够用，`all` 留给用户显式选择                      |

已知代价与限制：

- 新增一组控制面消息（向后兼容，老客户端不认识就忽略）。
- 前端多一份 feature store（只覆盖树视图，不复制 `ChatState`）。
- 不带总结的跳转不持久；多端共享会话时跳转是会话级操作。
- 通用引擎（universal）没有条目树：面板显示「不支持」，不影响其它功能。

## 四、不变量与守卫

对照 [`docs/design-philosophy.md`](../docs/design-philosophy.md) §3：

1. **导航单源**：只调 `navigateTree()`，域内不出现 `branch(` / `branchWithSummary(` / 总结提示词。
   - 守卫：`server/core/runtime/domains/sessions/tree.test.ts`（spy 窄面；成功路径断言 `branch` 零调用）。
2. **读树无副作用**：读树不 append、不改叶、不写盘。
   - 守卫：`tree.test.ts`（读树后 `branch / resetLeaf / rebuild` 调用记录全空、不出快照）。
3. **压缩前历史可见**：给定带 `compaction` 的条目序列，树里仍包含它之前的节点。
   - 守卫：`session-tree-model.test.ts` + `tree-sdk.test.ts`（真 SDK `SessionManager` 造的转录：压缩条目在叶链上、更早的节点仍在 `roots` 里）。
4. **失败不改叶**：`navigateTree` 抛错后 `leafId()` 回到调用前的值。
   - 守卫：`tree.test.ts`（`branch` 收到的是跳转前的叶）。
5. **消息解析只有一份**：预览 / 过滤 / 活动路径 / `abandons` / `fillsEditor` 都是服务端纯函数，单测钉住；不在 web 重算。
   - 守卫：`session-tree-model.test.ts`；`session-edits.test.ts` 钉住适配器把原始条目带全（summary / timestamp / label / content）。
6. **不污染主对话**：树帧只进 feature store；feature 不 import `ChatState`。
   - 守卫：`web/src/features/session-tree/session-tree.test.ts` + `dependency-boundaries.test.ts`。
7. **入口单源**：斜杠命令与面板按钮走同一个 `open()`。
   - 守卫：store 单测（重复 open 只多读一次树，不产生第二份状态）。
8. **能力位不说谎**：`treeFork !== true` 时菜单不出现 `tree`；服务端 `supported:false` 时面板渲染空态（不报错、不出 footer）。
   - 守卫：`ChatInput` 的过滤一行 + `tree.test.ts` 的 `supported:false` 两例。
9. **叶子停在元数据条目上也认得出当前节点**：`appendLabelChange` 会把叶推进到 label 条目，树视图往上找到第一个真节点。
   - 守卫：`session-tree-model.test.ts`（`effectiveLeafId`）+ `tree-sdk.test.ts`。
10. **派发接线**：两条消息都被派发层认领；跳转入工作区队列（与 `switch_session` 串行）。
    - 守卫：`server/dispatch-domain-handlers.test.ts`。
11. **行数预算**：每个新文件 ≤ 600 行。

## 五、实施步骤（已落地）

1. **协议与 DTO**：`shared/protocol-session-tree.ts` + 客户端/服务端消息联合 + `protocol.ts` 出口。
2. **窄面与适配**：`MessageEditSession` 两个可选成员、`session-edits.ts` 直通 + `toTurnEntry` 补字段；`leaf.ts` 上收 `restoreLeaf`，`rollback.ts` 改 import；`session-edits.test.ts`。
3. **树模型纯函数**：`session-tree-model.ts`（`buildSessionTree` / `effectiveLeafId` / `entryChain`）；`session-tree-model.test.ts`。
4. **树域与装配**：`domains/sessions/tree.ts`、`session-surface.ts`、`client-runtime.ts`、`dispatch-handlers.ts`、`engine-service.ts`、`dispatch-domain-handlers.ts`、`dispatch-surface.ts`（生成器）；`tree.test.ts`、`tree-sdk.test.ts`、`dispatch-domain-handlers.test.ts`。
5. **前端 store 与帧路由**：`session-tree-store.ts`、`frames/session.ts` 一行；`session-tree.test.ts`。
6. **面板 UI**：`SessionTreePanel.tsx` / `SessionTreeRow.tsx` / `/tree` 命令 / i18n / css / 窄屏 sheet。
7. **收尾**：prettier、`npm run typecheck`、`npm run i18n:sync` + `i18n:check`、相关 vitest；同步活文档。

## 六、已拍板

- 「先总结」默认**关**；每次跳转后复位，总结提示词草稿一并清空。
- 跳转成功后**关闭**面板；过滤与折叠状态保留。
- 选中 user / 自定义消息严格照 pi：叶移到父节点 + 文本回填（`fillsEditor` 由服务端给）。
- 消息右键「查看分支」不在 v1。
- label 只在跳转时附带；单独编辑入口留待后续（要再接 `appendLabelChange`）。
