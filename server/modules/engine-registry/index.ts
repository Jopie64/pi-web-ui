/**
 * 引擎注册表：`ensureEngine(engine)` 按引擎 id 惰性创建/复用服务实例
 * （ACP 驱动池、durable、keel 与 pi → keel 编排层）。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。有状态实例由组合根持有并注入，
 * 依赖面见组合根里的 `EngineRegistryDeps`。
 */
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { EngineId, ServerMessage } from "../../../shared/protocol.js";
import { createApprovalRuleDecider } from "../../approval-rule-decider.js";
import { claimBriefingText, makeClaimFilesTool, refreshClaimsForTurn } from "../../claim-files-tool.js";
import * as compactionSidecar from "../../compaction-state.js";
import { buildCompactionInstructions, makeCompactContextTool } from "../../compact-context-tool.js";
import { asCoreNativeCliTerminals, createCoreNativeCli } from "../../core-native-cli-adapter.js";
import { resolvePiEngineAttach } from "../../core/runtime/app/engine-mode.js";
import { DurableAgentService } from "../../durable/index.js";
import type { EngineService } from "../../engine-service.js";
import { KeelAgentService } from "../../keel-engine/index.js";
import { getLiveLspDiagnostics, makeLspTool } from "../../lsp-tool.js";
import { MarkerService } from "../../marker-service.js";
import { parseRemoteWorkspaceUri, type RemoteSshService } from "../../remote-ssh-service.js";
import type { ServerLang } from "../../i18n.js";
import { createPiEngine } from "../pi-engine/index.js";
import { createExternalSubagentsBridge, EXTERNAL_SUBAGENT_ENGINES } from "./external-subagents-bridge.js";
import { UniversalAgentService } from "../../universal/universal-service.js";
import {
	AgyAcpDriver,
	ClaudeAcpDriver,
	CodexAcpDriver,
	DshAcpDriver,
	OpenCodeAcpDriver,
	PiAcpDriver,
} from "../../universal/index.js";
import type { AcpEnginePool } from "../engine-pool/index.js";
import type { BackgroundTaskService } from "../../background-task-service.js";
import type { ClaimStore } from "../../claim-store.js";
import type { ClientStateStore } from "../../client-state.js";
import type { ApprovalRulesStore } from "../../core/runtime/approval-rules.js";
import type { CoreUiBridges } from "../../core-ui-bridge-adapter.js";
import type { CoreEngineOptions } from "../../core/runtime/app/core-engine-options.js";
import type { HeadlessBrowserFallback } from "../../headless-browser.js";
import type { McpProjectRuntimeRegistry } from "../../mcp-project-runtime.js";
import type { MemoryService } from "../../memory/service.js";
import type { PendingCheckpointStorePort } from "../../core/runtime/app/manual-compaction.js";
import type { SandboxManager } from "../../sandbox-service.js";
import type { SchedulerStore } from "../../scheduler-tasks.js";
import type { SkillCatalogEntry } from "../../skill-tool.js";
import type { WebUIContext } from "../../webui-context.js";

/** 装配面：有状态实例全部来自组合根；纯函数/类由本模块直接 import 下层单源。 */
export interface EngineRegistryDeps {
	acpPool: AcpEnginePool;
	cwd: string;
	dataDir: string;
	sharedStateStore: ClientStateStore;
	backgroundTasks: BackgroundTaskService;
	getInternalMcpUrl: () => string | null;
	sharedApprovalRules: ApprovalRulesStore;
	piSandboxManager: SandboxManager;
	getPiServiceInstance: () => EngineService | null;
	setPiServiceInstance: (next: EngineService | null) => void;
	getHeadlessBrowser: () => HeadlessBrowserFallback;
	getMcpProjects: () => McpProjectRuntimeRegistry;
	pendingCheckpointStore: PendingCheckpointStorePort;
	getScheduler: () => SchedulerStore;
	getClaimStore: () => ClaimStore;
	memoryService: MemoryService;
	getSharedSocketCount: () => number;
	isSharedQuiesced: () => boolean;
	getWireEngineHooks: () => ((svc: EngineService) => void) | null;
	allParallelProjectPeers: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
		skipService?: EngineService | null,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	coreUiBridges: CoreUiBridges;
	coreWebUis: Map<string, WebUIContext>;
	coreWebUiOf: (
		clientId: string,
		send?: (msg: ServerMessage) => void,
		context?: { activeConversationId: () => string | null },
	) => WebUIContext;
	skillCatalogFor: (clientId: string, cwd: string) => SkillCatalogEntry[];
	resolveClientEngine: (clientId: string) => EngineId;
	getGlobalRemoteSshService: () => RemoteSshService | null;
	appVersion: () => string;
	getConversationDelivery?: () => CoreEngineOptions["conversationDelivery"];
}

export function createEngineRegistry(deps: EngineRegistryDeps): {
	ensureEngine: (engine: EngineId) => EngineService;
} {
	const {
		acpPool,
		cwd: workspaceCwd,
		dataDir,
		sharedStateStore,
		backgroundTasks,
		getInternalMcpUrl,
		sharedApprovalRules,
		piSandboxManager,
		getPiServiceInstance,
		setPiServiceInstance,
		getHeadlessBrowser,
		getMcpProjects,
		pendingCheckpointStore,
		getScheduler,
		getClaimStore,
		memoryService,
		getSharedSocketCount,
		isSharedQuiesced,
		getWireEngineHooks,
		allParallelProjectPeers,
		coreUiBridges,
		coreWebUis,
		coreWebUiOf,
		skillCatalogFor,
		resolveClientEngine,
		getGlobalRemoteSshService,
		appVersion,
		getConversationDelivery,
	} = deps;

	const externalSubagents = createExternalSubagentsBridge({
		ensureEngine,
		getUniversalInstances: () =>
			acpPool
				.entries()
				.filter(
					([id, svc]) =>
						(EXTERNAL_SUBAGENT_ENGINES as readonly string[]).includes(id) && svc instanceof UniversalAgentService,
				) as Array<[string, UniversalAgentService]>,
	});

	function ensureEngine(engine: EngineId): EngineService {
		if (engine === "pi-acp") {
			return acpPool.ensureUniversal("pi-acp", (cwd) => new PiAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "dsh") {
			return acpPool.ensureUniversal("dsh", (cwd) => new DshAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "opencode") {
			return acpPool.ensureUniversal(
				"opencode",
				(cwd) => new OpenCodeAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }),
			);
		}
		if (engine === "agy") {
			return acpPool.ensureUniversal("agy", (cwd) => new AgyAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "codex") {
			return acpPool.ensureUniversal("codex", (cwd) => new CodexAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "durable") {
			return acpPool.ensure(
				"durable",
				() =>
					new DurableAgentService({
						cwd: workspaceCwd,
						dataDir,
						agentDir: getAgentDir(),
						stateStore: sharedStateStore,
						backgroundTasks,
						internalMcpUrl: getInternalMcpUrl,
					}),
			);
		}
		if (engine === "keel") {
			return acpPool.ensure(
				"keel",
				() =>
					new KeelAgentService({
						// 审批规则库：与设置页共用同一个 store（同一份规则，两处不会各读各的）。
						approvalDecider: (() => {
							const decide = createApprovalRuleDecider({
								rules: () => sharedApprovalRules.list(),
								cwd: () => workspaceCwd,
							});
							// 引擎给的是 ToolCallContext（工具定义 + 参数），适配器只吃名字 / 参数 / 能力。
							return (call) =>
								decide({ toolName: call.tool.name, args: call.args, capabilities: call.tool.capabilities });
						})(),
						cwd: workspaceCwd,
						dataDir,
						agentDir: getAgentDir(),
						stateStore: sharedStateStore,
						backgroundTasks,
						internalMcpUrl: getInternalMcpUrl,
						// 远程工作区（ssh://）：换 SSH 执行载体，`remoteSsh` 能力位随之变真。
						remoteFor: (cwd) => {
							const parsed = parseRemoteWorkspaceUri(cwd);
							const svc = getGlobalRemoteSshService();
							if (!parsed || !svc) return null;
							return { uri: cwd.trim(), root: parsed.remotePath, transport: svc };
						},
						// 沙盒工作区：受管根内的对话换成沙盒载体（文件锁在副本里、exec 一律拒绝）。
						sandboxRootFor: (cwd) => piSandboxManager.getByCwd(cwd)?.path ?? null,
					}),
			);
		}
		if (engine === "claude") {
			return acpPool.ensureUniversal("claude", (cwd) => new ClaudeAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		// 行内暗号的执行端：一个客户端一份，设置帧（存开关 / 出说明）与回合收口（真执行）共用。
		// 之前这里是 `renameConversation: () => {}` 的空壳：提示词教模型写暗号，执行端什么都不做。
		const markerServices = new Map<string, MarkerService>();
		const markerServiceFor = (
			clientId: string,
			sinks: { emit: (msg: ServerMessage) => void; isDisposed: () => boolean; lang: () => ServerLang },
		): MarkerService => {
			const existing = markerServices.get(clientId);
			if (existing) return existing;
			const service = new MarkerService({
				clientId,
				stateStore: sharedStateStore,
				emit: sinks.emit,
				isDisposed: sinks.isDisposed,
				getActiveConversationId: () => getPiServiceInstance()?.get(clientId)?.activeConversationId?.() ?? "",
				// `action` / `suggest` 已通过 `client-assembly` 的 `viewOf` 投影进快照（无需会话状态管理器的 overlay）。
				getSessionManager: () => undefined,
				renameConversation: (conversationId, title) => {
					const engine = getPiServiceInstance()?.get(clientId);
					if (!engine) return;
					void engine.renameConversation(conversationId, title);
					engine.flushSnapshot();
				},
				refreshMarkers: () => getPiServiceInstance()?.get(clientId)?.flushSnapshot(),
				// action/suggest 改的是快照里的 `actionSuggestions`：变了就得立刻出一帧。
				onActionsChange: () => getPiServiceInstance()?.get(clientId)?.flushSnapshot(),
				lang: sinks.lang,
				// rename / notify / action 三条都通了（建议按钮的投影在 `client-assembly` 的 `viewOf`）。
				capabilities: () => ({ actions: true }),
			});
			markerServices.set(clientId, service);
			return service;
		};

		let piServiceInstance = getPiServiceInstance();
		if (!piServiceInstance) {
			// 启动时就落一行：哪个编排层在跑、能不能接客户端（排查「我用的到底是哪版」的第一现场）。
			console.log(`[engine] pi → keel (server/core/runtime)${resolvePiEngineAttach() ? "" : " · attach off"}`);
			if (!piServiceInstance) {
				piServiceInstance = createPiEngine({
					cwd: workspaceCwd,
					self: () => getPiServiceInstance(),
					appVersion,
					headlessBrowser: getHeadlessBrowser(),
					backgroundTasks,
					sharedStateStore,
					markerServiceFor,
					markerServices,
					DATA_DIR: dataDir,
					mcpProjects: getMcpProjects(),
					compactionSidecar,
					pendingCheckpointStore,
					piSandboxManager,
					allParallelProjectPeers,
					coreUiBridges,
					coreWebUiOf,
					coreWebUis,
					scheduler: getScheduler(),
					skillCatalogFor,
					claimStore: getClaimStore(),
					memoryService,
					resolveClientEngine,
					acpPool,
					externalSubagents,
					...(getConversationDelivery?.() ? { conversationDelivery: getConversationDelivery() } : {}),
				});
				setPiServiceInstance(piServiceInstance);
			}
			for (let i = 0; i < getSharedSocketCount(); i++) piServiceInstance.noteSocketOpen();
			if (isSharedQuiesced()) piServiceInstance.quiesce();
			getWireEngineHooks()?.(piServiceInstance);
		}
		return piServiceInstance;
	}

	return { ensureEngine };
}
