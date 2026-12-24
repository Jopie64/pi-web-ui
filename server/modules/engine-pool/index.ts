/**
 * ACP 系外接引擎的实例池：每个引擎一个服务实例，懒创建。
 *
 * 创建时统一补做「共享套接字计数 / 静默状态 / 引擎 hook 接线」，并统一
 * `UniversalAgentService` 的公共构造参数（cwd/dataDir/agentDir/stateStore/backgroundTasks/
 * internalMcpUrl）——各引擎块只提供 driverFactory。pi 内核引擎不在这里（它是 CoreEngine，
 * 由 pi-engine 模块组装）；durable / keel 的构造参数不同，仍走通用 `ensure`。
 * 身份清单纯源仍是组合根的 `engineHolders()`。
 */
import type { EngineId } from "../../../shared/protocol.js";
import type { EngineService } from "../../core/runtime/engine-service.js";
import { UniversalAgentService } from "../../universal/universal-service.js";

type UniversalOptions = ConstructorParameters<typeof UniversalAgentService>[0];
type DriverFactory = NonNullable<UniversalOptions["driverFactory"]>;

export interface AcpEnginePool {
	ensure(engine: EngineId, create: () => EngineService): EngineService;
	/** 同构引擎的快捷方式：公共参数由池子统一填。 */
	ensureUniversal(engine: NonNullable<UniversalOptions["engine"]>, driverFactory: DriverFactory): EngineService;
	get(engine: EngineId): EngineService | undefined;
	entries(): Array<[EngineId, EngineService]>;
}

export function createAcpEnginePool(deps: {
	cwd: () => string;
	dataDir: () => string;
	agentDir: () => string;
	stateStore: () => UniversalOptions["stateStore"];
	backgroundTasks: () => UniversalOptions["backgroundTasks"];
	internalMcpUrl: UniversalOptions["internalMcpUrl"];
	/** 跨引擎子代理完成通知：父对话在别的引擎（pi）时交给宿主投递（组合根注入）。 */
	crossEngineDeliver?: UniversalOptions["crossEngineDeliver"];
	socketCount: () => number;
	quiesced: () => boolean;
	wireHooks: (service: EngineService) => void;
}): AcpEnginePool {
	const instances = new Map<EngineId, EngineService>();
	const ensure = (engine: EngineId, create: () => EngineService): EngineService => {
		const existing = instances.get(engine);
		if (existing) return existing;
		const service = create();
		// 新实例按「当前已有多少条 socket」补记，与原来每块里的循环语义一致。
		for (let i = 0; i < deps.socketCount(); i++) service.noteSocketOpen();
		if (deps.quiesced()) service.quiesce();
		deps.wireHooks(service);
		instances.set(engine, service);
		return service;
	};
	return {
		ensure,
		ensureUniversal: (engine, driverFactory) =>
			ensure(
				engine,
				() =>
					new UniversalAgentService({
						cwd: deps.cwd(),
						dataDir: deps.dataDir(),
						agentDir: deps.agentDir(),
						stateStore: deps.stateStore(),
						engine,
						backgroundTasks: deps.backgroundTasks(),
						internalMcpUrl: deps.internalMcpUrl,
						...(deps.crossEngineDeliver ? { crossEngineDeliver: deps.crossEngineDeliver } : {}),
						driverFactory,
					}),
			),
		get: (engine) => instances.get(engine),
		entries: () => [...instances.entries()],
	};
}
