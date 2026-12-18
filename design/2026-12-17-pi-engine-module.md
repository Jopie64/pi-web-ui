# pi 内核引擎模块抽取（Phase 2，已实施）

## 一、背景与问题

`server/index.ts` 从 5082 行降到 4673 行后，最大的单块是 `ensureEngine()` 里的 pi 内核引擎组装：

- 位置：`ensureEngine` 末尾的 `if (!piServiceInstance) { piServiceInstance = new CoreEngine(CWD, { ... }) }`。
- 体量：约 300 行对象字面量，引用约 70 个组合根本地对象（服务、存储、管理器、工具工厂、适配器）。
- 风险：这是所有对话的运行时核心，类型检查只能保证形状，不能保证语义；新测试体系目前没有覆盖它的契约测试。

## 二、方案

新建 `server/modules/pi-engine/index.ts`，导出 `createPiEngine(deps): EngineService`：

```ts
export interface PiEngineDeps {
	runtime: { cwd: string; dataDir: string; agentDir: string; version: string; sdkVersion: string };
	stores: { stateStore: StateStore; claimStore: ClaimStore; backgroundTasks: BackgroundTasks; sandboxManager: SandboxManager; scheduler: () => Scheduler };
	managers: { mcpProjects: McpProjects; headlessBrowser: HeadlessBrowser; compactionSidecar: ...; pendingCheckpoint: ... };
	adapters: { modelAdmin(...): ...; settingsFrame(...): ...; /* 均为现有 createCoreXxx 的薄包装 */ };
	toolHost: { /* makeXxxTool 的依赖注入 */ };
	self: () => EngineService | null; // 原 piServiceInstance 的自引用
}
```

关键决定：

1. **字面量原样搬**，先不改内部结构；`deps` 只在外部名字处替换。
2. **能直接 import 叶子模块的不进 deps**：`createCoreSlashCommands`、`makeLspTool` 这类已经是无状态工厂，模块内直接 import，`deps` 只装真正由组合根持有状态的东西。
3. **自引用**（`piServiceInstance` 在 `externalParallelPeers`、`worktree`、`sandbox`、`mcpManage` 里被读）通过 `self: () => piServiceInstance` 注入，避免模块持有单例。
4. 单例语义不变：`ensureEngine` 仍然只建一次，池/单例仍归组合根。

## 三、成本与取舍

- 收益：`index.ts` 再减约 300 行；pi 引擎的装配面有了唯一入口，后续引擎接口调整只改一处。
- 成本：`PiEngineDeps` 初版会很大（分组后约 6-8 个组）。不追求一步到位的小接口，先搬再收。
- 不选「按属性拆成十几个子模块」：会制造十几份互相引用的 deps，比现在更难读。

## 四、不变量与守卫

- 行为零变化：对象字面量逐行搬移，只替换外部标识符。
- `npm run typecheck` 必须全绿；`dependency-boundaries.test.ts` 必须通过。
- 冒烟：用临时数据目录启动服务（`node bin/keel.mjs --data-dir <tmp> --port 0` 或现有 dev 流程），请求 `/api/health`，确认 pi 引擎可建。
- 新增 `server/modules/pi-engine/index.test.ts`：只测可独立测的纯函数（若有），装配本身靠冒烟。

## 五、实施步骤

1. 建 `server/modules/pi-engine/index.ts`，先放 `createPiEngine(deps)` 的空壳与分组类型。
2. 用脚本把字面量整段搬入（保留注释），生成的代码里外部标识符逐个替换为 `deps.*`；每替换一组跑一次 typecheck。
3. `index.ts` 里改为 `piServiceInstance = createPiEngine({...});`，其余不变。
4. 跑 `npm run typecheck`、`npx vitest run`、协议单源检查。
5. 起服务冒烟 `/api/health`，开一条真实对话确认 pi 引擎正常工作。
6. 更新 `docs/project-outline.md` 的 Phase 2 状态与行数。
