# 会话行模型统一（一条会话 = 一行 = 一个 Session）

> 状态：设计稿（未实施）。触发：PR #1226（子代理栈收尾）与 #1227（通用引擎会话懒加载）在 6 个文件重叠、3 个真冲突。
> 读完 §0 就能知道「要做出什么东西」；§2 是给实现者看的细节。

## 零、一分钟看懂

### 0.1 要做什么（一句话）

> **侧栏要画的每一行，由服务端算好一个数组（身份 + 元数据 + 驻留 + 血缘 + 运行态）；前端只管分组、排序、画。**

现在不是这样。现在是：

```
                      ┌─ conversations 帧（内存里的对话：id / title / isStreaming / rowKind …）
服务端 ── 各自推导 ──┤
                      └─ sessions 帧     （盘上的会话：path / displayName / subagentChildCount …）
                              ↓
                前端：把两条帧按"身份"配对（session-identity）
                      → 判断哪条该画成"打开行"、哪条画成"历史行"（ownsOpenRow）
                      → 去重（claimed）
                      → 数子代理（attachHistorySubagentCounts：三处来源求并集）
                      → 分族排序（buildProjectBlocks）
                      → 画
```

之后是这样：

```
服务端：SessionIndex（盘 + 内存 → 一份行目录）
        ResidencyRegistry（谁在内存里）
        LineageIndex（父子边）
          ↓ 合成
        SessionRow[]  ── sessions 帧（一条会话 = 一个对象）──▶  前端：按 key 存起来 → 分组 → 排序 → 画
          ↑
        另有一帧只描述"当前打开那条的正文"（消息、模型、提问…），与"行"无关
```

**要删掉的就是上面那 5 个前端步骤 + 服务端对应的 3 套记账。**

### 0.2 同一行数据：现在 vs 之后

现在（同一条会话在两条帧里是两种形状，靠 `session-identity.ts` 认出来是同一条）：

```jsonc
// conversations 帧（内存侧）
{ "id": "conv-abc", "title": "修登录", "cwd": "/proj", "isStreaming": false, "isSubagent": false,
  "sessionFile": "/Users/u/.keel/keel-sessions/2026-12-20_8f3a....jsonl",
  "rowKind": "history", "pinned": false, "messageCount": 42 }

// sessions 帧（磁盘侧）
{ "path": "/Users/u/.keel/keel-sessions/2026-12-20_8f3a....jsonl", "displayName": "修登录",
  "firstMessage": "帮我看下登录", "messageCount": 42, "modified": 1766380000000,
  "subagentChildCount": 2, "pinned": false }
```

之后（一条会话一个对象，不再需要配对）：

```jsonc
// sessions 帧（唯一一帧）
{
	"key": { "engine": "pi", "id": "8f3a....-uuid" },
	"project": "/proj",
	"title": "修登录",
	"displayName": "修登录",
	"firstMessage": "帮我看下登录",
	"messageCount": 42,
	"modified": 1766380000000,
	"editedAt": 1766380000000,
	"pinned": false,
	"persisted": true,
	"resident": true,
	"activity": { "unread": true },
	"lineage": { "parent": null, "depth": 0, "childCount": 2 },
	"badges": { "nativeCli": false },
}
```

### 0.3 你会看到的界面变化

| 变化                                                   | 说明                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| **没有「打开行 / 历史行」两种行**                      | 一条会话一行；「打开 / 历史」拆回三个属性（`persisted` / `resident` / `running`），见 §1.5 |
| **没有「打开 / 历史」徽标**                            | 一行就是一行（#1227 的 `loaded` 徽标不做，理由见 §2.8）                                    |
| **删除按钮恒在，不与「关闭」切换**                     | 关闭（释放内存）留在右键菜单；资源回收由服务端自动淘汰（§2.8）                             |
| **点一条旧会话，它不会跳到列表顶部，也不会多出一行**   | 它就是同一行，只是变成当前激活（`resident` 变了）                                          |
| **子代理数字一定准**                                   | 服务端按父子边算一次；客户端不再做三源并集                                                 |
| 其余视觉行为（排序、置顶、折叠、未读、别处运行、徽标） | **不变**——`conversation-order.ts` 仍是排序单源                                             |

---

## 一、背景与问题

### 1.1 侧栏要满足的需求

| #   | 需求                                                | 现状实现                                                                      |
| --- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| R1  | 每个项目一列会话（打开过的 + 盘上的）               | **两条帧** `conversations` + `sessions`，服务端记账，客户端再合               |
| R2  | 标出「打开 / 历史」，能关闭（放内存）或删除         | `rowKind`；#1227 又加 `loaded`（评估见 §1.4）                                 |
| R3  | 子代理挂在父行下、缩进、折叠、计数徽标              | 三份血缘记录 + 三份身份归一化 + 客户端并集计数                                |
| R4  | 运行态叠加（streaming / 排队 / 提问 / 未读 / 别处） | 叠在 `ConversationSummary` 上                                                 |
| R5  | 排序（用户编辑时间、置顶、稳定 key）                | [`conversation-order.ts`](../web/src/conversation-order.ts)（唯一干净的单源） |
| R6  | 徽标（引擎、渠道、native CLI、fork / handoff）      | `SessionSummary` 与 `ConversationSummary` 各一半                              |
| R7  | 搜索、分页、项目分组、活动计数                      | 分页在 `historyRowsPage`，分组计数在 `project-tree.ts`                        |

### 1.2 现状：同一事实被推导多次

- **两条帧**：`conversations`（[`history/frame.ts#L272`](../server/core/runtime/domains/history/frame.ts#L272)、[`session-list.ts#L141`](../server/universal/session-list.ts#L141)）+ `sessions`（[`frame.ts#L95`](../server/core/runtime/domains/history/frame.ts#L95)、[`session-list.ts#L183`](../server/universal/session-list.ts#L183)）。两个引擎各发两条。
- **传输态记账**：[`SentHistoryRows`](../server/universal/history-rows.ts#L53)（universal）与 [`HistoryRoots`](../server/core/runtime/app/history-roots.ts#L9)（pi）各记一份「这一页真发过哪些 id」，再把 `hasHistoryRow: host.sentHistory().sentFor(cwd).has(c.id)` 喂回 [`conversationRowKind`](../shared/conversation-rows.ts#L47)（[`session-list.ts#L130`](../server/universal/session-list.ts#L130)）。
- **客户端再判一次**：[`ownsOpenRow`](../web/src/features/sidebar/project-tree.ts#L265)（`rowKind` → `hasDiskRow` 两条路）+ `claimed` 索引再防一次重复。
- **行归属被推导 3 次**：规则在 [`shared/conversation-rows.ts`](../shared/conversation-rows.ts)，pi 侧在 [`history/rows.ts`](../server/core/runtime/domains/history/rows.ts)（已有一套 `ConversationRow` + `openIds` 模型），universal 侧在 [`session-list.ts`](../server/universal/session-list.ts) + [`history-rows.ts`](../server/universal/history-rows.ts)，客户端 [`project-tree.ts`](../web/src/features/sidebar/project-tree.ts) 再合一次。
- **身份归一化单源被绕过三次**：[`session-identity.ts`](../web/src/session-identity.ts#L41) 明确写着「认身份只允许走这里」，但 [`project-tree.ts#L285`](../web/src/features/sidebar/project-tree.ts#L285) 另写了 `subagentKeyPath` + `sessionLinkKeysOf`（`f:` / `id:` 前缀），#1226 又加 `identityOfSubagentChild`（`u:` / `i:` 前缀）。
- **血缘三份记录 + 三个计数字段**：转录 `keel/subagent-child` 登记、会话文件 `parentId`、运行行 `parentId`；对外 `subagentChildCount` / `subagentChildIds` / `subagentTotalCount`。
- **universal 的 `conversations` Map 一物四职**：租约 / 驱动绑定 / 运行态 / 侧栏投影。所以「懒加载」一碰它，就要在 [`composition.ts`](../server/universal/composition.ts) 与 [`subagent-runtime.ts`](../server/universal/subagent-runtime.ts) 打 10+ 处 `?? lookupConversation(id)`。

引用规模（`grep` 实测，`server/ shared/ web/`）：

| 符号                  | 文件数 | 引用数 |
| --------------------- | -----: | -----: |
| `forceOpen`           |     12 |     34 |
| `conversationRowKind` |      7 |     35 |
| `hasHistoryRow`       |      7 |     26 |
| `rowKind`             |      8 |     19 |
| `sentHistory`         |      3 |     13 |

### 1.3 根因三条

1. **身份两套**：`Conversation`（内存，`id`）vs `Session`（盘上，`path`）。pi 确实是两个实体（[`history/open.ts`](../server/core/runtime/domains/history/open.ts) 得 `registry.bySessionFile()` 去对）；universal 是「一个 JSON = 一条会话，id 即地址」，本是一个实体。硬套双实体 → 必须有 `rowKind` 裁定谁来画行、必须有 `sentHistory` 防重复、必须有跨命名空间身份归一化。
2. **驻留与投影混在一起**：`conversations` Map 同时是「谁在内存里」和「侧栏画哪行」。于是懒加载只能在 Map 上打补丁。
3. **血缘不是一等公民**：三份记录 → 三个计数字段 → 客户端并集。

### 1.4 R2（「打开 / 历史」+ 关闭按钮）的评估：一半噪音，一半放错位置

- **徽标（`loaded`）**：表达的是「这条会话此刻驻留在内存里」——实现细节。用户真正需要知道的事已有各自通道（在跑 = streaming 点、别处打开 = 「另一处」行、未读 / 出错 = 徽标）。且同一概念在 CSS 里被写两次（`[data-row-kind="conversation"]::before` 与 #1227 新增的 `[data-row-kind="history"][data-loaded="true"]::before`），判定字段两个（`rowKind` / `loaded`）。**删掉无功能损失**。
- **关闭（放驻留）**：需求是真的，但价值来自两处，且都不需要「行内一个按钮」：
  - 租约释放：[`workspace-ops.ts#L221`](../server/universal/workspace-ops.ts#L221) 在别处持有时拒绝切换；手动入口已在右键 [`use-session-menu.tsx#L220`](../web/src/features/sidebar/hooks/use-session-menu.tsx#L220)（`host:conv-force-dismiss`）。
  - 资源释放：[`dismissConversation`](../server/core/runtime/domains/sessions/admin.ts#L130) → `retireConversation` + `registry.remove` + `closeSession`。**服务端目前没有任何自动淘汰**（`evict` / `idleEvict` / `maxResident` 全库无命中）——这才是真正的缺口，该由服务端做，不该让用户管内存。
  - 与删除同坐标切换（#1227 的 `d3e3ec6` + `71b353a`）是**危险设计**：同一位置、同一手势，一个可逆一个不可逆删盘。

### 1.5 「打开 vs 历史」这个二分是哪来的（该不该存在）

**考古**：

- pi SDK 自己是两层名词：`SessionManager`（磁盘上的 `.jsonl` 转录）+ `AgentSession`（内存里活着的一次会话）。本项目把内存侧叫 **Conversation**（自己的壳：`id` / `title` / `kind` / `parentId` / `isEphemeral` / `isSubagent`…），磁盘侧沿用 SDK 的 **Session**。
- 两套名词直接变成两条帧：`conversations`（内存侧）+ `sessions`（磁盘侧）。同一批会话两边都出现 → 需要裁定「谁来画这一行」→ 2026-11-08 `035eb89ee`（`feat(session): 会话行归属与身份收口到单源`，提交说明只有一句「避免同一对话重复成两行」）引入 `rowKind: open | history`。
- **界面上根本没有两个分区**：[`buildProjectBlocks`](../web/src/features/sidebar/project-tree.ts#L575) 把两类块混在一个列表里排，[`ProjectsSection.tsx#L924`](../web/src/features/sidebar/components/ProjectsSection.tsx#L924) 只用 `block.kind` 选组件。所以「打开行 / 历史行」纯粹是内部「这行由哪条帧画、用哪个组件画」的记账，不是产品概念。

**用户语义里也没有这个二分**：「打开」= 我正在看 / 在跑的那条；「历史」= 盘上存着的。这其实是**三个独立事实**，被压成了一个二值：

| 真实事实    | 含义                                                                          |
| ----------- | ----------------------------------------------------------------------------- |
| `persisted` | 盘上有转录（≠ 空白草稿 / 一次性子代理）                                       |
| `resident`  | 内存里装着（有驱动、有租约）                                                  |
| `running`   | 正在生成 / 排队 / 提问（帧里 `activity`；而「当前在看哪条」是客户端本地状态） |

压成一维 `rowKind` 之后，每个新需求都只能往里加特例——这就是补丁链条的来源：

| 需求                           | 加进 `conversationRowKind` 的输入 | 后果                                    |
| ------------------------------ | --------------------------------- | --------------------------------------- |
| 一次性子代理不落盘、要自占一行 | `isSubagent`                      | 后来不得不改窄成「只指一次性」（#1226） |
| 落盘的持久子会话要挂在父行下   | `subagentChild`                   | 否则父子边丢                            |
| 父行要留着                     | `forceOpen`                       | 派生自 `sentIds`（传输态）              |
| 这一帧发没发历史行             | `hasHistoryRow`                   | 来自 `SentHistoryRows` 记账（传输态）   |
| 空白草稿 / 原生 CLI            | `isEphemeral` / `nativeCli`       | —                                       |
| 懒加载后「在内存里」也要看得见 | `loaded`（#1227）                 | 第三个状态                              |

**结论**：二分不该存在。一条会话一行；「打开 / 历史」拆回三个属性（`persisted` / `resident` / `running`），`rowKind` 与它的全部输入（`hasHistoryRow` / `forceOpen` / `isSubagent` / `subagentChild` / `isEphemeral` / `nativeCli`）随 `shared/conversation-rows.ts` 一起删除。

### 1.6 同族的其他临时概念（一次清掉）

同一个病根（「两条帧描述同一批会话」+「每引擎推自己整份帧」+「同一事实存两处」）还造了一批同类概念，都该跟着删：

| 临时概念                                                                                                                                                                                            | 它替哪个重复擦屁股                              | 新设计下的归宿                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------ |
| `hasHistoryRow` / `hasDiskRow`（[`session-list.ts#L130`](../server/universal/session-list.ts#L130) / [`project-tree.ts#L265`](../web/src/features/sidebar/project-tree.ts#L265)）                   | 两条帧描述同一批会话（客户端重算一遍）          | 删（一行 = 一个 Session）      |
| `forceOpen`（[`conversation-rows.ts#L47`](../shared/conversation-rows.ts#L47)）                                                                                                                     | 行归属吃传输态（`sentIds`）                     | 删                             |
| `SentHistoryRows` / `HistoryRoots.sentHistoryFiles`（[`history-rows.ts#L53`](../server/universal/history-rows.ts#L53) / [`history-roots.ts#L11`](../server/core/runtime/app/history-roots.ts#L11)） | 两条帧谁发过哪一行                              | 删                             |
| **`session_patched` 帧**（[`protocol-server-messages.ts#L304`](../shared/protocol-server-messages.ts#L304)、[`host-frames.ts#L86`](../server/core/runtime/app/host-frames.ts#L86)）                 | 两帧之间行会闪没（#1126）——**第 3 条行帧**      | 删（一行原地更新）             |
| `refreshUniversalSessions` 的「顺序不能反」（[`session-list.ts#L153`](../server/universal/session-list.ts#L153)）                                                                                   | 同上（先记账再出帧的时序约束）                  | 删                             |
| `claimed` 跨项目去重账（[`project-tree.ts#L247`](../web/src/features/sidebar/project-tree.ts#L247)）                                                                                                | 同一份转录可能被放进两个项目                    | 删（按 `SessionKey` 唯一）     |
| `sessionCwdById` 旁表（[`session-list.ts#L188`](../server/universal/session-list.ts#L188)）                                                                                                         | 行不带 cwd，靠旁表反查项目                      | 删（行自带 `project`）         |
| `session-identity.ts` 的 `conv:` / `sid:` / `file:` / `fn:` 字符串键（[`session-identity.ts#L41`](../web/src/session-identity.ts#L41)）                                                             | 两套 id 空间                                    | 删（结构化 `SessionKey`）      |
| `subagentKeyPath` / `sessionLinkKeysOf` / `collectDescendants`（[`project-tree.ts#L285`](../web/src/features/sidebar/project-tree.ts#L285)）                                                        | 血缘三份记录                                    | 删（`LineageIndex`）           |
| `subagentChildCount` / `subagentChildIds` / `subagentTotalCount`                                                                                                                                    | 同上                                            | 收成 `lineage.childCount`      |
| `hasHistoryRow` 的怪条件 `(!c.isSubagent \|\| !c.isEphemeral)`（[`session-list.ts#L43`](../server/universal/session-list.ts#L43)）                                                                  | 持久子代理也要进历史行                          | 删（由 `persisted` 决定）      |
| `ownsOpenRow` 的旧服务端兼容分支（[`project-tree.ts#L265`](../web/src/features/sidebar/project-tree.ts#L265)）                                                                                      | 服务端还没发 `rowKind`                          | 删（最低客户端版本达成后）     |
| `UnifiedSessionIndex`（[`unified-sessions.ts#L37`](../server/unified-sessions.ts#L37)，第二份真相）                                                                                                 | 每引擎各自推帧、冷启动没有统一目录              | 由 `SessionIndex` 取代（P3）   |
| `mergeConversationsList` / `mergeSessionsList` / `mergeSearchResults` / `mergeProjectsList` + 每引擎帧缓存（[`multi-engine-merge.ts`](../server/multi-engine-merge.ts)）                            | 每个引擎推自己整份帧，必须缓存 + 合并           | 合并归 `SessionIndex`（P3）    |
| `sessionTitles` / `pinnedSessions` 双写（[`client-state.ts#L1426`](../server/client-state.ts#L1426) / [`#L1246`](../server/client-state.ts#L1246)）                                                 | 会话 JSON 与 `client-state.json` 两处存同一事实 | 单一写入（会话存储）（P3）     |
| `sessionConversations` 的 disk + memory 按 id 合并（[`session-list.ts#L49`](../server/universal/session-list.ts#L49)）                                                                              | 同一对话既是内存对象又是磁盘文件                | 合并只在 `SessionIndex` 做一次 |

**不是包袱（真需求，保留）**：`elsewhere`（另一处在跑）、`activity`（streaming / 排队 / 提问 / 未读）、`handoffFrom` / `forkFrom`、`nativeCli`、`sandbox` / `worktree`、`editedAt` 排序、`MessageAnchor` 搜索锚点。这些删了会丢功能。

### 1.7 别处的同类病灶（本次不做，另开 issue）

按同一判据扫了全库，侧栏/会话之外还有这些同型概念：

| #   | 病灶                                                                                                                                                                   | 它替哪个重复擦屁股                                                | 根治方向                                                                                        | 本次                |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------- |
| 1   | 客户端乐观队列对账：`claimedServerExtras` / `claimedUserMessages` + 15s / 3s / 10min 三种 TTL（[`optimistic-queue.ts#L532`](../web/src/optimistic-queue.ts#L532)）     | 客户端「已发出」影子与服务端队列是两份状态，靠计数比对 + TTL 兜底 | 服务端回执带客户端生成的幂等键（`PendingQueueAdd.clientId` 已有）→ 按 id 精确兑现，删计数与 TTL | 不做                |
| 2   | 跨端去重 `buildRunningAll`：三套身份兜底（identity 键 → cwd+title → row key）（[`project-tree.ts#L102`](../web/src/features/sidebar/project-tree.ts#L102)）            | 本地 `conversations` 与 `elsewhere` 两来源描述同一批会话          | `elsewhere` 行也带 `SessionKey`（本次协议已加）→ 一个键                                         | 随 P2 收            |
| 3   | `client-state.json` 一物多职（项目记忆 / 标题 / 置顶 / 排序账本 / 设置 / 模型偏好 / 工作区根）                                                                         | 会话存储不存 UI 偏好，偏好另开一份                                | 按域拆分（已在 `design/2026-12-21-session-management-and-decoupling.md` §2.2 立项）             | 只去掉标题/置顶双写 |
| 4   | 引擎侧正文与本地 `messages` 两份（`driverSessionId` + `pendingContextRebuild`）（[`universal-types.ts#L29`](../server/universal/universal-types.ts#L29)）              | —                                                                 | **有意为之**：本地是真相、引擎会话可弃。只需守卫「引擎正文不得被当真相读回」                    | 不动                |
| 5   | `ui-bridge/pending-calls.ts` 页面 / 手机两套挂起表（[`pending-calls.ts#L31`](../server/core/runtime/domains/ui-bridge/pending-calls.ts#L31)）                          | 两个传输通道                                                      | 合理，保留                                                                                      | 不动                |
| 6   | 已修先例（说明这套止法有效）：快照出帧闸 #965「一个 sink 只收它还不持有的内容」（[`snapshots/channel.ts#L2`](../server/core/runtime/domains/snapshots/channel.ts#L2)） | 出帧重复                                                          | 收成单源闸门                                                                                    | 已修                |

判据仍是那一句：**它是不是在描述「同一件事的第二份记录」或「两帧之间的对账」**。是 → 记进这张表；不是（真需求）→ 保留。

---

## 二、方案

### 2.1 三个正交概念

```
Session（会话）     一条会话 = 稳定身份 + 元数据 + 正文地址。没有「打开 / 历史」之分。
Residency（驻留）   谁现在把它装在内存里（驱动 / 租约 / writer）。独立一层，不属于会话。
Lineage（血缘）     child → parent 的一张边表。单一写入点。
```

侧栏 = 三者纯投影：**一行 = 一个 Session**，驻留是行上的一个布尔值，不是两种行、两条帧。

### 2.2 懒加载的正确切分

> 不是「内存表装不装」，而是「**目录条目（廉价元数据）常驻 / 会话详情（正文 + 运行态细节）按需**」。

侧栏只需要目录条目；正文只有「打开的那一条」需要。于是：

```
sessions 帧      → SessionRow[]（身份 + 元数据 + resident + activity + lineage + badges）
conversation 帧  → 只剩「当前打开会话的正文与细节」（消息、model / preset / error / questionId…）
```

`conversations` 帧不再描述「行」，只描述「内容」。R1 的重复行问题**结构上不存在**，`sentHistory` / `hasHistoryRow` / `forceOpen` / `rowKind` / `ownsOpenRow` 全部失去存在理由。

### 2.3 协议（新增 `shared/session.ts`）

```ts
export interface SessionKey {
	engine: EngineId;
	id: string; // 稳定：pi = 转录 uuid；universal = 对话 id
}

export interface SessionRow {
	key: SessionKey;
	project: string; // cwd，归属项目
	title: string;
	displayName: string;
	firstMessage: string;
	messageCount: number;
	modified: number; // 最近活动（展示「多久没动静」）
	editedAt?: number; // 用户创作时间：排序唯一键（R5）
	pinned: boolean;
	address?: string; // 引擎存储里的地址（pi = 转录文件路径）；不是身份，只给要真地址的 UI 用
	handleId?: string; // 驻留句柄 id（pi = 对话 id c-N）；过渡字段，P2 删
	persisted: boolean; // 盘上有转录；false = 纯内存草稿 / 一次性子代理
	resident: boolean; // 在内存里（服务端淘汰 / 租约用；不下发成「打开」徽标，见 §2.8）
	activity: {
		streaming?: boolean;
		pending?: boolean;
		question?: string;
		unread?: boolean;
		elsewhere?: string;
	};
	lineage?: { parent: SessionKey; depth: number; childCount: number };
	badges?: {
		channel?: string;
		nativeCli?: boolean;
		readOnly?: boolean;
		forkFrom?: SessionKey;
		handoffFrom?: SessionKey;
	};
}
```

一行一个对象：**没有 `rowKind`、没有 `hasHistoryRow`、没有 `forceOpen`、没有 `loaded`**（`resident` 是服务端字段，不是行归属裁定）。

命令面收敛为一条：

```ts
{
	type: "session_command";
	key: SessionKey;
	op: "open" | "close" | "delete" | "rename" | "pin" | "unpin";
}
```

替代现在 6 个形状各异的命令（`switch_session(path)` / `switch_conversation(id)` / `delete_session(path)` / `dismiss_conversation(id)` / rename / pin）——顺带干掉 #1227 在 [`HistoryRows.tsx`](../web/src/features/sidebar/components/HistoryRows.tsx) 里用正则从 `path` 抠 uuid 的那个 hack。

### 2.4 服务端四层（每层一个职责，单源）

```
EngineSessionAdapter（pi / codex / dsh / claude…）  只回答：盘上有哪些会话、元数据、正文、删 / 改名
        ↓
SessionIndex        合并 盘 + 内存草稿；算 editedAt / pinned / lineage / childCount；排序与分页；mtime 缓存
        ↓
ResidencyRegistry   驻留、租约、owner、driver 绑定；open / close 只改这里
        ↓
SessionFrame        把 (index 行 × residency × activity) 合成 SessionRow[]，一帧发出
```

实现者要写的接口（一句话职责 + 签名，写在各自新文件里）：

```ts
// server/session-index.ts —— 会话目录的唯一来源（读盘 + 合并内存草稿 + 排序分页）
export interface SessionIndex {
	list(project: string): SessionRow[]; // 唯一读入口；内部 mtime 缓存
	one(key: SessionKey): SessionRow | undefined; // 单条（含未落盘的草稿）
	upsertDraft(row: SessionRow): void; // 空白草稿 / 一次性子代理（persisted=false）
	rename(key: SessionKey, name: string): Promise<void>;
	setPinned(key: SessionKey, pinned: boolean): Promise<void>;
	remove(key: SessionKey): Promise<void>; // 删盘 + 摘目录
}

// server/residency.ts —— 谁在内存里（租约 / driver / owner）
export interface ResidencyRegistry {
	open(key: SessionKey): Promise<void>; // 读盘 + 建驱动；幂等
	close(key: SessionKey): Promise<void>; // 退役 + 释放资源（不删盘）
	heldBy(key: SessionKey): string | undefined; // owner 席位（原 isHeldElsewhere）
	has(key: SessionKey): boolean; // = SessionRow.resident
	list(): SessionKey[];
	evictIdle(max: number): Promise<void>; // 自动淘汰（§2.8）
}

// server/session-frame.ts —— 唯一出帧点
export function buildSessionRows(project: string): SessionRow[];
export function emitSessionFrame(host: FrameHost, project: string): void;
```

- **引擎适配器不再推导行归属** → 整份删除 [`shared/conversation-rows.ts`](../shared/conversation-rows.ts)（含 `#1135` 的 deprecated 字段）。
- **读盘收成一个入口**：[`session-store.ts#L43`](../server/universal/session-store.ts#L43) `listConversations` 内部按 mtime 缓存解析结果；删掉 #1227 的 `findLatestConversation` 旁路（同一能力两个入口）。
- **`persisted: false` 的行**来自 residency，是「不在盘上」的唯一合法情形；行列表 = `index ∪ residency` 按 key 合并。替掉现在的 `forceOpen` / `isEphemeral` / `isSubagent` 三个特例开关。
- **驻留回到单源**：`ResidencyRegistry.open/close/heldBy`。[`isHeldElsewhere`](../server/universal/workspace-ops.ts#L221) 这条不变量原样保留，是**唯一不能丢的**语义。

### 2.5 血缘收成一张边表

```
LineageIndex: Map<SessionKey, { parent: SessionKey; depth: number }>
childCount 由 index 反查一次算好，随 SessionRow 下发
```

- **会话文件的 `parentId` 为单源**；转录里的 `keel/subagent-child` 降级为「兼容旧数据的导入源」；运行行的 `parentId` 只是内存镜像。
- 三个计数字段收成 `lineage.childCount` 一个；客户端并集（`attachHistorySubagentCounts`）、`identityOfSubagentChild`、`sessionLinkKeysOf`、`subagentKeyPath` 全部删除。

### 2.6 客户端

```
session-store (Map<SessionKey, SessionRow>)
   ↓ 纯函数
sidebar model   项目分组 / 血缘嵌套 / 折叠 / 排序（conversation-order 仍是排序单源，族 rank 进它）
   ↓
Row 组件 (props: SessionRow)
```

- 删掉 `ownsOpenRow`、`claimed`、`attachHistorySubagentCounts`、`buildProjectBlocks` 分族拼接、`sessionLinkKeysOf` / `subagentKeyPath`、`identityOfSubagentChild`。
- 身份用结构化 `SessionKey`；字符串前缀命名空间（`conv:` / `sid:` / `file:` / `f:` / `id:` / `u:` / `i:`）全部消失；[`session-identity.ts`](../web/src/session-identity.ts) 退化为 adapter 内部「从文件名取 uuid」的一行解析。
- **排序**：族优先级（`resident` 优先）作为最高 rank 进 [`conversation-order.ts`](../web/src/conversation-order.ts)，`buildProjectBlocks` 只构块不做分族拼接——#1226 与 #1227 在这一函数上的冲突自然消失。

### 2.7 三个场景走查（现在 → 之后）

**A. 点开一条历史会话**

|        | 现在                                                                                                                                                                     | 之后                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| 客户端 | `switch_session(path)`                                                                                                                                                   | `session_command { key, op: "open" }`                                                    |
| 服务端 | `openHistoryConversation` 读盘 → 新建 `Conversation` 挂 registry → 重扫历史 → 出 `sessions` + `conversations` 两条帧 → `SentHistoryRows` 记账 → `rowKind` 判为 `history` | `ResidencyRegistry.open(key)`（读盘 + 建驱动）→ 出一帧 `sessions`，该行 `resident: true` |
| 前端   | `resolveProjectRows` → `ownsOpenRow` → `claimed` 去重 → 排序 → 渲染（要保证不出现两行）                                                                                  | 更新 store 里那一行 → 排序 → 渲染（只有一行）                                            |

**B. 子代理挂到父行下**

|        | 现在                                                                                                               | 之后                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| 服务端 | 读转录 `keel/subagent-child` → 下发 `subagentChildCount`；同时历史行带 `subagentParentSessionId` / `subagentDepth` | `LineageIndex` 一条边 → `SessionIndex` 反查 `childCount` → 帧里 `lineage` |
| 前端   | `attachHistorySubagentCounts`：三种身份键归一化 + `collectDescendants` + 登记表 + 运行行 **三源并集**              | 按 `lineage.parent` 分组渲染；折叠是纯 UI 状态                            |

**C. 关掉一条会话（释放驻留）**

|        | 现在                                                                                                              | 之后                                                                |
| ------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 客户端 | 右键「强制关闭」（两步确认）                                                                                      | 同位置，`session_command { key, op: "close" }`                      |
| 服务端 | `dismissConversation` → 退役 + 摘 registry + `closeSession` → 单条 `patchSession` 帧 + 重扫（#1126 防止行被抹掉） | `ResidencyRegistry.close(key)` → 帧里该行 `resident: false`；行仍在 |
| 前端   | 等两帧对齐                                                                                                        | 一行原地更新                                                        |

### 2.8 R2 的处置

| 项                                 | 处置                                                        |
| ---------------------------------- | ----------------------------------------------------------- |
| 「打开 / 历史」徽标（`loaded`）    | **删**：内部状态不下发成 UI 语义                            |
| 行内「关闭」按钮（与删除同槽切换） | **删**：删除按钮恒在，位置稳定                              |
| 手动关闭                           | 留在右键菜单（现有 `host:conv-force-dismiss` 正名）         |
| 自动释放资源                       | **新增**：`ResidencyRegistry.evictIdle(max)` 定时跑（§2.8） |
| `resident` 字段                    | **保留**（服务端淘汰与租约要用），与 UI 表现解耦            |

### 2.9 每个临时概念的替代路径（§1.6 逐条对应）

| 临时概念                                                       | 替代路径（怎么删 / 怎么替）                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rowKind`                                                      | 行由 `SessionRow` 表达；「打开 / 历史」= `persisted` / `resident` / `running` 三个属性                                                           |
| `hasHistoryRow` / `hasDiskRow`                                 | 删；行列表 = `SessionIndex.list()`（盘 ∪ 内存草稿，按 key 唯一）                                                                                 |
| `forceOpen`                                                    | 删；父子关系走 `lineage.parent`，父行不需要「为了挂孩子」被强行留成打开行                                                                        |
| `SentHistoryRows` / `sentHistoryFiles`                         | 删；一帧就是当前页全量，没有「谁发过」的概念                                                                                                     |
| `session_patched` 帧                                           | 删；改名 / 置顶 / 关闭都是改一行 → **重发当前页**（客户端按 key upsert，幂等），少一条帧就少一次对账                                             |
| `refreshUniversalSessions` 的顺序约束                          | 删；单帧无先后                                                                                                                                   |
| `claimed`                                                      | 删；`SessionKey` 唯一，`SessionIndex.list()` 输出天然去重；项目归属由行的 `project` 决定                                                         |
| `sessionCwdById`                                               | 删；行自带 `project`                                                                                                                             |
| `session-identity` 字符串键                                    | 删；结构化 `SessionKey`；文件名 → uuid 的解析退回 adapter 内部一行                                                                               |
| `subagentKeyPath` / `sessionLinkKeysOf` / `collectDescendants` | 删；`LineageIndex` 一张边表                                                                                                                      |
| 三个计数字段                                                   | 收成 `lineage.childCount`（服务端反查一次）                                                                                                      |
| `(!c.isSubagent \|\| !c.isEphemeral)`                          | 删；`persisted` 决定行是否存在                                                                                                                   |
| `ownsOpenRow` 兼容分支                                         | 过渡期保留 fail-open；最低客户端版本达成后删（删除条件已在注释里）                                                                               |
| `UnifiedSessionIndex`（`index.json`）                          | 由 `SessionIndex` 取代：`SessionKey` 自带 engine，天然跨引擎；冷启动从各引擎 store 列一次（mtime 缓存）；删 / 改名 / 置顶只写会话存储 + 失效缓存 |
| `mergeConversationsList` 等四个 merge + 每引擎帧缓存           | 合并归 `SessionIndex`；`MultiEngineBroker` 只做路由与生命周期，不再缓存整份帧                                                                    |
| `sessionTitles` / `pinnedSessions` 双写                        | 每个事实一个写入点：universal 写会话 JSON；pi 写转录的 `keel` 自定义条目（已有机制）。读一律经 `SessionIndex`                                    |
| `sessionConversations` 的 disk + memory 合并                   | 合并只在 `SessionIndex` 做一次                                                                                                                   |

---

## 三、成本与取舍

### 3.1 为什么不选其他方案

- **只定向收敛（收单源 + 排序 rank + 读盘单入口）**：能解两个 PR 的冲突，但双帧 + 行归属裁定仍在，下一个会话状态（pin 上浮、未读排序）还会再撞 `conversationRowKind` 与 `buildProjectBlocks`。这条路上已有 `#958` / `#1112` / `#1135` / `#1138` 的补丁痕迹。
- **连存储 / 引擎层一起推倒**：不必要。磁盘格式（pi `<ts>_<uuid>.jsonl`、universal `<engine>/<projHash>/<id>.json`、`~/.keel/unified-sessions/index.json`）是外部契约；引擎适配层（`CoreEngine` / `EngineSeatService` / drivers）已经分层干净。**真正背锅的是投影层**，所以重构边界就画在投影层。

### 3.2 规模

约 40 个文件、2 个引擎实现（[`CoreEngine`](../server/core/runtime/app/core-engine.ts#L108) / [`EngineSeatService`](../server/universal/engine-seat-service.ts#L65)）、3 个客户端入口（web / mobile / desktop）。P0–P3 约 3–4 周，其中 P2 需要服务端 + 客户端双版本共存一个发布周期。

### 3.3 净减

| 删除                                                                                                                                              | 量级                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| [`shared/conversation-rows.ts`](../shared/conversation-rows.ts)                                                                                   | 67 行，35 处 / 7 文件 |
| [`SentHistoryRows`](../server/universal/history-rows.ts#L53) + [`HistoryRoots`](../server/core/runtime/app/history-roots.ts#L9)                   | 93 行 + 13 处引用     |
| `project-tree.ts` 的 `ownsOpenRow` / `sessionLinkKeysOf` / `subagentKeyPath` / `attachHistorySubagentCounts`                                      | ~200 行               |
| [`server/universal/session-list.ts`](../server/universal/session-list.ts) + [`history-rows.ts`](../server/universal/history-rows.ts) 的自推行归属 | ~120 行               |
| [`server/core/runtime/domains/history/rows.ts`](../server/core/runtime/domains/history/rows.ts)（与 index 重复）                                  | 125 行，合并          |
| 三个计数字段                                                                                                                                      | 收成 1 个             |
| 散点懒加载补丁（`?? lookupConversation`）                                                                                                         | 收敛到 registry 一处  |

净减约 600–800 行；更重要的是**需要记住的不变量从 ~12 条降到 3 条**。

### 3.4 兼容与风险

- 移动端 / 桌面端最低版本：`ownsOpenRow` 已有 fail-open 兼容分支与删除条件（见该函数注释），新帧过渡期沿用同一策略。
- 影子模式期间服务端同时发新旧两套帧，带宽翻倍（只在过渡期）。
- 磁盘格式一律不改。

---

## 四、不变量与守卫

| 不变量                                                                              | 守卫测试                                                                                                                              |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 一行 = 一个 Session（行列表按 `SessionKey` 唯一，`index ∪ residency` 合并后不重复） | `server/session-index.test.ts`（新）：同一会话在盘 + 内存各一份 → 只出一行                                                            |
| 驻留单 owner（租约）：别处持有的会话不能被本席位直接切换                            | 沿用 `server/universal/session-management.test.ts` 的 `pickInitialUniversalConversation` 用例 + 新增「held 时切换被拒」               |
| 排序单源：族 rank（`resident` 优先）只由 `conversation-order.ts` 决定               | `web/src/conversation-order.test.ts`：resident 恒在非 resident 之上，且 pin / 排序设置仍生效                                          |
| 身份归一化只有一个入口（不得在组件里新造前缀键）                                    | 扩展 `dependency-boundaries.test.ts`（仓库根）：`web/src/features/sidebar/**` 不得出现 `f:` / `id:` / `u:` / `i:` 身份键拼接          |
| 依赖方向单向（shared ← server ← web）                                               | 既有 `dependency-boundaries.test.ts`                                                                                                  |
| 过渡期新旧帧一致性（影子断言，仅 dev）                                              | `server/session-frame-shadow.test.ts`：同一次状态变更下，新 `SessionRow[]` 投影出的行集合与旧 `conversations + sessions` 合并结果相等 |

---

## 五、实施步骤

每步可独立合入、独立验证（`npm run typecheck` + 相关 `npx vitest run`）。

| 阶段   | 内容                                                                                                                                                                                                                                                                            | 删掉什么                                                                                                  | 验收                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **P0** | 引入 `SessionKey` / `SessionRow`（`shared/session.ts`）；服务端 `SessionIndex` + `ResidencyRegistry` + `SessionFrame`；**影子出帧**（新帧与旧帧并行发，前端不接）                                                                                                               | 无（只加）                                                                                                | 影子一致性测试通过；`refreshSessions` 解析文件数在 mtime 未变时为 0                     |
| **P1** | 前端侧栏切新帧（feature flag 可回滚）；排序族 rank 进 `conversation-order.ts`                                                                                                                                                                                                   | `buildProjectBlocks` 分族、`ownsOpenRow`、`claimed`、三条身份归一化、并集计数                             | 侧栏回归单测 + 手工验收（R1–R7）                                                        |
| **P2** | 删旧帧与旧字段；`session_command` 统一；删 `shared/conversation-rows.ts`、`SentHistoryRows`、`history/rows.ts`                                                                                                                                                                  | 见 §3.3 全部                                                                                              | 全量单测；`ownsOpenRow` 兼容分支删除条件达成                                            |
| **P3** | 存储层收敛（`listConversations` 单入口 + mtime 缓存）；血缘二选一（`parentId` 为单源，登记表降级为导入源）；服务端 idle LRU / 驻留上限；**第二份真相清理**：`UnifiedSessionIndex` → `SessionIndex`、删四个 `merge*` + 每引擎帧缓存、`sessionTitles` / `pinnedSessions` 双写收单 | `findLatestConversation` 旁路、三份血缘中的两份、`unified-sessions.ts`、`multi-engine-merge.ts`、双写路径 | `session-store.test.ts`；idle 淘汰用例；跨引擎冷启动列目录用例（不再依赖 `index.json`） |

### 5.1 文件清单（P0 + P1）

| 动作     | 文件                                          | 一句话职责                                                                  |
| -------- | --------------------------------------------- | --------------------------------------------------------------------------- |
| **新增** | `shared/session.ts`                           | `SessionKey` / `SessionRow` / `session_command` 协议（跨端唯一形状）        |
| **新增** | `server/session-index.ts`                     | 会话目录唯一来源：读盘 + 合并草稿 + 排序分页 + mtime 缓存                   |
| **新增** | `server/residency.ts`                         | 驻留 / 租约 / driver 绑定；`open` / `close` / `evictIdle`                   |
| **新增** | `server/session-frame.ts`                     | 唯一出帧点：`SessionRow[]`（替代两条帧的行部分）                            |
| **新增** | `server/lineage.ts`                           | `child → parent` 边表；`childCount` 反查                                    |
| **新增** | `web/src/session-store.ts`                    | 客户端按 `SessionKey` 存行（替代 `projectSessions` + `conversations` 两份） |
| **改写** | `web/src/features/sidebar/project-tree.ts`    | 只做分组 / 嵌套 / 折叠（806 行 → 约 400 行）                                |
| **改写** | `server/universal/session-list.ts`            | 只保留「读盘 → 交给 `SessionIndex`」                                        |
| **删除** | `shared/conversation-rows.ts`                 | 行归属规则不再需要                                                          |
| **删除** | `server/core/runtime/domains/history/rows.ts` | 与 `session-index.ts` 重复                                                  |
| **删除** | `SentHistoryRows` / `HistoryRoots` 的记账部分 | 两条帧合并后不需要记账                                                      |
| **删除** | `web/src/session-identity.ts`                 | 结构化 `SessionKey` 不需要字符串键归一化（adapter 内部取 uuid 一行）        |

### 5.2 与在途 PR 的处置

- **#1227（8 个 commit）**：只保留 `1353394`（按需读盘）与 `620489e`（彻底懒启动，但改为「只读最近一条落座」，见 §2.4）；其余 6 个（`7f62b12` 徽标、`a4a8d9c` 上浮、`905dc9d` / `eab0036` 行内关闭、`d3e3ec6` 按钮切换、`71b353a` 按钮位置）随 §2.8 删除。
- **#1226**：并集计数（真 bug 修复）与父子边透传由 P0 的 `LineageIndex` 统一承担；`identityOfSubagentChild` 随 §2.6 删除；`buildProjectBlocks` 分族随排序单源删除。
- 两条 PR 都先回复结论，**不在其 diff 上继续叠加**。

### 5.3 需要同步的活文档（实施时）

- `docs/project-outline.md`：新增 `shared/session.ts`、`server/session-index.ts`、`server/residency.ts`、`server/session-frame.ts`、`server/lineage.ts`
- `AGENTS.md` 路由表：单源一行改为「会话行 / 驻留 / 血缘 → `server/session-index.ts`★」
- `docs/design-philosophy.md` §3 单源表：补「会话目录条目 / 驻留 / 血缘」

### 5.4 P0 落地记录（已完成）

**新增（只加不改）**

| 文件                                      | 职责                                                                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/session.ts`                       | `SessionKey` / `SessionRow` / `SessionActivity` / `SessionLineage` / `SessionCommand` 协议 + `sessionKeyOf` / `sessionKeyId` / `sameSessionKey` |
| `server/lineage.ts`                       | `LineageIndex`：`child → parent` 一张边表；`parentOf` / `depthOf` / `childCount`；拒自环与环                                                    |
| `server/residency.ts`                     | `ResidencyRegistry`：`open` / `touch` / `close` / `has` / `heldBy`（`isHeldElsewhere` 落点）/ `evictIdle`（自动淘汰落点）                       |
| `server/session-index.ts`                 | `SessionIndex`：盘上条目 ∪ 内存草稿按 `SessionKey` 唯一；目录指纹不变不重扫；`invalidate`                                                       |
| `server/session-frame.ts`                 | `buildSessionRows` / `emitSessionFrame`：唯一出帧点（目录 × 驻留 × 血缘 × 运行态）                                                              |
| `server/universal/session-rows-shadow.ts` | 通用引擎的影子投影（开关 `KEEL_SESSION_ROWS_SHADOW=1`，默认关）                                                                                 |

**协议**：`session_rows`（`shadow?: boolean`）已进 `shared/protocol-server-messages.ts`；web 在 `frames/lists.ts` 登记空处理器（**前端不消费**）。`PROTOCOL_VERSION` 71 → 72（P1b-1 补升：`check:protocol` 要求 wire 有改动必须 bump；`desktop/protocol-expectation.ts` 用 `scripts/gen-desktop-protocol.mjs` 重生成）。

**验收（已跑）**

- `npx vitest run server/session-frame-shadow.test.ts`：同一次状态快照下，新投影与旧投影（`conversationRowKind` 裁定的打开行 + 历史行）覆盖的会话集合相等，且每条会话恰好一行（含「既落盘又在内存」与持久子代理）。
- `server/session-index.test.ts`：目录指纹不变时 `source.list` 调用次数为 1（mtime 未变 → 解析 0 份）；指纹变 / `invalidate` 才重扫；无指纹的 source 每次重扫。
- `npm run typecheck`（6 个 tsconfig）+ 全量 `npx vitest run`（94 文件 / 435 用例）通过；`npm run lint` 0 error。

**已知取舍 / 留给后续**

- 通用引擎影子源**没有目录指纹**（每次重扫盘）→ P3 把 mtime 缓存收到 `UniversalSessionStore` 单入口后再补。
- 影子帧的 `activity` 只带 `streaming` / `question`；`unread` / `elsewhere` 要跨端数据，P1 接。
- `universal-session.ts` 有行数棘轮（基线 2709，只降不升）→ 没给 `SessionListHost` 加 `engine()`，改由 `refreshUniversalSessions(host, engine)` 传参（行数不变）。

### 5.5 P1a 落地记录（已完成 · 前端地基，UI 未切）

| 文件                                                          | 内容                                                                                                                                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `web/src/conversation-order.ts`                               | `ConversationOrderTarget.family?: number`（**族优先级最高**，缺省 0）：`sort()` 先比族再比 pinned → editedAt → promoted → key。族优先级只在这里裁（§2.6）                                                          |
| `web/src/features/sidebar/session-rows-model.ts`              | `buildSessionRowItems(rows, orderScope, { collapsed, familyOf })`：`SessionRow[]` → 按 `row.lineage.parent` 嵌套、按排序单源排序、折叠；同 key 只留一行；父不在集合里当根行。`sessionRowFamily`：驻留中 0 / 其余 1 |
| `web/src/state/chat/{types,reducer/sessions,frames/lists}.ts` | `session_rows` 帧 → `ChatState.sessionRows[projectKey]`（整片替换，按项目隔离）                                                                                                                                    |

**验收（已跑）**

- `web/src/conversation-order.test.ts`：族优先于时间；族内仍按 pinned → editedAt → promoted → key；缺省 family=0 老行为不变。
- `web/src/features/sidebar/session-rows-model.test.ts`：族排序、血缘嵌套（子行紧跟父行、depth 递增、childCount 取 `lineage.childCount`）、折叠、孤儿父行、同 key 去重。
- `web/src/state/chat/reducer/sessions.test.ts`：按项目归一化键存、跨项目不互相覆盖、同项目新帧整片替换。
- `npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（96 文件 / 448 用例）+ `npm run lint`（0 error）通过。

**仍未做（P1b）**

- 侧栏渲染切到 `sessionRows`（feature flag 可回滚），随后删 `ownsOpenRow` / `claimed` / `sessionLinkKeysOf` / `subagentKeyPath` / `attachHistorySubagentCounts` / `buildProjectBlocks` 分族；
- 服务端 `session_rows` 对两个引擎**无条件**发（现在仍只在 `KEEL_SESSION_ROWS_SHADOW=1` 且仅通用引擎时发），并补 pi 的 `SessionSource`；

### 5.6 P1b-1 落地记录（已完成 · 服务端双引擎影子行 + 协议升版）

| 文件                                                   | 内容                                                                                                                                                                                                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/core/runtime/app/session-rows-shadow.ts`（新） | pi 的 `SessionSource` + 影子投影：`HistoryEntry`（盘）→ `SessionRecord`；`ConversationFrameFact`（内存）→ 驻留 / 草稿行 / 血缘 / 运行态；`piSessionIdFromFile` / `piSessionIdOfFact`（会话 uuid 身份：`sessionId` → 转录文件名 uuid → 对话 id） |
| `server/core/runtime/app/session-surface.ts`           | `SessionConversations.facts()`：把 `conversations` 帧同一份对话事实交给影子投影（不新造第二份）                                                                                                                                                 |
| `server/core/runtime/app/host-frames.ts`               | `pushSessionsFor` 在发完 `sessions` 帧后，按开关发 pi 的影子 `session_rows`                                                                                                                                                                     |
| `server/session-frame.ts`                              | `shadowSessionRowsEnabled()` 收到这里（开关单源，两个引擎共读）                                                                                                                                                                                 |
| `shared/protocol-version.ts`                           | `PROTOCOL_VERSION` 71 → **72**（`check:protocol` 要求 wire 改动必须 bump）                                                                                                                                                                      |
| `desktop/protocol-expectation.ts`                      | 用 `scripts/gen-desktop-protocol.mjs` 重生成（72）                                                                                                                                                                                              |

**验收（已跑）**

- `server/core/runtime/app/session-rows-shadow.test.ts`（8 例）：盘上条目 → 一行一条（pinned / editedAt / 渠道徽标 / 排序）；内存 + 盘上同一条只出一行且 `resident: true`；内存独有 → 草稿行 `persisted: false`；父子边（`subagentParentSessionId` 与内存 `parentId` 的对话 id → 会话 id 映射）；`activity`（streaming / pending / question）；通道关闭不发帧；身份解析三分支。
- `npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（97 文件 / 456 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v72，已 bump）通过。

**仍未做（P1b-2）**

- 两个引擎的 `session_rows` **去掉影子开关**（改为与旧帧并行常发），侧栏渲染切到 `sessionRows`（feature flag 可回滚），然后删 `ownsOpenRow` / `claimed` / `sessionLinkKeysOf` / `subagentKeyPath` / `attachHistorySubagentCounts` / `buildProjectBlocks` 分族；
- `unread` / `elsewhere` 进 `activity`；通用引擎影子源的目录指纹（P3）。

### 5.7 P1b-2 第 1 步落地记录（已完成 · 双引擎 `session_rows` 常发）

| 改动                                                 | 内容                                                                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/session-frame.ts`                            | 删 `shadowSessionRowsEnabled()`（开关不再需要）                                                                                               |
| `server/universal/session-list.ts`                   | `refreshUniversalSessions` 无条件 `emitUniversalShadowSessionRows(host, engine)`                                                              |
| `server/core/runtime/app/host-frames.ts`             | `pushSessionsFor` 无条件 `emitPiShadowSessionRows(...)`                                                                                       |
| `server/env-registry.ts`                             | 删 `KEEL_SESSION_ROWS_SHADOW` 登记（不再是配置面）                                                                                            |
| `server/universal/session-rows-shadow.test.ts`（新） | 通用引擎影子行 4 例：盘上/内存同一条只出一行 + `resident`、草稿行、`subagentParentId` 血缘与 `childCount`、`activity`（streaming / question） |

**补充（P1b-2 第 1 步后续）**：`SessionRow.address`（pi = 转录文件路径，universal 省略——地址就是 `key.id`）进协议 + `SessionRecord` + `buildSessionRows`；pi 影子行带 `badges.nativeCli`。这是 UI 切换的前置：`SessionSummary.path` 那类「要真地址」的动作用 `address`，身份仍只认 `SessionKey`。

`shadow: true` 仍保留在帧上（= 前端暂不渲染）；下一步 P1b-2 第 2 步把侧栏渲染切到 `sessionRows` 后去掉它。

**验收**：`npm run typecheck` + 全量 `npx vitest run`（98 文件 / 460 用例）+ `npm run lint`（0 error）+ `npm run check:protocol` 通过。

### 5.8 P1b-2 第 2 步落地记录（已完成 · feature flag 换数据源，UI 待人工验收）

**新增**

| 文件                                              | 内容                                                                                                                                                                                                                                                                  |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web/src/features/sidebar/session-rows-flag.ts`   | `sessionRowsFlagEnabled()`：`localStorage["keel:session-rows"]="1"` 或 `?session_rows=1`（写进 localStorage）；删键即回滚                                                                                                                                             |
| `web/src/features/sidebar/session-rows-bridge.ts` | `SessionRow` → 旧两族的**过渡桥**：`resident` → `ConversationSummary`（`id = handleId ?? key.id`、`sessionFile = address`）；其余 → `SessionSummary`（`path = address ?? key.id`、`subagentParentSessionId/Depth/ChildCount` 取 `lineage`）。**一条会话只落在一族里** |
| `SessionRow.handleId?: string`                    | 过渡字段（pi = 对话 id `c-N`）：旧客户端的 `activeConversationId` / `switch_conversation` 还认它；P2 统一 `session_command{key}` 后删                                                                                                                                 |

**接线**

- `LeftPanel`：flag 开 → `bridgeSessionRows(sessionRows, normalizeSessionPathKey)` 得到 `conversations` / `projectSessions`，喂给**同一个** `buildProjectTreeModel`（行组件与模型不动）；flag 关 → 原样走旧两帧。
- `WorkspaceShell` → `LeftPanelProps.sessionRows`：把 `chat.sessionRows`（P1a 已落状态）接进左栏。

**原生 CLI（已补齐）**：`badges.nativeCli` 改成**整份 `NativeCliConfig`**（不是布尔）→ 桥直通 `SessionSummary.nativeCli`；驻留 CLI 行的**实时相位**（`NativeCliConversation`）还在旧 `conversations` 帧里，flag 期间由 `LeftPanel` 按 id 借过来。

**验收**：`npm run typecheck` + 全量 `npx vitest run`（99 文件 / 467 用例）+ `npm run lint` + `npm run check:protocol` 通过；桥单测 6 例（`session-rows-bridge.test.ts`）。

**待人工验收（R1–R7）**：`?session_rows=1` 打开 flag 后起 `npm run dev`，过一遍：打开/历史行、子代理嵌套与计数、排序/置顶、未读/在跑/别处、删除/改名/置顶菜单、分页与搜索；确认一致后再做 P2（删旧模型 + 旧行组件 + `conversation-rows.ts` + 桥）。

### 5.9 P1b-2 第 2 步补强（已完成 · 桥等价性测试 + 修一个真 bug）

- **修 bug**：`session-rows-bridge` 里子会话的 `parentId` 原来直接取 `lineage.parent.id`（**会话 id**），而旧模型的对话父子边认**对话 id（句柄）** → 父会话驻留时子行挂不上父行（`buildConversationRows` 按 `parentId` 归组），计数也数不到。现在桥先建 `会话 id → 句柄 id` 映射再填 `parentId`。
- **等价性测试**（`web/src/features/sidebar/session-rows-bridge.equivalence.test.ts`，4 例）：同一批会话，旧两帧喂 `buildProjectTreeModel` 与 `session_rows` 经桥喂同一个模型 → 渲染的会话集合相等、每条会话只出一行、子会话挂在驻留父行下（`depth>0`）。
- **测试工程**：`tsconfig.tests.json` 补 `vite/client` 类型与 `web/src/build-id.d.ts`（web 侧测试首次 import `project-tree` → `use-chat` → CSS / `__BUILD_ID__`）。

### 5.10 P1b-2 第 2 步补强二（已完成 · 跨引擎子代理 + 去掉 `shadow` 字段）

- **修 flag 路径会丢行**：通用引擎的影子源原来只扫本项目的 `listConversations`，**漏了跨引擎子代理**（父是 pi 会话、cwd 在别的项目 → 旧 `emitUniversalConversations` 会把它们带进本项目）。现在按旧口径补进本项目（`project` 归到父行所在项目，只捞父不在通用引擎里的）。已知取舍：过渡期它们拿不到 `lineage`（父是 pi 的对话 id，不是本引擎的 `SessionKey`）→ flag 下先当顶层行。
- **去掉 `shadow` 字段**：`session_rows` 帧不再自称影子（`shared/protocol-server-messages.ts`、`emitSessionFrame`、两个适配器、测试同步）；协议仍是 v72（未发布）。
- 测试：`server/universal/session-rows-shadow.test.ts` +2 例（跨引擎子代理带进本项目；原生 `uconv-/subconv-` 子会话不重复带）。

### 5.11 P1b-2 第 2 步补强三（已完成 · 徽标保真：子代理预设 / 失败原因 / Bot）

按 `ConversationRow` 实际读的字段对表，补齐 flag 路径会丢的徽标：

| 字段                | 来源                                                         | 去向                                                                     |
| ------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `agentPreset`       | 通用引擎 `subagentType`                                      | `SessionBadges.agentPreset` → 桥 → `ConversationSummary.agentPreset`     |
| `error`             | 通用引擎 `subagentError`                                     | `SessionBadges.error` → 桥 → `ConversationSummary.error`                 |
| `botId` / `botName` | pi 对话事实（`ConversationFrameFact`，草稿行与盘上条目都挂） | `SessionBadges.botId/botName` → 桥 → `ConversationSummary.botId/botName` |

（`readOnly` / `channel` / `nativeCli` 已在 5.8、5.10 补过。）

**验收**：新增 3 例（通用引擎子代理徽标、pi Bot 徽标、桥透传）；`npm run typecheck` + 全量 `npx vitest run`（100 文件 / 478 用例）+ `npm run lint` 通过。

### 5.12 P1b-2 补强四（已完成 · 删死代码 + flag 期间的客户端影子比对）

- **删死代码**：`server/core/runtime/domains/history/rows.ts`（125 行，`buildConversationRows` / `ConversationRow` / `OpenConversationFact`）全库零引用（web 有同名但不同实现），连 `domains/history/index.ts` 的 re-export 一起删。
- **客户端影子比对**（`web/src/features/sidebar/session-rows-shadow-diff.ts` + `LeftPanel`）：flag 打开时，同一份模型**再算一遍旧两帧**，比对「渲染出来的会话集合 + 项目头在跑/未读计数」；只有差异签名变化时才在控制台打一条
  - 一致 → `[session-rows] 与旧路径一致`
  - 不一致 → `[session-rows] 与旧路径不一致：\n项目 <p>: 新路径少了 1 行（u-2）…`
  - 这让人工验收多一个自动信号（打开 flag 后看控制台即可），P2 删旧路径时本文件一起删。

### 5.13 P1b-2 收口（已完成 · flag 默认开，可秒回滚）

- `sessionRowsFlagEnabled()` **默认开**：侧栏默认吃 `session_rows`（经桥喂同一个模型）；旧两帧路径仍在，回滚 = `localStorage["keel:session-rows"]="0"`（或 `?session_rows=0`），重新打开 = `"1"` / `?session_rows=1`。
- **兜底不空栏**：服务端还没发过 `session_rows`（`sessionRows` 未定义或空对象）时自动退回旧路径。
- 影子比对（§5.12）随之默认生效：控制台会打 `[session-rows] 与旧路径一致` / `不一致：…`。
- 删死代码 `withConversationRow`（`shared/conversation-rows.ts`，仅自测引用）+ 对应单测。

**验收**：`npm run typecheck` + 全量 `npx vitest run`（101 文件 / 484 用例）+ `npm run lint` 通过。

**下一步（P2，纯删）**：删 `ownsOpenRow` / `claimed` / `sessionLinkKeysOf` / `subagentKeyPath` / `attachHistorySubagentCounts` / `buildProjectBlocks` 分族 / `shared/conversation-rows.ts` / 过渡桥 / 影子比对 / flag / 旧行组件；`session_rows` 成为唯一行帧，`PROTOCOL_VERSION` 再升一版。

### 5.14 影子比对加行级字段（已完成）

`diffSessionRowModels` 除了「会话集合 + 项目头计数」，现在也比**每行的显示签名**（身份 → `title / pinned / streaming / question / count / subagents / depth`）：

```
[session-rows] 与旧路径不一致：
项目 /proj/alpha: 行 u-2 字段不同（旧 title=修登录|pinned=false|count=42|subagents=0 / 新 …|subagents=3）
```

不比较顺序（`conversationOrder` 是全局单例，两次算模型会互相影响，严格比顺序会误报）。测试 9 例（新增 pinned 不同、子代理数不同两例）。

### 5.15 P2-a 删除（已完成 · 旧行归属链整条拆掉）

用户确认「不用等验收，直接删」。这一轮删掉的是**旧行归属链**（客户端 + 服务端 + 协议字段）：

| 删除                                                                                                                               | 位置                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `ownsOpenRow`                                                                                                                      | `web/src/features/sidebar/project-tree.ts`（行归属改由桥接时的 `resident` 决定） |
| `claimed` 跨项目去重账                                                                                                             | 同上（改由桥按 `SessionKey` 去重，一条会话只落一个项目）                         |
| `attachHistorySubagentCounts` 并集计数                                                                                             | 同上（改由 `SessionRow.lineage.childCount` → 桥写 `subagentTotalCount`）         |
| `sessionLinkKeysOf`                                                                                                                | 同上（身份归一化只留 `session-identity.ts` 一处）                                |
| `shared/conversation-rows.ts`（`conversationRowKind` / 类型）                                                                      | 整份删除；`isDefaultConversationTitle` 搬到 `shared/session.ts`                  |
| `server/conversation-rows.ts`（re-export shim）                                                                                    | 删除                                                                             |
| `ConversationSummary.rowKind`                                                                                                      | 协议字段删除（pi `frame.ts` / universal `session-list.ts` 不再算）               |
| `SentHistoryRows` + `host.sentHistory()` + `UniversalSession.sentHistory`                                                          | universal 的「已发过哪些历史行」记账整条删除                                     |
| `HistoryRoots.noteSentHistoryFiles/hasSentHistoryFile` + `ClientRuntime.hasSentHistoryRow` + `ConversationFrameFact.hasHistoryRow` | pi 侧同口径记账整条删除                                                          |
| `session-rows-flag.ts` / `session-rows-shadow-diff.ts`（+ 测试）/ 桥等价性测试 / `session-frame-shadow.test.ts`                    | 过渡件删除；换成 `server/session-frame-rows.test.ts`（新投影自身的不变量）       |

**净效果**：`session_rows` 成为侧栏**唯一**行数据源；`conversations` / `sessions` 帧退化为「内容 + 运行态」与分页列表；flag 与影子比对消失（没有第二条路径可回滚，回滚只能 revert 提交）。

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（99 文件 / 472 用例）+ `npm run lint`（0 error）+ `npm run check:protocol` 通过。

### 5.16 P2-a 收尾（已完成 · 分页对齐 + 适配器改名）

- **分页口径对齐**：`session_rows` 现在按会话列表条数截断（`SessionFrameInput.limit`；通用引擎传 `setUniversalSessionListLimit(host, project)`，默认 200）—— 与旧 `sessions` 帧同一口径，不会把上千行全推给客户端。pi 侧本来就用 `refreshSessions` 的 limit 扫。
- **改名去「影子」**：`server/universal/session-rows-shadow.ts` → `session-rows.ts`、`server/core/runtime/app/session-rows-shadow.ts` → `session-rows.ts`（+ 测试同名）；文件头注释里的「影子」说法一并去掉。
- 测试：`limit` 截断 2 例（`session-frame-rows.test.ts` + `universal/session-rows.test.ts`）。

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（99 文件 / 474 用例）+ `npm run lint`（0 error）+ `npm run check:protocol` 通过。

### 5.17 P2-b 评估（结论：桥保留为「视图适配器」，暂不重写行组件）

浏览器验收（eval）确认 P2-a 之后侧栏在真实数据上正常：`rows=12 / open=2 / history=10 / active=1`，无重复 `data-session-key`，点历史行能切会话。

对「删桥」的评估：

| 项         | 数字                                                                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桥本体     | `session-rows-bridge.ts` 120 行（纯函数 + 10 例单测）                                                                                                             |
| 要改的引用 | `ConversationRow.tsx` ~120 处 + `HistoryRows.tsx` ~55 处 + `project-tree.ts` / `ProjectsSection.tsx` / `LeftPanel.tsx` / `model.ts` / `conv-groups.ts` 共 ~200 处 |
| 收益       | 删掉 120 行适配器；组件直接吃 `SessionRow`（少一层间接）                                                                                                          |
| 风险       | 纯机械改动但覆盖侧栏全部渲染路径，且 `elsewhere` 行（`ElsewhereRunning`）没有 `SessionKey`，还要再造一层转换                                                      |

**结论**：桥就是这个架构里的**视图适配器**（协议 `SessionRow` → 旧组件 props 的唯一映射点），保留它比为了「文件消失」改 200 处更划算。真正值得做的后续是：把 `ConversationRow` / `HistoryRows` 的 props 逐步收窄到它们真正读的字段（而不是整份 `ConversationSummary`），届时桥自然缩小。

如果要继续 P2-b，建议按这个顺序（每步可独立验证）：

1. `HistoryRows` + `idleSessions` → `SessionRow`（较小的一半，先做）
2. `ConversationRow` + `ConvRowItem` → `SessionRow`（含 `elsewhere` 行转换）
3. 删 `session-rows-bridge.ts` 与其单测

### 5.18 P2-b 完成 + 行模型收敛（已完成）

- **行组件直接吃 `SessionRow`**：`ConversationRow` / `HistoryRows` / `RowWidgets` / `ProjectsSection` / `use-session-menu` / `LeftPanel` / `conv-groups` / `project-tree` 的 props 与内部读取全部换成 `SessionRow`；读取口径收在 `web/src/features/sidebar/session-row-view.ts`（`rowId` / `rowAddress` / `rowParentId` / `rowView` …）。
- **过渡桥删除**：`session-rows-bridge.ts` → `session-rows-split.ts`（只按 `resident` 分成运行行 / 历史行，输出仍是 `SessionRow`，不再生成 `ConversationSummary` / `SessionSummary`）。
- **行模型只留一份**：删 `session-rows-model.ts`（未被任何 UI 使用，是第二份行模型）；它的不变量由 `project-tree-blocks.test.ts` 在真正的 UI 行模型上守着（一条会话一行、pinned 优先、血缘嵌套、折叠隐藏）。
- **浏览器实测**（`localhost:5173`，真实数据）：行数随项目展开变化、**无重复 `data-session-key`**、点历史行后只剩**一个** active 行、点「显示更多」历史行 5 → 15 且分页文案更新。

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run` + `npm run lint`（0 error）+ `npm run check:protocol`。

### 5.19 P3 落地记录（部分完成 · 存储收敛 + 血缘单源 + idle LRU + 标题收单）

**已完成**

| 项                  | 落地                                                                                                                                                                                                                                                                                                                                                                          | 删 / 改                                                                                                                                                                                                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 存储层收敛          | `UniversalSessionStore` 读盘收成 `readCached` 单入口（`mtimeMs` + `size` 未变→解析 0 份）：`listConversations` / `loadConversation` / `findConversationById` / 跨项目子代理扫描共用缓存；返回外壳拷贝，进内存的活跃对话显式 `cloneUniversalConversation`；写 / 删 / 改名 / 导入维护缓存，目录里消失的文件剪掉                                                                 | `findLatestConversation` 旁路（#1227 未合入，无对应代码）；新增 `server/universal/session-store.test.ts`（8 例：排序过滤、解析 0 次、mtime 变才重解析、外壳隔离、load 独立一份、删改置顶、跨项目查 id、遗留目录导入）                                                 |
| 血缘二选一          | 行上父子边只认**子会话文件的父指针**（pi `keel/subagent-link` / universal `subagentParentId`），运行行 `parentId` 只是内存镜像；`SessionIndex.lineage()` 从 `SessionRecord.parent` 反查构边，`SessionFrame` 缺省吃 `index.lineage()`，适配器不再各自 `setEdge`                                                                                                                | 删 pi 父侧 `keel/subagent-child` 三处写点（spawn / detach 墓碑 / 删子转录墓碑）；登记表只剩扫描侧**导入源**（旧数据家族补全）；删协议 `SessionSummary.subagentChildCount`（`PROTOCOL_VERSION` 72 → 73，重生成 desktop 期望）；`session-index.test.ts` 补 lineage 用例 |
| idle LRU / 驻留上限 | `server/residency.ts`：策略常量（上限 12 / 空闲 15min / 巡检 60s）+ `pickIdleEvictions`（上限按全部驻留算，裁剪只走 `ResidencyRegistry.evictIdle`）；`server/universal/resident-eviction.ts`：通用引擎席位定时巡检，当前激活 / 在跑 / 置顶 / 待提问 / 未落盘草稿 / 只读原生子会话 / 常驻执行对话不可淘汰；放掉的只摘内存（驱动 + UI 桥条目），不删盘、不动会话 JSON、不删草稿 | 新增 `resident-eviction.test.ts`（6 例）+ `residency.test.ts` 补 `pickIdleEvictions`（3 例）；`UniversalSession` 端口补 `isTurnActive` / `releaseUiBridge`                                                                                                            |
| 标题双写收单        | 标题只写会话 JSON（universal）/ 转录（pi）；删读侧覆盖（`SessionListHost.sessionTitle` 与 `session-list` 的 savedTitle 覆盖）                                                                                                                                                                                                                                                 | 删 universal 4 处 `saveSessionTitle` 双写、删 `ClientStateStore.saveSessionTitle/getSessionTitle/deleteSessionTitle` 与 `projects-schema.sessionTitles`；`pinnedSessions` 仅 pi 使用且已是单写，保留；`universal-session.ts` 行数棘轮 2709 → 2707                     |

**验收（已跑）**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（100 文件 / 481 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v73，已 bump）。

**仍未做（P3 剩余 · 第二份真相清理）** → **已在 §5.20 完成**

### 5.20 P3 第二份真相清理（已完成 · `UnifiedSessionIndex` / 四个 `merge*` / 每引擎帧缓存）

| 动作     | 落地                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **新增** | `server/session-directory.ts`：`SessionDirectory`（跨引擎会话目录，**无落盘索引**：冷启动直接读通用引擎 `UniversalSessionStore`（mtime 缓存）与 pi 转录扫描，合并/去重/排序归 `SessionIndex`；`listSessions` 按旧 merge 口径置顶优先 + 最近活动降序 + `hasMore`；`searchSessions` 跨引擎元数据检索；`resolveEngine`；`knownEnginesForProject`；运行态 `noteConversations` / `findRunningConversation` 只放内存）+ `SessionFrameView`（每连接按引擎记最近一帧 `conversations` / `projects` / `sessions`，合并投影在会话层算好）+ `mergeSessionSearchResults` |
| **删除** | `server/unified-sessions.ts`（411 行，含落盘 `unified-sessions/index.json`、每引擎 running 缓存、未读落盘）、`server/unified-sessions-bootstrap.ts`、`server/unified-sessions.test.ts`、`server/multi-engine-merge.ts`（四个 `merge*` 并入 `SessionFrameView` / `mergeSessionSearchResults`）                                                                                                                                                                                                                                                               |
| **改写** | `MultiEngineBroker`：删 `conversationsByEngine` / `projectsByEngine` / `sessionsByKey` 三个整帧缓存，改持一个 `SessionFrameView`；帧进来只调 `record*` / `patchSession`，出帧只读 `merged*`；删除 / 改名 / 置顶不再更新索引（只写会话存储，下一次读自然看到）；`server/session-lifecycle.ts`、`ws-gateway/{index,hello}.ts`、`server/index.ts` 注入 `sessionDirectory`                                                                                                                                                                                      |
| **共用** | 通用引擎会话 → 目录条目映射抽成 `universalConversationRecord` / `crossProjectSubagentConversations`（`session_rows` 与跨引擎目录共用一份）；`UniversalSessionStore` 补 `listAllConversations()`（跨项目检索兜底，共用 mtime 缓存）                                                                                                                                                                                                                                                                                                                          |
| **文档** | `docs/design-philosophy.md` §4 去掉落盘 `unified-sessions/index.json`；`docs/project-outline.md` 补 `session-directory.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                  |

**验收（已跑）**

- `server/session-directory.test.ts`（11 例）：跨引擎冷启动列目录（不依赖 `index.json`）/ 置顶排序与 limit+hasMore / 跨引擎检索 / `resolveEngine`（通用 id、pi 路径、pi uuid）/ `knownEnginesForProject` / 运行态大小写不敏感命中 / `SessionFrameView` 的 conversations、projects、sessions 合并与 patch/prune/clear / `mergeSessionSearchResults` 去重与锚点优先。
- `npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run` + `npm run lint`（0 error）+ `npm run check:protocol`（v73）。

### 5.21 pi 侧驻留自动淘汰（补齐 §5.19 / §5.20 留下的最后一项）

P3 的 idle LRU 之前只在通用引擎席位落地（`server/universal/resident-eviction.ts`），pi 席位的保留对话（换走时 `shouldRetainOnDisplace` 为真）会一直留在 `ClientRuntime.registry` 里。本次补齐同一策略的 pi 侧巡检：

| 项           | 落地                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **新增**     | `server/core/runtime/app/resident-eviction.ts`：`piResidentSnapshots`（`registry` 里每条对话算成 `ResidentSnapshot`：`lastActiveAt = meta.lastActiveAt`、保护判定）、`sweepPiResidents`（`pickIdleEvictions` → 逐条 `host.dismiss`）、`startPiResidentSweep`（定时巡检，`unref`，席位 dispose 自停）。**策略与上限单源仍是 `server/residency.ts`**（上限 12 / 空闲 15min / 巡检 60s）                                                    |
| **保护口径** | 当前激活 / 在跑（`phase: running`）/ 压缩中 / 排队中有消息（`queues.total()`）/ `turnInFlight` / 置顶（内存 + 磁盘钉子合流，`SessionConversations.isPinned`）/ 待答提问 / 原生 CLI / 未落盘草稿与一次性子代理（`ephemeral` / `kind: subagent`）/ 只读对话 / 有活着的子对话的父对话 / 跨引擎子代理父对话 / 委派的常驻执行对话（`delegateConvId`）/ 宿主证据（子代理运行、等唤醒订阅、在跑后台任务、阻塞终端、评审、向导、投递在飞、在流） |
| **放掉**     | 走既有 `dismissConversation(id, false)` handler：退役 → 摘出注册表 → 释放 SDK 会话 → `session_patched` 补丁帧 + 刷新历史列表（`session_rows` 随之重发），**不删盘、不动转录**；单条失败不拦其余                                                                                                                                                                                                                                          |
| **接线**     | `ClientRuntime.startResidentSweep(options?)`（幂等；`dispose` 时停）；`CoreEngine.attach` 在连接建好（首条空白对话已落座）后启动，重连 / 收养孤儿运行时也会补启                                                                                                                                                                                                                                                                          |
| **测试**     | 新增 `server/core/runtime/app/resident-eviction.test.ts`（7 例）：保护判定两组（内核事实 + 宿主证据 / 血缘 / 委派）、证据扫描抛错按未知处理、超上限 + 空闲淘汰顺序且保护项留下、不超上限 / 不空闲不动、单条 dismiss 抛错不拦其余 + disposed 不放、定时巡检（假定时器）且 dispose 自停                                                                                                                                                    |

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run` + `npm run lint`（0 error）。

### 5.22 旧帧退场 · 第 1 步（`session_rows` 带分页下界 + 跨引擎合并，侧栏分页/回执切到行帧）

旧帧退场的第一刀：把侧栏还在读旧 `sessions` 帧的**分页下界**（`hasMore`）与 **`list_sessions` 回执**切到 `session_rows`；`conversations` / `sessions` / `projects` 帧本体仍在（通知/改名/项目元数据等下一步再迁）。

| 项             | 落地                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **协议**       | `session_rows` 增加可选 `hasMore?: boolean`；`PROTOCOL_VERSION` 73 → 74（重生成 `desktop/protocol-expectation.ts`）                                                                                                                                                                                                                                                                                      |
| **pi 侧**      | `refreshSessions` 的 `hasMore` 进 `RefreshSessionsResult`，`emitPiShadowSessionRows` / `host-frames.pushSessionsFor` 透传进 `session_rows`                                                                                                                                                                                                                                                               |
| **通用侧**     | `emitUniversalShadowSessionRows(host, engine, { project?, hasMore? })`：目标项目不再固定当前工作区（侧栏展开别的项目时与旧 `sessions` 帧同一目标），内存对话按项目过滤，`hasMore` 与 `historyRowsPage` 同源；`pushUniversalSessionsForCwd` 补发目标项目的 `session_rows`                                                                                                                                 |
| **跨引擎合并** | `SessionFrameView` 新增 `recordSessionRows` / `mergedSessionRows` / `pruneSessionRows` / `clearProjectSessionRows`：按项目归一化键 × 引擎记最近一帧，合并（置顶优先、创作时间降序、`hasMore` 取或）；`MultiEngineBroker` 拦截引擎 `session_rows` 帧、合并后下发（此前只转发当前激活引擎的行帧，跨引擎行会互相顶掉）；`delete_session` 剪缓存行并重发、`delete_project_sessions` 清空并发行空帧           |
| **web 状态**   | `ChatState.sessionRows: Record<string, SessionRowsFrame>`（`{ rows, hasMore? }`，`SessionRowsFrame` 在 `web/src/types.ts`）；reducer `session_rows` 存元数据、`optimistic_delete_session` / `optimistic_delete_project_sessions` 同步摘行/清行；`session-rows-split.ts` 加 `sessionRowsHasMoreByProject`                                                                                                 |
| **侧栏**       | `useSessionListRequests` 改等 `sessionRows[项目].rows` 换新（不再看旧 `sessions` / `projectSessions` / `projectSessionsPartial`，预热帧不参与）；`useProjectTree` 只传 `sessionRows`；`LeftPanel` 用 `sessionRowsHasMoreByProject` 喂 `buildProjectTreeModel.projectSessionsHasMore`；`LeftPanelProps` 删除 `projectSessionsHasMore` / `projectSessionsPartial`（WorkspaceShell 不再传）                 |
| **测试**       | `server/session-directory.test.ts` +3（行帧合并排序/`hasMore` 取或、`pruneSessionRows` 按地址/id 摘行、`clear`）、`server/session-frame.test.ts` +1（`hasMore` 透传）、`server/universal/session-rows.test.ts` +1（目标项目 + 内存对话过滤 + `hasMore`）、`web/src/state/chat/reducer/sessions.test.ts` 更新 + 乐观删会话/删项目清行、新增 `web/src/features/sidebar/session-rows-split.test.ts`（2 例） |

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（104 文件 / 512 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v74）。

### 5.23 旧帧退场 · 第 2 步（侧栏与删项目未读不再读旧 `sessions` 帧）

- `useSidebarLayout` 的历史行改名确认：`sessionName(path)` 从旧 `sessions`/`projectSessions` 改查 `sessionRows`（按 `rowAddress(row) === path` 找行，取 `displayName || title`）；`LeftPanelProps` 删除 `sessions` / `projectSessions` 两个整帧 props，`WorkspaceShell` 不再传。
- `send.ts` 的 `delete_project_sessions` 清未读：行来源从 `currentChat.sessions + projectSessions` 改为 `sessionRows` 里 `row.project === targetKey` 的行（`rowAddress(row)` 作为未读键）。
- 侧栏侧（`LeftPanel` / `useProjectTree` / `useSidebarLayout` / `useSessionListRequests`）对旧 `sessions` / `projectSessions` / `projectSessionsHasMore` / `projectSessionsPartial` 的读取全部归零；旧帧仍存在于协议与缓存层（下一步迁通知/改名/项目元数据后整帧删除）。

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（104 文件 / 512 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v74）。

### 5.24 旧帧退场 · 第 3 步（提问横幅 / 通知 / 交接 / 侧栏项目推导与改名确认切到行帧）

- **协议**：`SessionActivity` 增加 `questionId?: string`（`PROTOCOL_VERSION` 74 → 75，重生成 desktop 期望）；通用引擎 `emitUniversalShadowSessionRows` 的 activity 带上 `questionId`（`question` 原文首题同源）。
- **`App.tsx`**：待答提问横幅从 `chat.conversations` 改扫描 `sessionRows` 里 `activity.question !== undefined` 的行（`rowId` 作会话 id、`activity.questionId` 作去重键）；native CLI 缓存清理的 live 集合也改由行 `rowId` 集合。
- **`NotificationPopover`**：通知目标会话存活判定改扫 `sessionRows`（`rowId`）。
- **侧栏**：`useProjectTree` 的项目出现集合改取行的 `row.project`（不再读 `conversations.cwd`）；`useSidebarLayout` 的对话改名确认改从 `sessionRows` 按 `rowId` 匹配；`useHandoffMenu` 的目标列表由 `LeftPanel` 从行构造（`rowId` + `displayName || title`）；`LeftPanelProps` 删除 `conversations` prop，`WorkspaceShell` 不再传。
- **剩余旧帧读点**：`use-app-notifications-tts`（完成/后台任务/提问通知）、`use-chat`/`AppModals`/`use-workspace-navigation`/`BarItem` 的 `projects`、`send.ts`/`frames/session.ts` 的 `recordUserPrompt`（排序目标）、`session-cache` 的会话缓存与 `elsewhere`（仍在 `conversations` 帧）。

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（104 文件 / 512 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v75）。

### 5.25 旧帧退场 · 第 4 步（完成/提问通知与对话排序目标改吃行帧）

- **通知 / 音效 / TTS**（`use-app-notifications-tts`）：`diffStreamingCues` 的会话摘要改由 `sessionRows` 行构造（`id = rowId`、`activity.streaming/pending`、`badges.error`、`isSubagent = !persisted && 有父`）；完成未读标记与后台任务通知的 `sessionId` / `sessionFile` 取行的 `key.id` / `address`；提问通知循环改扫行的 `activity.question` / `activity.questionId`；依赖从 `chat.conversations` 换成 `chat.sessionRows`。
- **对话排序目标**：`session-rows-split.ts` 新增 `conversationOrderTargets` / `findSessionRow` / `findSessionRowBySessionId`；`send.ts`（prompt / terminal_cli_paste）与 `frames/session.ts`（新对话首帧 / native CLI 提交）的 `recordUserPrompt` 不再传旧 `conversations`，改传由行折算的目标列表（父子边折算成父行 `rowId`）。
- **测试**：`session-rows-split.test.ts` +2（排序目标折算、按 rowId / sessionId 查找）。
- **剩余旧帧读点**：`projects`（项目列表/名称/沙盒：`use-chat`、`AppModals`、`use-workspace-navigation`、`BarItem`、`useSidebarLayout` 项目改名）、`session-cache` 的会话/对话缓存预填、`elsewhere` 列表（仍在 `conversations` 帧）。

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（105 文件 / 514 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v75，无协议改动）。

### 5.26 旧帧退场 · 第 5 步（`elsewhere` / 活动对话 id 并入行帧，web 不再状态化 `conversations`）

- **协议**：`session_rows` 帧增加 `elsewhere?: ElsewhereRunning[]` 与 `activeId?: string`（`PROTOCOL_VERSION` 75 → 76，重生成 desktop 期望）。
- **引擎侧**：`emitSessionFrame` 透传两个字段；pi `host-frames.pushSessionsFor` 传 `runtime.options.elsewhere?.()` 与 `runtime.activeConversationId()`；通用引擎 `emitUniversalShadowSessionRows` 传 `host.elsewhere()` 与 `host.activeConversationId()`。
- **broker 合并**：`SessionFrameView` 按引擎记最近一帧 `elsewhere` / `activeId`（`recordSessionRows` 的 extras）；`mergedSessionRows(project, { activeEngine, cliOverlay })` 输出合并 `elsewhere`（按引擎打标，与旧 `conversations` 合并同口径）与活动对话 id（CLI 覆盖期取 pi）。
- **web**：
  - `session_rows` 帧 reducer 同步写 `elsewhere` 与 `activeConversationId`；`frames/lists.ts` 透传；
  - 导航 op（`navigation-ops/catalog.ts`）的会话 / 新对话落地也认 `session_rows.activeId`；
  - `use-plugin-host-bridge` 的 `listSessions` 改由行构造（resident → running、persisted 非驻留 → history、`elsewhere` 照旧）；
  - 删除 `ChatState.conversations` 与 `session-cache` 的 `conversations` 快照（`readCachedConversations` / `writeCachedConversations`，`readCachedConversations` 早已无人调用）；`conversations` 帧 reducer 只剩过渡性地写 `elsewhere` / `activeConversationId`。
- **测试**：`session-directory.test.ts` +1（行帧 `elsewhere` 合并打标 + `activeId` CLI 覆盖）、`universal/session-rows.test.ts` +1（行帧带 `elsewhere` / `activeId`）、`reducer/sessions.test.ts` +1（行帧落 `elsewhere` / `activeConversationId`）。
- **剩余旧帧读点**：`projects` 帧（项目列表/名称/沙盒元数据：`use-chat`、`AppModals`、`use-workspace-navigation`、`BarItem`、`useSidebarLayout` 项目改名、`useProjectTree` 的 `projects`）；`sessions` 帧的本地缓存（`writeCachedSessions` / `readCachedSessions` / `sync_cached_sessions`，预填与 `terminals-workspace` cwd 切换）。

**验收**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（104 文件 / 517 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v76）。

### 5.27 旧帧退场 · 第 6 步（旧 `sessions` 帧全链路退场：web 状态/缓存 + 服务端停发与路由 + 协议 v77）

三个互不重叠的文件范围由并行子代理分派、串行集成（`3aa4aca2d` + `b8e3dec40` + `fbe3df1f8`）：

| 切片                        | 落地                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 文件范围                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **web 状态与本地缓存**      | 删 `session-cache.ts` 整条历史会话缓存（`readCachedSessions` / `writeCachedSessions` / `sessionsStorageKey` / `clearCachedSession` / `clearCachedSessionsForProject` / `isSessionMatchingProject` / `clearCachedProject`）；删 `ChatState.sessions` / `projectSessions*` 与 `sync_cached_sessions` / `sessions` / `session_patched` 旧状态分支；`use-chat` 首屏预填与 `terminals-workspace` cwd 切换不再读缓存；`sessions` 帧处理器删除、`session_patched` 保留空处理器（服务端仍转发改名/钉住回执，侧栏行由整帧刷新） | `web/src/state/chat/**`、`web/src/features/chat/use-chat.ts`、`web/src/use-chat.ts`、（连带）`web/src/features/sidebar/{project-tree.ts,components/ProjectsSection.tsx}`                     |
| **服务端停发 + 路由改行帧** | pi `refreshSessions` 不再发 `sessions` 帧（`sent` 语义保留为「本轮结果可交付」）；通用引擎 `sendSessionList` / 两处 refresh 不再发 `sessions` 帧（`hasMore` 仍喂行帧）；broker 删除 `sessions` 分支、`list_sessions` 的 `partial` 预热帧与 `SessionFrameView` 旧 sessions 缓存；新增 `recordSessionRowsRouting`（`convEngineMap` / `sessionEngineMap` / `nativeCli*` 由行帧推导）与 `SessionDirectory.noteSessionRows`（`findRunningConversation` 同时查行帧账）                                                       | `server/core/runtime/domains/history/*`、`server/core/runtime/app/host-frames.ts`、`server/universal/session-list.ts`、`server/multi-engine.ts`、`server/session-directory.ts` + server 测试 |
| **协议与残帧清理**          | 删除 `sessions` 帧协议类型；`PROTOCOL_VERSION` 76 → 77；重生成 desktop 期望；删除 web 空 `sessions` 处理器与 server 死守卫；补回 `session_patched` 空处理器                                                                                                                                                                                                                                                                                                                                                            | `shared/protocol-server-messages.ts`、`shared/protocol-version.ts`、`desktop/protocol-expectation.ts`、`web/src/state/chat/frames/lists.ts`                                                  |

**并行说明**：`projects` 帧暂未拆成并行切片——它的任何改动都要与 `shared/protocol*` 和 `server/multi-engine.ts`（broker 聚合）一起做，与「服务端停发 + 路由」文件范围重叠；等 `conversations` 帧退场时一并决定「保留精简项目帧 / 并入行帧」。

**验收（集成后整树实跑）**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（107 文件 / 525 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v77）。

**仍未退场的最后一张旧帧**：`conversations`（引擎仍发、broker 仍合并转发；web 仅剩过渡 reducer 写 `elsewhere` / `activeConversationId`，而两者已由 `session_rows` 提供；`projects` 帧保留作项目元数据来源，待决定是否并帧）。

### 5.28 旧帧退场收尾 · 第 7 步（`conversations` 与 `session_patched` 退场，v78；`projects` 帧保留）

由独立子代理完成并集成（commit `82607999e`）：

| 项                             | 落地                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **服务端停发 `conversations`** | pi `domains/history/frame.ts` 删 `buildConversationsFrame`/`pushConversationsFrame`；`session-surface.ts` 的 `conversations().push()` 改为 `frames.resendSessionRows?.()`（剪内存态 + 重发 `session_rows`）；新 `host-frames.resendSessionRows` 用**最近一次扫盘缓存 entries + 当前 facts/elsewhere/activeId** 重发（不重扫磁盘，覆盖新对话/切对话/流式起止/提问/elsewhere/activeId 变化）；通用引擎 `emitUniversalConversations` 不再发帧，调用点改直接 `emitUniversalShadowSessionRows`（保留 `notifyPluginConversationChanged` / `refreshUiBridge`） |
| **broker 清理**                | 删 `conversations` 帧分支与 `SessionFrameView` 的 conversations 缓存 / `mergedConversations` / `hasConversations` / `emitMergedConversations`；引擎切换 / CLI overlay 切换改 `emitAllMergedSessionRows()`（按 `frames.projectKeys()` 重发行帧，`activeId` 由 overlay 算）；`SessionDirectory` 删 `noteConversations` 与 `runningByEngine`，运行态账只剩 `noteSessionRows`                                                                                                                                                                               |
| **`session_patched` 退场**     | 审计确认 pi / universal 的改名、钉住、删除都会刷新 `session_rows`（`refreshCwdSessions` / `refreshSessions` / `refreshSessionsFor`）；删除协议帧、服务端转发、`ClientFrames.patchSession`、dispatch 接线与 web 空处理器                                                                                                                                                                                                                                                                                                                                 |
| **协议**                       | 删 `conversations` 与 `session_patched` 帧变体；`PROTOCOL_VERSION` 77 → 78，重生成 desktop 期望（`ConversationSummary` 类型保留：`SessionDirectory.noteSessionRows` 内存态与 `use-session-menu` 类型仍用）                                                                                                                                                                                                                                                                                                                                              |
| **web**                        | 删 `conversations` / `session_patched` 帧处理器、Action 与 reducer case；`frames/types.ts` 适配；`navigation-ops` 只认 `session_rows.activeId`                                                                                                                                                                                                                                                                                                                                                                                                          |
| **测试**                       | 更新 `universal/session-list.test.ts`、`session-directory.test.ts`、`multi-engine.test.ts`；新增 `host-frames.test.ts`（缓存条目重发不扫盘、运行态变化/改名/钉住/删除后行帧刷新）、`universal/session-row-refresh.test.ts`（真实 `UniversalAgentService` 下改名/钉住/删除经行帧刷新、全程无 `conversations`）                                                                                                                                                                                                                                           |
| **`projects` 帧决策**          | **保留**为正式的项目元数据帧（项目列表 / 名称 / 沙盒元数据，行帧只有单行 `project`，无法表达空项目与项目级元数据）；不是行帧替代对象，旧行帧退场到此完成                                                                                                                                                                                                                                                                                                                                                                                                |

**验收（集成后整树实跑）**：`npm run typecheck`（6 tsconfig）+ 全量 `npx vitest run`（109 文件 / 530 用例）+ `npm run lint`（0 error）+ `npm run check:protocol`（v78）。
