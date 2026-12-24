# 对话状态与侧栏同步统一

> 触发：切会话内容延迟/僵住、新建对话延迟、正常新对话显示「临时对话」、左栏状态不点开不更新。
> 结论：不按页面补状态；收口「会话行的唯一实时投影」与「切会话的权威快照」两条主链。

## 一、链路盘点（改造前）

```
引擎权威态（ConversationRegistry / UniversalSession.conversations / 磁盘转录）
  ├─ 活动对话快照 SnapshotPublisher → SnapshotChannel（每 sink 基线）→ snapshot / snapshot_delta
  │     └─ 前端 ChatState.state + cachedStates（switch_cached_state 乐观展示）
  └─ 侧栏行帧 session_rows（按项目整帧）
        ├─ pi：host-frames.cachedScans（扫盘缓存） + session-rows facts
        ├─ 通用引擎：universal/session-rows（store 列表 + 内存草稿）
        └─ MultiEngineBroker.SessionFrameView 按引擎缓存合并 → 前端 ChatState.sessionRows
              └─ splitSessionRows / project-tree / row-status → 左栏；streaming-cues → 未读/提示
```

## 二、根因

1. **行帧不是实时投影**：pi 的 `emitPiShadowSessionRows` 只把内存 fact 挂到「盘上没有的草稿行」，命中盘上缓存后仍用旧标题/条数/时间；`facts()` 不带 `completionPending`，通用引擎也不带 `pending`，且其它项目/其它席位的行帧没有推送。结果状态/标题只能在点开触发扫盘后才更新。
2. **`ephemeral` 与 `persisted` 被混为一谈**：协议 `SessionRow` 没有显式临时场所标记，`rowView.isEphemeral = !row.persisted`。任何未落盘的新对话（包括普通对话首轮前/首轮中）都显示「临时对话」；同时 `startNewChat` 复用空白对话时忽略 ephemeral，普通新建可能接手当前临时空白对话，开启后永远还是临时。
3. **切会话快照可能被丢弃或跳过**：客户端连接层按闭包里的旧 `activeId` 过滤新对话的首批增量；切会话快照可能被 60ms 合帧延后，闸门在「同会话内容未变」时直接 skip，客户端缓存/漏帧后便停在旧内容。旧切换的迟到快照还会覆盖新目标。
4. **启动/导航被重活卡住**：连接初始化先等最近会话 SDK 打开 + 预开 12 个钉住会话才推首屏帧；WS 网关要等插件加载完才排空握手期客户端命令；`list_sessions` 在 broker 里等全部后台引擎挂载；`list_sessions` 默认条数仍是 200，会一次扫 200 份完整转录；切换会话/复用会话每次都触发项目全目录重扫。

## 三、改造后的统一规则

- **单一服务器行投影**：盘上目录只提供身份/地址/分页；内存 fact 覆盖同一 `SessionKey` 的标题、条数、编辑时间、驻留句柄、`ephemeral` 与 activity（streaming / pending / question）。行帧覆盖所有持有对话项目，通用引擎其它席位经 `observe` 收到 `session_rows` 后互相重推。
- **显式 `ephemeral`**：`SessionRow.ephemeral` 只由 `isDraftEphemeral`（pi）/ 非子代理临时草稿（通用）产生；UI 不再用 `!persisted` 推断临时。空白复用要求 `active.ephemeral === 请求的 ephemeral`。
- **切会话 = 权威快照**：`SnapshotPublisher.switchConversation` 标记 `switchPending`，下一次 `request()` 立即强制全量；`emit` 以 product 的 `conversationId` 自愈目标并强制全量（即使调用方漏了 `switchConversation`）。通用引擎 `switchUniversalConversation` / `setUniversalCwd` 强制全量。连接层不再按旧 activeId 丢帧，各域 reducer 按帧内 `conversationId` 校验；导航中的非目标/旧快照只回填缓存。
- **导航与首屏不等重活**：连接期先发布对话/首屏帧（快照、行、设置），SDK 会话打开与历史扫描在后台完成并补权威帧；钉住会话不再预开（它本就是行属性）；握手命令在 attach 完成即排空，不等插件加载；`list_sessions` 不等后台引擎挂载（各引擎挂好自行补推）；默认分页与前端首屏统一为 20，同项目同条数扫盘合并，切会话不再重扫目录。
- **状态变化主动推**：回合开始/结束、队列进出、提问/审批、改名、钉住、新建、切换都会触发 `pushConversations`/`emitConversations`；行帧是侧栏状态的唯一出口。

验证：`server/core/runtime/app/session-rows.test.ts`、`host-frames.test.ts`、`prompt-entry.test.ts`、`server/universal/session-rows.test.ts`、`server/core/runtime/domains/snapshots/publisher.test.ts`、`web/src/features/sidebar/session-row-view.test.ts`、`web/src/state/chat/reducer/{sessions,snapshots}.test.ts`、`server/universal/universal-session.test.ts`（行数棘轮）。
