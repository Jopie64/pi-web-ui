# 多端共享会话与输入控制权租约（取代会话过户）

## 一、背景与问题

上一版（`2026-12-21-conversation-delivery-mechanism.md`）只在 `plugin:*` 上禁止过户并改成只读共享，但根问题仍在：**对话运行态按 `clientId` 归属**（`ClientRuntime.registry` 挂在某个浏览器标签页或渠道账号下），「过户」（`take_over_conversation` / `executeTakeOverConversation`）会把 `Conversation` 连同打开的会话与转录所有权整体搬到目标运行态。

问题：

- 对话被锁死在某个持有方（渠道账号 / 某个浏览器页）里，别的端想「看并接着聊」必须先抢走所有权；
- 浏览器标签页关闭 / 刷新会连累对话运行态；渠道插件与网页并发输入互相抢所有权；
- 缺一个明确的「同一时刻只有一个活跃运行 / 一个输入控制端」的写锁，单写者只靠「不让别处打开」来间接保证。

## 二、方案

**核心原则：对话所有权留在服务端宿主运行态（不改 `conv.meta.clientId`、不迁移 `Conversation`）；多端是附着（共享视图）；要锁的是本轮运行的输入控制权，而不是「这条会话属于谁」。**

```
宿主运行态（plugin:qq:* / browser-*）持有 Conversation + 打开的唯一 SDK 会话（单写者）
  ├─ 观众 A（浏览器 / 另一标签页 / 移动端）  ── 附着（open_shared_conversation，可写/只读）
  ├─ 观众 B（渠道插件视角 / 其他端）          ── 附着
  └─ 共享视图快照（sharedConversation：owner / conversationId / readOnly / controller）
```

### 2.1 共享附着（读 + 写）

- `SharedViewerRegistry`（`server/core/runtime/app/shared-conversation.ts`）为每个观众维护一条独立出帧基线（`rev` / 内容键 / 消息 id 序列）：宿主运行态任一帧发布（`SnapshotHost.publish`）都会触发 `refreshOwner`，按每个观众的基线推全量/增量——**不要求共享对话是宿主当前活动对话**。
- 共享快照带 `sharedConversation: { owner, conversationId, readOnly, controller? }` 标记；前端依此进入共享视图。
- 观众发来的会话级消息由 `shared-conversation-dispatch.ts` 路由回宿主运行态的**目标对话**（不切宿主活动对话）：
  - `prompt`（`submitPromptToConversation`：目标对话直接喂轮，不走斜杠/委派这些绑定活动对话的分支）；
  - `queue_remove` / `abort` / `retry_last` / `edit_message` / `delete_message` / `rollback_session`；
  - `set_model`（`conversationId` + `remember:false`，只改会话不写宿主项目记忆）/ `set_thinking` / `set_plan_mode` / `set_delegate_mode` / `set_approval_policy`；
  - `get_state` 强制刷新该观众快照；只读观众的所有写操作被拒绝并回 notice。
- 宿主的 notice / 待答问卷 / 工具审批帧同时转给附着观众（`relayOwnerInteraction`），观众作答带 `owner/global` 回到同一等待方。
- 共享帧走连接级 `sendShared`（`CoreEngine.sharedSenders`，绕开多引擎前台过滤）；`ws-gateway` 在共享视图期间丢弃本地运行时的快照/流式帧（按 `sharedConversation` 标记识别，避免不同 runtime 同名 `c-1` 串帧）。

### 2.2 输入控制权租约（写锁）

- `Conversation.controller: { holder, since } | null`：本轮输入控制端，`TurnRunner.start` 在 `beginTurn` 后按 `TurnInput.controllerId` 颁发，`Conversation.endTurn` 自动释放（空闲 = 无控制端，谁都可以发）。
- `TurnInput.controllerId` 由发起端点传入：网页本地 = runtime `clientId`；共享观众 = 观众 `clientId`；渠道插件 = `plugin:<id>:<acct>`。`subscribePluginSessionEvents` 把 `controllerId` 带进 `PluginRunEvent`，投递路由器按 `controllerId` 认领本轮（宿主 runtime 的 `clientId` 可能与真正发起方不同，例如浏览器在 QQ 托管的对话里发言）。
- 发送竞争沿用现有 `TurnSubmission` 语义：`queue=true` → followUp 排队（先到先得）；默认 → 未跑工具时抢占（中止当前轮再开新轮）/ 跑工具中作为 steer 插入同一轮。同一时刻始终只有一个活跃运行。
- `take_over_conversation` 退化为**轻量控制权交接**：附着为可写共享视图 + 可选抢占当前轮（`SharedViewerRegistry.handoff` 中止当前会话并等相位回收），**不迁移对话、不改 `conv.meta.clientId`**。
- `switch_session` 命中别处持有的转录：附着共享视图而不是迁移/拒绝；`navigate_question` 同理附着。
- 侧栏「别处」行点击统一发送 `open_shared_conversation { readOnly:false }`；只读场景（如移动端）仍可传 `readOnly:true`。

## 三、成本与取舍

- **不在每个端各开一份 Session**：转录/SDK 会话仍是宿主运行态里的单写者；共享的是服务端快照与输入路由，不涉及多 writer 转录。
- **不改引擎服务架构**：保留 `ClientRuntime` 作为「宿主运行态」，是在现有代码上最小代价落地「对话在服务端、多端附着」的方式；后续若要彻底去掉「宿主 = 某端 runtime」，需要把会话状态机独立成全局服务（更大重构）。
- **通用引擎（universal / durable / keel 系）**：同样走共享视图（`SharedSeatViews`，`server/universal/shared-seat-view.ts`）：`UniversalSession` 通过 `observe` 暴露广播帧 / 出帧信号（即使闸判定内容未变也会触发，保证宿主非活动对话的实时刷新），观众输入路由回宿主席位的目标对话（不切宿主活动对话）；旧 `takeOverSeatConversation`（先放手再接手）已删除，`takeOverConversation` 退化为可写附着 + 抢占当前轮。该系模型 / 思考档位按席位共享，共享视图里切换会回提示要求到原持有端操作。
- **共享视图暂不支持的**：斜杠命令（不发给模型，回提示到原持有端执行）、`fork_session`（提示到原端操作）、通用引擎的模型 / 思考档位 / 审批策略切换（按席位或不支持，回提示）；终端面板仍属本页自己的 runtime。

## 四、不变量与守卫

1. **所有权不变量**：附着共享视图 / 控制权交接都不迁移 `Conversation`、不改 `conv.meta.clientId`（`shared-conversation.test.ts`）。
2. **单活跃运行 / 单输入控制端**：`Conversation.endTurn` 自动释放 controller；`beginTurn` 后按发起端颁发（`shared-conversation.test.ts`）。
3. **宿主非活动对话也能实时共享**：`refreshOwner` 为每个观众按自身 rev 推增量（`shared-conversation.test.ts`）。
4. **观众写入路由正确**：prompt/abort/queue_remove/model/thinking 走目标对话；只读观众被拒绝（`shared-conversation.test.ts`、`prompt-entry.test.ts`）。
5. **事件身份**：`PluginRunEvent.controllerId` 区分发起端；`chatFromPlugin` 以插件账号为 controllerId（`plugin-engine-hooks.test.ts`）；路由器按 controllerId 匹配（`conversation-delivery.test.ts`）。

## 五、实施步骤（已完成）

1. `Conversation` 控制权租约 + `TurnInput.controllerId` + `TurnRunner` 颁发 / `endTurn` 释放 + 事件 `controllerId`。
2. `SharedViewerRegistry` 重写：可写附着、按观众基线刷新、控制权交接、重连重绑、交互帧转发；`shared-conversation-dispatch` 观众消息路由。
3. `prompt-entry.submitTo` / `DispatchSession` 目标对话接口（prompt / model / thinking / edits / queue_remove）。
4. `CoreEngine`：`takeOverConversation` 改控制权交接、`dispatchSharedConversationMessage`、共享帧走 `sendShared`、notice/交互转发；`session-surface`/`navigateQuestion` 改为附着共享。
5. Web：侧栏行统一打开可写共享视图、共享视图恢复输入框、接管菜单改为控制权交接、审批/问卷跳转走共享视图；`sharedConversation.controller` 进协议与快照。
6. 通用引擎共享视图：`SharedSeatViews`（`server/universal/shared-seat-view.ts`）接入 `EngineSeatService`（open/close/target/dispatch/交互解析/peek/navigate/控制权交接）；`UniversalSession` 增加 `observe` 出帧信号与任意对话快照投影、目标对话 abort/retry/edit/queue_remove、`ActiveUniversalTurn.controllerId`；切会话命中别处持有的对话改回提示从「另一处」附着共享视图。
7. 单测：`shared-conversation.test.ts`、`prompt-entry.test.ts`、`engine-takeover.test.ts`、`plugin-engine-hooks.test.ts`、`conversation-delivery.test.ts`、`server/universal/shared-seat-view.test.ts`。
