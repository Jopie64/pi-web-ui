# HTTP 鉴权路由抽出（Phase 2）

- 日期：2026-12-17
- 状态：已完成
- 关联：[`docs/project-outline.md`](../docs/project-outline.md) Phase 2、[`docs/design-philosophy.md`](../docs/design-philosophy.md)

## 背景

`server/index.ts` 收窄到组合根后，HTTP 鉴权面仍散在根里：setup 页与保存、口令登录表单、会话换取/查看/注销/吊销。鉴权判定（`request-auth/`）与门禁（`http-auth-gate/`）已在 modules 里，这三组路由是同一层的剩余部分。

## 范围

新模块 `server/modules/http-auth-routes/`：

- `GET /setup`、`GET /api/setup/status`、`POST /api/setup/save`
- `POST /__pi/auth`（原生表单登录，必须在门禁之前注册）
- `POST /__pi/session/exchange`、`GET /__pi/session`、`POST /__pi/session/logout`、`POST /__pi/session/revoke`

依赖面（`HttpAuthRoutesDeps`）只注入有状态的东西：`getAuthToken/setAuthToken`（根里是 `let AUTH_TOKEN`）、`authSessions`、`closeSocketsForSids`、`requestAuth` 的三个判据、监听常量与 `DATA_DIR`。其余（`setupGate`、`saveSetupConfig`、`loginFailureLocation`、限速、cookie 工具）由模块直接 import 单源。

## 不变量

- 行为逐字搬移，不改任何响应、状态码、cookie 或限速语义。
- 登录表单路由仍注册在门禁中间件之前。
- `setupGate` 仍从组合根 re-export（`export { setupGate }` 不变）。
- 挂载点移到 `authSessions`/`requestAuth` 创建之后，路径与中间件顺序上与原来等价（无重叠路径）。

## 验证

- `npm run typecheck` 零错误；`npx vitest run` 全绿；`node scripts/check-protocol-sync.mjs` 通过。
- 新增 `server/modules/http-auth-routes/index.test.ts`（10 例：路由注册位置、setup 状态、登录成功/失败、会话换取、列表、注销、吊销全部/指定）。
- `server/index.ts` 3119 → 2963 行。
