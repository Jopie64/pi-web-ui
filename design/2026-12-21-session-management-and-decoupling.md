# 会话管理修复与组件解耦方案

## 一、背景与问题

### 1.1 置顶与排序行为不一致（「有时置顶、有时不置顶」）

1. **前端侧栏排序忽略 `pinned`**：
   - 服务端 [`MultiEngineBroker.emitMergedConversations`](../server/multi-engine.ts#L389-L392)、[`emitMergedSessions`](../server/multi-engine.ts#L479-L482) 与 [`UnifiedSessionIndex.listSessions`](../server/unified-sessions.ts#L192-L195) 均将 `pinned` 会话排在最前。
   - 但前端 [`resolveProjectRows`](../web/src/features/sidebar/project-tree.ts#L536-L567) 与 [`buildProjectBlocks`](../web/src/features/sidebar/project-tree.ts#L574-L591) 调用 [`ConversationOrder.sort()`](../web/src/conversation-order.ts#L194-L199) 时，只按 `orderedAt` / `promoted` / `key` 排序，完全不看 `pinned`；[`ProjectsSection.tsx`](../web/src/features/sidebar/components/ProjectsSection.tsx#L644-L649) 仅让 `pinned` 历史行免于 `maxVisible` 分页截断，未将其排到顶部。
   - universal 引擎的 [`UniversalSessionStore.pinConversation`](../server/universal/session-store.ts#L223-L231) 会把磁盘 `conv.updatedAt` 改为 `Date.now()`：无 `editedAt` 的空对话会因 `modified` 临时跳顶一次，有 `editedAt` 的对话则不动；`pi` 引擎的 [`pins.ts`](../server/core/runtime/domains/sessions/pins.ts#L135-L141) 不改时间，老会话钉住后仍留在原位。
2. **打开与新建对话的跳顶路径**：
   - [`sendClientMessage`](../web/src/state/chat/actions/send.ts#L234-L263) 仅在 `prompt` / `terminal_cli_paste` 时调用 [`recordUserPrompt()`](../web/src/conversation-order.ts#L348-L377)，[`frames/session.ts`](../web/src/state/chat/frames/session.ts#L110-L120) 在 `new_chat` 收到空消息快照时调用 `recordUserPrompt()`。
   - 纯打开会话（`switch_session` / `switch_conversation`）不主动提升，但若项目 `scope` 在预热帧阶段尚未 `initialized`，或运行/历史两态的 `editedAt ?? modified` 口径不同，仍会出现偶发重排。

### 1.2 各引擎会话管理与 [`docs/design-philosophy.md`](../docs/design-philosophy.md) 的偏离与 Bug

1. **置顶持久化双写且读写不对称（违反单源原则）**：
   - `pi` 引擎将置顶存在 `client-state.json`（`pinnedSessions`），并在 [`connection-init.ts`](../server/core/runtime/app/connection-init.ts#L231-L260) 启动预开。
   - universal 引擎（[`setUniversalConversationPinned`](../server/universal/conversation-meta.ts#L85-L106)）同时写 `universal-sessions/<engine>/<hash>/<id>.json` 与 `client-state.json`，但**从不读取 `client-state.json` 的 `pinnedSessions`**；且 [`pinConversation`](../server/universal/session-store.ts#L223-L231) 改了磁盘 `updatedAt`，内存态却未同步。
2. **多引擎路由缺少 `ownsSessionFile` 兜底**：
   - [`MultiEngineBroker.resolveSessionEngine`](../server/multi-engine.ts#L557-L589) 兜底调用 `entry.service.ownsSessionFile?.(path)`。仅 `pi`（[`CoreEngine.ownsSessionFile`](../server/core/runtime/app/core-engine.ts#L577)）实现了该接口，[`EngineSeatService`](../server/universal/engine-seat-service.ts#L67) 系列引擎均未实现，导致未进索引/未推帧的后台或新会话被错路由到当前活动引擎。
3. **universal 引擎 `switchSession` 失败后仍发 `phase: "done"`**：
   - [`UniversalSession.switchSession`](../server/universal/universal-session.ts#L1412-L1428) 在 `switchConversation(targetId, false)` 找不到目标时，仍无条件发送 `transition_progress`（`phase: "done"`）。
4. **universal 引擎 `setCwd` 可能激活子代理或他端占用的会话，且内存无淘汰**：
   - [`bootstrapUniversalSession`](../server/universal/composition.ts#L622-L633) 会跳过 `isSubagent` 与 `isHeldElsewhere`；[`setUniversalCwd`](../server/universal/workspace-ops.ts#L70-L76) 直接取 `existing[0]`，可能误激活子代理或另一页面正在写入的会话。
5. **跨引擎索引 `UnifiedSessionIndex` 未读/运行态查询对 `sessionId` 大小写敏感**：
   - [`UnifiedSessionIndex`](../server/unified-sessions.ts#L350-L401) 的 `setUnreadForKeys`、`markUnread`、`findRunningConversation` 将 `keys` 做了 `normalizePathKey`（转小写），但与 `entry.sessionId` / `conv.sessionId` / `conv.id` 直接做原始字符串比对，导致含大写字母的 UUID/ID 在跨通道匹配时漏掉未读标记或运行态命中。

### 1.3 组件耦合过重（违反「一个组件只管一件事」）

| 文件                                                                                                                    |  行数 | 混杂职责                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------- | ----: | ------------------------------------------------------------------------------------------- |
| [`server/universal/universal-session.ts`](../server/universal/universal-session.ts)                                     | 2,716 | 状态容器、生命周期、消息收发、ACP 子会话、模型/工具/计划/工作区/草稿转发及 `*Host` 双向耦合 |
| [`server/client-state.ts`](../server/client-state.ts)                                                                   | 1,572 | 最近项目、全局设置、模型偏好、会话标题、置顶、前端排序持久化、工作区根、tombstone           |
| [`web/src/features/sidebar/components/ProjectsSection.tsx`](../web/src/features/sidebar/components/ProjectsSection.tsx) | 1,107 | 环境过滤、搜索过滤、分页截断、展开缓存、项目拖拽、自定义 CLI API 调用、渲染                 |
| [`server/multi-engine.ts`](../server/multi-engine.ts)                                                                   |   959 | 后台引擎懒挂载、消息串行路由、多引擎帧合并缓存、搜索聚合、上下文 handoff                    |
| [`web/src/features/sidebar/project-tree.ts`](../web/src/features/sidebar/project-tree.ts)                               |   731 | 跨端运行行聚合、行归属兜底、家谱树嵌套、历史计数、项目统计、`ConversationOrder` 副作用      |
| [`web/src/features/sidebar/components/ConversationRow.tsx`](../web/src/features/sidebar/components/ConversationRow.tsx) |   685 | CLI 状态推导、徽章分支、内联操作、菜单触发与展示                                            |

---

## 二、方案

遵循 `shared ← server ← web` 单向依赖与「能力 → 单源」原则，分两条线推进：先修行为 Bug，再按清晰边界拆解耦合模块。

### 2.1 修复会话管理与置顶排序单源

```
服务端 (pi / universal / MultiEngineBroker)
  └─ 不再通过改写 updatedAt 模拟置顶；只维护事实字段 pinned / editedAt / modified
       ↓ (conversations / sessions 帧)
前端 (project-tree.ts + conversation-order.ts)
  └─ 排序单源显式接收 pinned：pinned 优先，其次 orderedAt / promoted / key
```

1. **前端置顶排序单源**：
   - 在 [`ConversationOrderTarget`](../web/src/conversation-order.ts#L6-L17)（或 [`buildProjectBlocks`](../web/src/features/sidebar/project-tree.ts#L574-L591) 的排序比较器）中支持 `pinned?: boolean`，使 `buildProjectBlocks`、`resolveProjectRows` 对同一项目内的运行块与历史块统一按「`pinned` 优先 → `orderedAt` 降序 → `promoted` 降序 → `key` 升序」排序。
   - 保持 `recordUserPrompt()` 仅在真实发送消息 / `new_chat` 时提升 `orderedAt` 与 `promoted`；纯打开会话不改时间。
2. **清除 universal 置顶时间污染与双写**：
   - [`UniversalSessionStore.pinConversation`](../server/universal/session-store.ts#L223-L231) 只更新 `conv.pinned = pinned`，**不再改写 `conv.updatedAt = Date.now()`**。
   - [`setUniversalConversationPinned`](../server/universal/conversation-meta.ts#L85-L106) 停止向 `client-state.json` 双写 `uconv-*` 的 `pinnedSessions`（`universal-sessions` 自身 JSON 已持久化 `pinned`），避免跨存储分叉。
3. **修复 universal `switchSession` 与 `setCwd` 状态机**：
   - [`UniversalSession.switchConversation`](../server/universal/universal-session.ts#L1380-L1410) 返回 `boolean`（是否找到并激活目标）；[`switchSession`](../server/universal/universal-session.ts#L1412-L1428) 仅在成功激活时发 `phase: "done"`，找不到时发 `phase: "error"`。
   - 抽取共享纯函数 `pickInitialUniversalConversation(conversations, isHeldElsewhere)`，让 [`bootstrapUniversalSession`](../server/universal/composition.ts#L622-L633) 与 [`setUniversalCwd`](../server/universal/workspace-ops.ts#L70-L76) 共同避开子代理与他端持有会话。
4. **补齐 `EngineSeatService.ownsSessionFile`**：
   - 在 [`EngineSeatService`](../server/universal/engine-seat-service.ts) 实现 `ownsSessionFile(idOrPath)`（检查本引擎 `UniversalSessionStore` 中是否存在对应 `convId`），让 [`MultiEngineBroker.ownerBySelfDeclaration`](../server/multi-engine.ts#L574-L589) 能识别尚未推帧的 universal 会话。

### 2.2 组件解耦（单一职责拆分）

按「一个组件/模块只管一件事」逐层剥离，保持外部接口不变：

1. **前端侧栏拆分**：
   - 将 [`ProjectsSection.tsx`](../web/src/features/sidebar/components/ProjectsSection.tsx) 拆出：
     - `useProjectFilterAndPagination`（环境过滤、搜索过滤、分页截断与 `everExpanded` 管理）；
     - `useCustomCliActions`（自定义 CLI 列表拉取与删除，不再由树渲染组件直接请求 API）；
     - 项目节点拖拽排序逻辑抽到独立 hook `useProjectDragReorder`。
   - 将 [`ConversationRow.tsx`](../web/src/features/sidebar/components/ConversationRow.tsx) 的状态徽章与内联操作区拆分为纯展示子组件。
2. **服务端 `ClientStateStore` 按域拆分**：
   - 保持 `ClientStateStore` 作为统一门面（或渐进迁移），内部按职责拆为独立小模块：项目记忆（`projects`）、会话元信息与置顶（`session-meta`）、排序账本（`order`）、设置与模型偏好（`settings`）。
3. **服务端 `MultiEngineBroker` 与 `UniversalSession`**：
   - 从 [`MultiEngineBroker`](../server/multi-engine.ts) 抽离「跨引擎搜索聚合」与「会话/对话帧合并器」为纯函数模块，Broker 本体只管生命周期挂载与路由。
   - 从 [`UniversalSession`](../server/universal/universal-session.ts) 继续将 `switchSession` / `switchConversation` / `newChat` 等会话导航逻辑抽离为独立协作者，减少宿主文件体积。

---

## 三、成本与取舍

- **置顶排序放在前端 `project-tree` / `conversation-order` 还是只靠服务端？**
  - 前端同时持有运行行（`conversations`）和历史行（`sessions`），且 [`ConversationOrder`](../web/src/conversation-order.ts) 负责混合排序，因此必须在前端排序层统一认 `pinned`。若只在服务端排，前端 `ConversationOrder.sort()` 仍会把它打乱。
- **universal 引擎是否迁移置顶到 `client-state.json`？**
  - 不迁移。`universal-sessions` 每条会话本就是独立 JSON 文件，`pinned` 原生存在该 JSON 内，停止向 `client-state.json` 双写即可消除冗余与不一致。
- **解耦采用渐进拆分而非推倒重来**：
  - 每次拆分保留现有导出与类型签名，确保每一阶段都能独立通过 `typecheck` 与 `vitest`。

---

## 四、不变量与守卫

对照 [`docs/design-philosophy.md`](../docs/design-philosophy.md) §3：

1. **排序单源不变量**：`pinned` 会话在任何引擎（`pi` / `universal`）中均排在非置顶会话之前；纯打开会话不改 `editedAt` / `orderedAt`。
   - 守卫：新增 `web/src/conversation-order.test.ts` 与 `web/src/features/sidebar/project-tree.test.ts`。
2. **协议与状态机不变量**：`switch_session` 失败时不得发出 `phase: "done"`；`set_cwd` 不得激活子代理或他端持有会话。
   - 守卫：扩展 `server/universal/universal-session.test.ts`。
3. **跨引擎路由不变量**：`EngineSeatService.ownsSessionFile` 能准确识别本引擎持久化的会话，不误路由到当前活动引擎。
   - 守卫：新增/扩展 `server/multi-engine.test.ts`。
4. **分层与渲染纯度不变量**：`shared ← server ← web` 依赖方向不变；`buildProjectTreeModel` 保持无同步写盘副作用；每次修改后通过 `prettier`、`npm run typecheck`、`npx vitest run`。

---

## 五、实施步骤

- **阶段 1（核心 Bug 修复：置顶与排序）**：
  1. 修复 `ConversationOrder.sort()` / `project-tree.ts` 忽略 `pinned` 的问题；
  2. 移除 `UniversalSessionStore.pinConversation` 对 `updatedAt` 的改写，并停止 `setUniversalConversationPinned` 对 `client-state.json` 的双写；
  3. 补充并运行排序与置顶单测。
- **阶段 2（核心 Bug 修复：universal 会话打开 / 切工作区 / 多引擎路由）**：
  1. 修复 `UniversalSession.switchSession` 失败仍报 `done` 的问题；
  2. 统一 `bootstrapUniversalSession` 与 `setUniversalCwd` 的默认会话选择逻辑；
  3. 为 `EngineSeatService` 实现 `ownsSessionFile`；
  4. 补充并运行服务端单测。
- **阶段 3（组件解耦与单一职责拆分）**：
  1. 拆分 `ProjectsSection.tsx` 的过滤/分页/拖拽/自定义 CLI 逻辑到独立 hooks；
  2. 拆分 `MultiEngineBroker` 的合并与搜索纯逻辑；
  3. 拆分 `ClientStateStore` 与 `UniversalSession` 的过重模块；
  4. 全量验证 `typecheck` 与相关 `vitest` 用例，同步更新 [`docs/project-outline.md`](../docs/project-outline.md)。
