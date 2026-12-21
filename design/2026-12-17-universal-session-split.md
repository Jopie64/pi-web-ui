# universal-session 分层拆分（记录）

- 日期：2026-12-17
- 状态：进行中（按需继续）
- 关联：[`docs/project-outline.md`](../docs/project-outline.md) §3 Phase 2、[`2026-12-17-phase2-composition-root.md`](2026-12-17-phase2-composition-root.md)

## 背景

`server/universal/universal-session.ts` 是 `UniversalSession`（`DispatchSession` 的实现）巨型类。同一目录已经按「组合根 + 分层模块」拆出 turn/session/子代理等卫星文件；行数由 `universal-session.test.ts` 的棘轮守卫（只降不升）。

## 已抽出的块

| 模块                | 内容                                                                                                      | 端口                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `approval-queue.ts` | 工具审批：待批表 + 超时计时器、人工决议、无人可答/无人值守超时自动拒绝、按会话批量拒绝、快照投影          | `ApprovalQueueHost`（clientId / sinkCount / canWaitForDetachedClient / defaultDriver / send / emitNotice） |
| `model-registry.ts` | 模型目录（provider/id 与裸 id 双键）与上下文窗口唯一读取口径（本地 override → 目录发现 → 引擎运行时自报） | 无（纯状态容器）                                                                                           |

`UniversalSession` 只保留委托方法与对外的 `DispatchSession` 形状；两张私有表、计时器和窗口解析逻辑整体移出。

## 不变量

- 行为逐字搬移：审批帧、回执、拒绝原因、超时语义、快照投影字段不变。
- 子代理审批仍在它自己的 driver 上决议（`entry.driver ?? defaultDriver`）。
- 上下文窗口仍只有一个读取口径；不用本地推导值回填运行时窗口。
- 棘轮基线随每次抽取下调（当前 3000）。

## 验证

- `npm run typecheck` · `npx vitest run` · `node scripts/check-protocol-sync.mjs` 全绿。
- 新增 `approval-queue.test.ts`（4 例）与 `model-registry.test.ts`（3 例）。

## 后续候选

同目录仍有可继续分组的候选：快照出帧、压缩生命周期、回合收尾、历史行/左栏、座椅接管等（已有部分卫星文件）。
