/**
 * Pi Durable 引擎的 EngineService 实现。
 *
 * 席位脚手架（attach / detach / 静默 / 接管 / 插件钩子 / 状态投影）全在
 * `engine-seat-service.ts`（与通用引擎共用一份）；这里只声明本引擎的两个差异：
 * 引擎 id `durable`（决定 store 与 `plans-durable.json`）与 Durable 驱动。
 */
import { DEFAULT_DURABLE_CAPABILITIES } from "../engine-capabilities.js";
import type { ClientStateStore } from "../client-state.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { DurableAgentDriver } from "./durable-driver.js";
import { EngineSeatService } from "../universal/engine-seat-service.js";

export class DurableAgentService extends EngineSeatService {
	constructor(opts: {
		cwd: string;
		dataDir: string;
		agentDir?: string;
		stateStore?: ClientStateStore;
		backgroundTasks?: BackgroundTaskService;
		internalMcpUrl?: () => string | null;
	}) {
		super({
			cwd: opts.cwd,
			dataDir: opts.dataDir,
			agentDir: opts.agentDir,
			stateStore: opts.stateStore,
			backgroundTasks: opts.backgroundTasks,
			internalMcpUrl: opts.internalMcpUrl,
			engine: "durable",
			createDriver: (cwd: string) => new DurableAgentDriver(cwd, { dataDir: opts.dataDir, agentDir: opts.agentDir }),
			capabilities: DEFAULT_DURABLE_CAPABILITIES,
		});
	}
}
