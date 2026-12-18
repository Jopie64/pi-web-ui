# Phase 2：组合根收窄（总记录）

- 日期：2026-12-17
- 状态：完成
- 关联：[`docs/project-outline.md`](../docs/project-outline.md)、[`docs/design-philosophy.md`](../docs/design-philosophy.md)、[`2026-12-17-ws-gateway-split.md`](2026-12-17-ws-gateway-split.md)、[`2026-12-17-pi-engine-module.md`](2026-12-17-pi-engine-module.md)

## 结果

`server/index.ts` 从 **5082 行**收窄到 **1062 行**，其余能力全部落在 `server/modules/<feature>/index.ts`：

```
modules/
  background-boot/         启动期后台执行者登记
  canvas-runtime/          画布编排器 / 广播 / 触发器存储·执行器·轮询器
  client-push/             客户端推送单例
  device-center-runtime/   设备中心、Bot 注册表/草案、群路由
  engine-hooks/            引擎钩子（移动推送、设备事件、计划退出等）
  engine-pool/             ACP 引擎池
  engine-registry/         ensureEngine 引擎分派 + pi 内核装配入口
  engine-service/          EngineService 门面
  health/                  /api/health
  http-assets/             主题 / 语言包 / 目录创建 / 主题 CSS
  http-auth-gate/          口令/会话校验与 401 回执
  http-auth-routes/        setup 页、登录表单、会话换取/查看/注销/吊销
  http-files/              附件 / 文件 / 预览 / office 媒体 / 后台任务日志·stdin / 文件管理器
  http-origin/             Origin 策略
  http-pipeline/           host 守卫 / 设备 LAN / CORS / body 解析
  http-plugins/            插件 API / 代理 / 前端与共享 SDK 文件
  internal-mcp/            内部 MCP 端点
  kernel-boot/             数据目录锁
  owner-routing/           跨客户端路由拒绝回执
  pi-engine/               pi → keel 内核装配
  plugin-client-ports/     插件客户端/宿主能力端口
  plugin-consent/          插件授权 / 权限 / DOM 同意状态机
  request-auth/            口令与会话判据
  runtime-accessors/       引擎清单、活跃引擎、并行同伴、每客户端 UI 上下文、技能目录
  scheduler-runtime/       调度器、客户端推送接线、三类广播
  shutdown/                信号与停机流程
  web-static/              界面静态资源
  ws-gateway/              WS 升级、连接分派、转发、本地命令、心跳、出帧辅助
```

## 不变量

- 模块之间只按下层单源 import；**没有任何模块再 type-only 引用组合根**（`server/modules/layering.test.ts` 守卫：不反向依赖 `server/index.ts`，也不依赖 `web/desktop/mobile/browser`）。
- 每个模块的装配面（deps）定义在模块自身，用下层真实类型，不再用 `typeof 根变量`。
- 行为逐字搬移：不改响应、状态码、cookie、限速或消息形状；有状态单例仍是同一实例。
- 组合根只做：读环境与配置、创建单例、把实例注入模块、启动/停机。

## 保留在组合根的职责（有意为之）

- 环境变量与配置常量（`HOST`/`PORT`/`DATA_DIR`/`CWD`/主题与语言目录等）。
- 单例的创建顺序与互相引用（例如 `wss`、`service`、`pluginMgr`、`scheduler` 之间的先后）。
- 小路由与中间件挂载点、`listen` 与启动横幅、信号处理安装。
- `engineHolders` 等少数访问器的依赖图（它们就是「引擎清单唯一派生点」本身）。

## 验证

- `npm run typecheck`（6 个 tsconfig）· `npx vitest run`（171 用例）· `node scripts/check-protocol-sync.mjs` · `npm run i18n:check` · `oxlint server/index.ts` 全绿。
- 真实启动冒烟：`node --import tsx server/index.ts` + `/api/health`、`/setup`、`/`、`/__pi/session` 均 200；冒烟还抓到一个引擎预热早于单例初始化的 TDZ 顺序 bug 并已修复。

## 后续

`docs/project-outline.md` 的大文件清单里还有 `server/universal/universal-session.ts`、`server/plugins.ts`、`server/device-center/hub.ts`、`shared/protocol.ts` 等，可按同一「按依赖层级」方法继续。
