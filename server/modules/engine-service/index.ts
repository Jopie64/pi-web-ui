/**
 * EngineService 门面：多引擎（pi/durable/keel/ACP）聚合后的统一服务接口，
 * 负责 attach/detach 路由、共享 socket 计数、暂停/恢复、问卷与审批的跨页路由、对话过户。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。组合根持有引擎表与计数器并注入。
 */
import type { EngineId } from "../../../shared/protocol.js";
import type { BackgroundTaskService } from "../../background-task-service.js";
import type { EngineHolder } from "../../engine-owner-route.js";
import { findEngineHoldingClient, resolveOwnerRoute } from "../../engine-owner-route.js";
import type { EngineService } from "../../engine-service.js";
import type { OwnerRouting } from "../owner-routing/index.js";

export interface EngineServiceDeps {
	ensureEngine: (engine: EngineId) => EngineService;
	resolveClientEngine: (clientId: string) => EngineId;
	clientEngines: Map<string, EngineId>;
	activeEngines: () => EngineService[];
	backgroundTasks: BackgroundTaskService;
	noteSharedSocketOpen: () => void;
	noteSharedSocketClose: () => void;
	getSharedQuiesced: () => boolean;
	setSharedQuiesced: (value: boolean) => void;
	getCurrentDefaultEngine: () => EngineId;
	getPiServiceInstance: () => EngineService | null;
	engineHolders: () => EngineHolder[];
	refuseOwnerRoute: OwnerRouting["refuseOwnerRoute"];
	engineFollowerHooks: Map<string, (engine: EngineId) => void>;
}

export function createEngineService(deps: EngineServiceDeps): EngineService {
	const {
		ensureEngine,
		resolveClientEngine,
		clientEngines,
		activeEngines,
		backgroundTasks,
		noteSharedSocketOpen,
		noteSharedSocketClose,
		getSharedQuiesced,
		setSharedQuiesced,
		getCurrentDefaultEngine,
		getPiServiceInstance,
		engineHolders,
		refuseOwnerRoute,
		engineFollowerHooks,
	} = deps;

	/** 一个观众同一时刻只附着一条共享对话：新附着落到某引擎后，关掉其它引擎上的旧视图。 */
	const closeOtherSharedViews = (viewerId: string, keep: EngineService): void => {
		for (const s of activeEngines()) {
			if (s !== keep) s.closeSharedConversation?.(viewerId);
		}
	};

	return {
		attach(clientId, send, sendShared) {
			return ensureEngine(resolveClientEngine(clientId)).attach(clientId, send, sendShared);
		},
		detach(clientId, send) {
			const eng = clientEngines.get(clientId);
			if (eng) {
				ensureEngine(eng).detach(clientId, send);
			} else {
				for (const s of activeEngines()) s.detach(clientId, send);
			}
			// coreWebUis 与 coreUiBridges 由 ClientRuntime.dispose() -> uiBridge.dispose() 在宽限期结束后收口，
			// 避免页面刷新重连时把宽限期内保留的扩展 status/widget 丢掉。
		},
		get(clientId) {
			if (!clientId) return undefined;
			const eng = clientEngines.get(clientId);
			if (eng) return ensureEngine(eng).get(clientId);
			for (const s of activeEngines()) {
				const cs = s.get(clientId);
				if (cs) return cs;
			}
			return undefined;
		},
		async disposeAll() {
			await Promise.all(activeEngines().map((s) => s.disposeAll()));
			backgroundTasks.disposeAll();
		},
		recordInterruptedRuns() {
			for (const s of activeEngines()) s.recordInterruptedRuns();
		},
		noteSocketOpen() {
			noteSharedSocketOpen();
			for (const s of activeEngines()) s.noteSocketOpen();
		},
		noteSocketClose() {
			noteSharedSocketClose();
			for (const s of activeEngines()) s.noteSocketClose();
		},
		isQuiesced() {
			return getSharedQuiesced() || activeEngines().some((s) => s.isQuiesced());
		},
		quiesce() {
			setSharedQuiesced(true);
			for (const s of activeEngines()) s.quiesce();
		},
		unquiesce() {
			setSharedQuiesced(false);
			for (const s of activeEngines()) s.unquiesce();
		},
		quiesceInfo() {
			for (const s of activeEngines()) {
				const info = s.quiesceInfo();
				if (info.quiesced) return info;
			}
			return { quiesced: false };
		},
		serviceStatus() {
			const primary = ensureEngine(getCurrentDefaultEngine());
			const base = primary.serviceStatus();
			let active = 0;
			let pending = 0;
			for (const s of activeEngines()) {
				active += s.activeConversations();
				pending += s.pendingMessages();
			}
			return {
				...base,
				activeConversations: active,
				pendingMessages: pending,
			};
		},
		activeConversations() {
			let n = 0;
			for (const s of activeEngines()) n += s.activeConversations();
			return n;
		},
		pendingMessages() {
			let n = 0;
			for (const s of activeEngines()) n += s.pendingMessages();
			return n;
		},
		applyPluginAgentTools() {
			for (const s of activeEngines()) s.applyPluginAgentTools();
		},
		applyPluginCommandCatalog() {
			for (const s of activeEngines()) s.applyPluginCommandCatalog();
		},
		applyPluginMarkers() {
			for (const s of activeEngines()) s.applyPluginMarkers?.();
		},
		refreshBackgroundServers() {
			for (const s of activeEngines()) s.refreshBackgroundServers();
		},
		setLocale(clientId, locale) {
			return ensureEngine(resolveClientEngine(clientId)).setLocale(clientId, locale);
		},
		openSharedConversation(viewerId, ownerId, convId, send, options) {
			// 共享视图的持有者 runtime 可能在另一个引擎里（如 plugin:* 会话住在 pi 引擎）：
			// 按 owner 路由到持有者，别拿观众当前活动引擎去找。
			const holder = findEngineHoldingClient(engineHolders(), ownerId, convId);
			const svc = holder?.service ?? ensureEngine(resolveClientEngine(viewerId));
			const opened = svc.openSharedConversation?.(viewerId, ownerId, convId, send, options) ?? false;
			if (opened) closeOtherSharedViews(viewerId, svc);
			return opened;
		},
		closeSharedConversation(viewerId) {
			for (const s of activeEngines()) s.closeSharedConversation?.(viewerId);
		},
		scheduledConversationFile(ownerId, convId) {
			// 定时任务持有方固定在 pi 引擎（无头执行只有 pi 支持）。
			return (
				ensureEngine("pi") as unknown as { scheduledConversationFile?: (o: string, c: string) => string | undefined }
			).scheduledConversationFile?.(ownerId, convId);
		},
		releaseScheduledConversation(sessionFile) {
			return (
				(
					ensureEngine("pi") as unknown as {
						releaseScheduledConversation?: (f: string) => {
							status: "idle" | "released" | "running";
							title?: string;
							ownerId?: string;
							conversationId?: string;
						};
					}
				).releaseScheduledConversation?.(sessionFile) ?? { status: "idle" }
			);
		},
		sharedConversationTarget(viewerId) {
			for (const s of activeEngines()) {
				const target = s.sharedConversationTarget?.(viewerId);
				if (target) return target;
			}
			return undefined;
		},
		dispatchSharedConversationMessage(viewerId, msg) {
			// 共享视图可能托管在非当前活动引擎里：按观众实际附着的那个引擎分发。
			for (const s of activeEngines()) {
				if (s.dispatchSharedConversationMessage?.(viewerId, msg)) return true;
			}
			return false;
		},
		resolveSharedQuestion(viewerId, id, answers, cancelled, cancelReason) {
			for (const s of activeEngines()) {
				if (s.resolveSharedQuestion?.(viewerId, id, answers, cancelled, cancelReason)) return true;
			}
			return false;
		},
		resolveGlobalQuestion(id, answers, cancelled, cancelReason, owner) {
			for (const s of activeEngines()) {
				if (s.resolveGlobalQuestion?.(id, answers, cancelled, cancelReason, owner)) return true;
			}
			return false;
		},
		resolveSharedToolApproval(viewerId, ...args) {
			for (const s of activeEngines()) {
				if (s.resolveSharedToolApproval?.(viewerId, ...args)) return true;
			}
			return false;
		},
		resolveGlobalToolApproval(id, decision, editedParams, reason, scope, owner) {
			for (const s of activeEngines()) {
				if (s.resolveGlobalToolApproval?.(id, decision, editedParams, reason, scope, owner)) return true;
			}
			return false;
		},
		async takeOverConversation(targetId, ownerId, convId) {
			// 路由键是**持有者引擎**：那份 runtime（转录 / 在跑的那一轮）只活在持有它的引擎服务里，
			// 目标页当前活动哪个引擎跟它住哪儿无关（老口径按目标引擎找，跨引擎就误报「会话不存在」）。
			const route = resolveOwnerRoute(engineHolders(), ownerId, targetId, "takeOverConversation", convId);
			if (route.kind !== "ok") {
				refuseOwnerRoute(targetId, route, "过户", "takeover");
				return false;
			}
			const moved = await route.holder.service.takeOverConversation!(targetId, ownerId, convId);
			if (moved) closeOtherSharedViews(targetId, route.holder.service);
			// 真的搬过去了就把目标页切到这台引擎（对话在后台引擎里等于「过户后还是看不到」）。
			if (moved && route.holder.engine !== resolveClientEngine(targetId)) {
				engineFollowerHooks.get(targetId)?.(route.holder.engine);
			}
			return moved;
		},
		/**
		 * 关闭对话：pi 引擎走 daemon 的跨客户端路由（左栏 elsewhere / 离线残骸行都能删）。
		 * 其他引擎的 `dismissConversation` 是本端语义（id, withFinished, force），不能当 daemon 路由用，
		 * 直接退回请求方自己的会话。
		 */
		async dismissConversation(clientId, msg) {
			const engine = ensureEngine(resolveClientEngine(clientId));
			if (resolveClientEngine(clientId) === "pi" && engine.dismissConversation) {
				return engine.dismissConversation(clientId, msg);
			}
			const cs = engine.get(clientId);
			if (!cs?.dismissConversation) return false;
			await cs.dismissConversation(msg.id, msg.withFinishedSubagents, msg.force);
			return true;
		},
		peekElsewhereQuestion(targetId, ownerId, convId) {
			const route = resolveOwnerRoute(engineHolders(), ownerId, targetId, "peekElsewhereQuestion", convId);
			if (route.kind === "ok") {
				return route.holder.service.peekElsewhereQuestion!(targetId, ownerId, convId);
			}
			refuseOwnerRoute(targetId, route, "预览别处的问卷", "previewing questions held elsewhere");
			return Promise.resolve();
		},
		navigateQuestion(targetId, id, ownerId) {
			// 问卷只可能挂在持有者引擎的等待表里；带 owner 就按它路由，没带才退回目标页活动引擎的老口径。
			const route = ownerId ? resolveOwnerRoute(engineHolders(), ownerId, targetId, "navigateQuestion") : undefined;
			if (route?.kind === "ok") {
				const svc = route.holder.service;
				return Promise.resolve(svc.navigateQuestion?.(targetId, id, ownerId)).then(() => {
					if (svc.sharedConversationTarget?.(targetId)) closeOtherSharedViews(targetId, svc);
				});
			}
			const targetSvc = ensureEngine(resolveClientEngine(targetId));
			return Promise.resolve(targetSvc.navigateQuestion?.(targetId, id, ownerId)).then(() => {
				if (targetSvc.sharedConversationTarget?.(targetId)) closeOtherSharedViews(targetId, targetSvc);
			});
		},
		answerElsewhereQuestion(targetId, ownerId, id, answers, cancelled, cancelReason) {
			const route = resolveOwnerRoute(engineHolders(), ownerId, targetId, "answerElsewhereQuestion");
			if (route.kind === "ok") {
				return route.holder.service.answerElsewhereQuestion!(targetId, ownerId, id, answers, cancelled, cancelReason);
			}
			refuseOwnerRoute(targetId, route, "跨页作答", "cross-page answering");
			return Promise.resolve();
		},
		readConversationForPlugins(options) {
			if (options?.clientId) {
				const eng = resolveClientEngine(options.clientId);
				return ensureEngine(eng).readConversationForPlugins?.(options) ?? null;
			}
			return getPiServiceInstance()?.readConversationForPlugins?.(options) ?? null;
		},
		chatFromPlugin(pluginId, req) {
			const piSvc = ensureEngine("pi");
			if (!piSvc.chatFromPlugin) {
				return Promise.reject(new Error("当前引擎不支持无头调用（仅标准 pi 引擎）"));
			}
			return piSvc.chatFromPlugin(pluginId, req);
		},
		newChatFromPlugin(pluginId, req) {
			const piSvc = ensureEngine("pi");
			if (!piSvc.newChatFromPlugin) {
				return Promise.reject(new Error("当前引擎不支持新建对话（仅标准 pi 引擎）"));
			}
			return piSvc.newChatFromPlugin(pluginId, req);
		},
	};
}
