/**
 * 引擎 hook 接线：把插件、移动推送、设备中心、调度器与并行认领表挂到引擎服务的回调口上。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）：依赖由组合根注入，
 * 引擎身份仍以组合根为单源。
 */
import type { ClaimStore } from "../../claim-store.js";
import type { MobileNotificationEvent } from "../../core/runtime/mobile-notification-events.js";
import type { EngineService } from "../../core/runtime/engine-service.js";
import type { McpProjectRuntimeRegistry } from "../../mcp-project-runtime.js";
import type { MobilePushService } from "../../mobile-push.js";
import type { PluginManager } from "../../plugins.js";
import type { SchedulerStore } from "../../scheduler-tasks.js";
import type { ConversationDeliveryRouter } from "../../core/runtime/conversation-delivery.js";

/** 装配面：有状态实例全部来自组合根。 */
export interface EngineHooksDeps {
	mobilePush: MobilePushService;
	deviceCenter: { publishMobileNotification: (event: MobileNotificationEvent) => Promise<void> };
	pluginMgr: PluginManager;
	mcpProjects: McpProjectRuntimeRegistry;
	scheduleQuit: () => boolean;
	scheduler: SchedulerStore;
	claimStore: ClaimStore;
	conversationDelivery?: ConversationDeliveryRouter;
	allParallelProjectPeers: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
		skipService?: EngineService | null,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
}

export function createEngineHooks(deps: EngineHooksDeps): (svc: EngineService) => void {
	const {
		mobilePush,
		deviceCenter,
		pluginMgr,
		mcpProjects,
		scheduleQuit,
		scheduler,
		claimStore,
		conversationDelivery,
		allParallelProjectPeers,
	} = deps;
	return (svc) => {
		svc.onNotificationEvent = async (event) => {
			const results = await Promise.allSettled([
				mobilePush.handleEvent(event),
				deviceCenter.publishMobileNotification(event),
			]);
			for (const result of results) {
				if (result.status === "rejected")
					console.warn(
						"[mobile-push] notification queue failed",
						result.reason instanceof Error ? result.reason.message : "unknown error",
					);
			}
		};
		svc.onToolEvent = (ev) => pluginMgr.emitToolEvent(ev);
		svc.toolGuard = {
			pre: (req, lang) => pluginMgr.evaluateToolPre(req, lang),
			post: (req, lang) => pluginMgr.evaluateToolPost(req, lang),
		};
		svc.onRunEvent = (ev) => {
			conversationDelivery?.handleRunEvent(ev);
			pluginMgr.emitRunEvent(ev);
		};
		svc.onConversationChanged = () => pluginMgr.emitConversationChanged();
		svc.onClientModelChanged = (snap) => pluginMgr.emitClientModelChanged(snap);
		svc.pluginToolsProvider = (cwd) => [...pluginMgr.getAgentTools(), ...(cwd ? mcpProjects.getTools(cwd) : [])];
		svc.pluginCommandsProvider = () => pluginMgr.listCommands();
		svc.pluginBgTasksProvider = () => pluginMgr.bgTasks();
		svc.pluginStopBgTask = (taskId) => pluginMgr.stopPluginBgTask(taskId);
		svc.onClientCwdChanged = (cwd, roots) => {
			pluginMgr.notifyCwd(cwd);
			pluginMgr.notifyWorkspaceRoots(roots);
		};
		svc.onQuit = scheduleQuit;
		if ("schedulerStore" in svc) {
			(svc as unknown as { schedulerStore: typeof scheduler }).schedulerStore = scheduler;
		}
		// 并行认领表：与调度器同一支「构造后注入」的口子（全局单源，跨引擎互斥才成立）。
		if ("claimStore" in svc) {
			(svc as unknown as { claimStore: typeof claimStore }).claimStore = claimStore;
		}
		if ("parallelPeersProvider" in svc) {
			(
				svc as unknown as {
					parallelPeersProvider: typeof allParallelProjectPeers;
				}
			).parallelPeersProvider = (cwd, excludeConvId, excludeClientId) =>
				allParallelProjectPeers(cwd, excludeConvId, excludeClientId);
		}
	};
}
