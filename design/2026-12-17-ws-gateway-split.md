# WS 网关拆分：从 92 个散依赖到按职责的端口

## 一、背景与问题

`server/modules/ws-gateway/index.ts`（1348 行）是从 `server/index.ts` 原样搬出的连接处理函数。搬迁只保证行为不变，不保证设计达标。对照 `docs/design-philosophy.md` 的准则，它现在违反了三处：

1. **依赖面失控**：`WsGatewayDeps` 有 92 个平铺字段。任何一个改动都要在类型、调用点、解构三处同步。
2. **职责混杂**：一个函数同时做连接生命周期（握手、心跳、鉴权、断开清理）、20 个本地命令（见下）、以及把其余消息转发给 broker/dispatch。
3. **没有端口**：模块直接捏着具体服务（终端、画布、设备中心、插件……），而不是只依赖自己行为需要的接口。

本地命令清单（switch case，共 20 个，其余消息走转发）：

`prompt` · `abort` · `abort_bash` · `retry_last` · `queue_remove` · `draft_update` · `get_state` · `get_commands` · `get_tool_info` · `get_tool_prompt` · `set_locale` · `check_update` · `check_updates_all` · `check_plugin_updates` · `restart_service` · `take_over_conversation` · `open_shared_conversation` · `open_scheduled_conversation` · `peek_elsewhere_question` · `navigate_question`

## 二、方案

按职责拆成三个子模块，每个声明自己的窄端口：

```
server/modules/ws-gateway/
  index.ts        # 只做组装：upgrade → connection → 分派给下面三个
  connection.ts   # 生命周期：鉴权、TrackedWebSocket 记账、心跳/延迟、socket 计数/静默、断开清理
  local-commands.ts # 20 个本地命令：只拿它们真正用到的服务
  forward.ts      # 其余消息：broker / dispatch 的唯一入口
```

端口示例（不是最终签名）：

```ts
// connection.ts
interface ConnectionPorts {
	auth: (req: IncomingMessage) => AuthOutcome;
	registry: { add(ws: TrackedWebSocket, clientId: string): void; remove(ws: TrackedWebSocket): void };
	onSocketOpen(): void;
	onSocketClose(): void;
	quiesceState(): boolean;
	heartbeat: { intervalMs: number; timeoutMs: number };
}

// local-commands.ts
interface LocalCommandPorts {
	conversations: { getState(...): ...; takeOver(...): ...; openShared(...): ... };
	updates: { check(): ...; checkAll(): ...; checkPlugins(): ... };
	questions: { peek(...): ...; navigate(...): ... };
	tools: { info(...): ...; prompt(...): ... };
	locale: { set(...): ... };
	service: { restart(): ... };
}

// forward.ts
interface ForwardPorts {
	broker: MultiEngineBroker;
	dispatch: (msg: ClientMessage, ws: TrackedWebSocket) => boolean;
}
```

原则：

- `index.ts` 只组装；子模块之间不互相 import。
- 端口按「行为」而不是「对象」命名；同一服务在两个子模块里需要不同行为时，各自声明各自的部分。
- 92 个字段先按这三个子模块切分（类型检查会逼出遗漏），每个子模块内部再收敛。

## 三、成本与取舍

- 收益：依赖面从 92 降到每个子模块 ~15-30；改一条命令只碰一个文件；`WsGatewayDeps` 类型块消失。
- 成本：一次较大的机械搬迁；消息处理顺序与副作用顺序必须保持（同一条消息的处理顺序不能变）。
- 不做「按消息家族全拆」：broker/dispatch 已经承担了大部分家族，网关只留本地命令。

## 四、不变量与守卫

- 连接建立/清理顺序不变：`clients.add → noteSocketOpen → ... → clients.delete → noteSocketClose`。
- 心跳看门狗行为不变（30 秒无 beat 关闭）。
- 鉴权失败路径不变（HTTP 升级拒绝）。
- `dependency-boundaries.test.ts` 保持绿；新增子模块的就地测试（连接记账、本地命令的路由表）。
  已落地：`server/modules` 只能以 type-only 方式引用组合根 `index`（防止模块反向依赖）。
- 冒烟：起服务，浏览器连接，发一条 prompt，断网重连。

## 五、实施记录：`forward.ts`（2026-12-17，已完成）

三次尝试后落地的方案：

- **无状态工厂直接 import**：正文用到的 21 个导入符号，从网关的 import 语句原样复制（同目录，相对路径不变）。
- **函数级依赖用 `Pick<WsGatewayDeps, ...>`**：26 个连接级对象（`service`、`scheduler`、`pluginMgr`…）本来就是 `WsGatewayDeps` 的字段，`ForwardDeps` 直接引用同一份声明，**不复制类型**、不逐个手写。
- **`ForwardLink`** 只钉连接级端口：`send` / `sendShared` / `clientId()` / `closed()` / `dispatch` / `applyDomConsent`。
- `clientId` 是 `let`：正文开头取一次并收窄成 `cid`；`closed` 每次实时读。
- 之前两次失败的原因：第一次 `typeof` 在模块级看不到函数内局部；第二次简写属性缺少类型来源。第五版方案同时消除了这两个问题。

验证：`npm run typecheck` 零错误；`npx vitest run` 121 个用例通过。

### `local-commands.ts`（同日完成）

- 拆出 `dispatch`（约 200 行、20 类本地命令）→ `createLocalCommands(deps)`，274 行。
- 同一配方：导入名直接复制；7 个网关字段走 `Pick<WsGatewayDeps, ...>`；`LocalCommandLink` 钉连接级端口（`send`、`clientId()`、`closed()`、`broker()`、`clientCwd()`、`setClientCwd()`、`attachDone()`、`ws`、`windowTap`、三个 `handle*Engine`、晚绑定的 `dispatchToSession`、`pending`）。
- 5 个 `let` 变量用 getter，`clientCwd` 额外一个 setter；`cid` 在取到后立刻收窄，避免 getter 丢失类型收窄。
- `ws-gateway/index.ts`：1178 → **1004 行**；`forward.ts` 441 行；`local-commands.ts` 274 行。

### `connection.ts`（部分完成）

- 连接保活（ping/pong、延迟采样、`TrackedWebSocket` 存活标记）拆到 `connection.ts` 的 `trackSocketLiveness(ws)`，只碰 socket 自身字段。
- 心跳看门狗与 HTTP upgrade 处理器随后一并归位：`startHeartbeat(wss, maxBackpressureBytes)` 现在由 `connection.ts` 持有，upgrade（tunnel 代理 / 插件代理 / `/ws` 鉴权握手）在 `ws-gateway/index.ts` 内注册；组合根只传 `httpServer`、`wss`、设备中心实例与鉴权判据，并接收返回的 `heartbeatTimer` 用于停机清理。
- 剩余的 hello 超时与 close 清理未再拆：它们与 `clientId / closed / broker / pending / helloTimer / snapshotRetryTimer` 等连接级变量一一绑定，拆出去需要再定义一套约 12 个字段的端口，而收益只是 `index.ts` 再减百余行。列为**有意延后**，等引擎/终端接线整体收拢时一并做。

## 六、实施步骤

1. 先把 `forward.ts` 拆出来（最小、纯转发），deps 收敛。
2. 再拆 `connection.ts`（生命周期），`index.ts` 只剩 upgrade + 组装。
3. 最后拆 `local-commands.ts`，按命令清单分组成对象映射，避免长 switch。
4. 每步跑 `npm run typecheck` + `npx vitest run` + 冒烟。
