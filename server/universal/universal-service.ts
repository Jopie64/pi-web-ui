/**
 * 通用引擎（claude / codex / agy / opencode …）的 EngineService 实现。
 *
 * 席位脚手架（attach / detach / 静默 / 接管 / 插件钩子 / 状态投影）全在
 * `engine-seat-service.ts`（与 durable 共用一份）；这里只声明本引擎的两个差异：
 * 引擎 id 与「造驱动」的方式（默认给 Mock，供测试与无 CLI 环境）。
 */
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import type { ClientStateStore } from "../client-state.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import type { ToolBridgeEngineId } from "../../shared/protocol.js";
import { MockAgentDriver } from "./drivers/mock-driver.js";
import { EngineSeatService, type DriverFactory } from "./engine-seat-service.js";

export type { DriverFactory } from "./engine-seat-service.js";

export class UniversalAgentService extends EngineSeatService {
	constructor(opts: {
		cwd: string;
		dataDir: string;
		agentDir?: string;
		stateStore?: ClientStateStore;
		driverFactory?: DriverFactory;
		engine?: ToolBridgeEngineId;
		backgroundTasks?: BackgroundTaskService;
		internalMcpUrl?: () => string | null;
		crossEngineDeliver?: (parentId: string, text: string) => Promise<boolean> | boolean;
	}) {
		super({
			cwd: opts.cwd,
			dataDir: opts.dataDir,
			agentDir: opts.agentDir,
			stateStore: opts.stateStore,
			backgroundTasks: opts.backgroundTasks,
			internalMcpUrl: opts.internalMcpUrl,
			...(opts.crossEngineDeliver ? { crossEngineDeliver: opts.crossEngineDeliver } : {}),
			engine: opts.engine ?? "claude",
			createDriver: opts.driverFactory ?? ((cwd: string) => new MockAgentDriver(cwd)),
			capabilities: DEFAULT_UNIVERSAL_CAPABILITIES,
		});
	}
}
