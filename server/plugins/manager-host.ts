/** PluginManagerHost 的唯一装配点：把共享字段与领域函数接成宿主面；标量字段一律走 getter/setter，禁止 import 入口或 manager.ts。 */
import { activatePlugin, type PluginActivationHost } from "./host-assembly.js";
import { maybeConsentNotice, notifyAll, pushToAll, type PluginMessagingHost } from "./messaging.js";
import {
	agentToolsSnapshot,
	canUse,
	deliverAll,
	isInsideWorkspace,
	registerAgentTool,
	registerCommand,
	registerMarker as registerEventMarker,
	removeUiItem,
	uiRuntimeFor,
	waitRunEnd,
	type PluginEventsHost,
} from "./events.js";
import { clearPluginLogs, diagnosticsOf, getPluginLogs, pushRuntimeDiag } from "./plugin-diagnostics.js";
import { deactivateEntry, runDeactivate, type PluginLifecycleHost } from "./lifecycle.js";
import type { PluginDeliveryHost } from "./manager-delivery.js";
import type { PluginToolGuardsHost } from "../plugin-tool-guards.js";
import {
	cascadeRequiresRefusals,
	markFrozenRefusal,
	scanPlugins,
	type PluginDiscoveryHost,
} from "../plugin-discovery.js";
import { syncBuiltinPlugins as syncBuiltinPluginSources } from "./builtin-sync.js";
import { getSharedMemoryService } from "../memory/index.js";
import { createPluginHost } from "../plugin-host.js";
import type { PluginManagerState } from "./manager-state.js";
type HostManager = Parameters<typeof createPluginHost>[0]["manager"];

export type PluginManagerHost = PluginEventsHost &
	PluginLifecycleHost &
	PluginActivationHost &
	PluginMessagingHost &
	PluginDeliveryHost &
	PluginToolGuardsHost;

export function createManagerHost(manager: HostManager, state: PluginManagerState): PluginManagerHost {
	const host: PluginManagerHost = {
		loaded: state.loaded,
		attempted: state.attempted,
		staleCodeWarned: state.staleCodeWarned,
		loadingByScope: state.loadingByScope,
		pluginsDir: state.pluginsDir,
		proxyRoutes: state.proxyRoutes,
		pluginServices: state.pluginServices,
		serviceListeners: state.serviceListeners,
		messageHandlers: state.messageHandlers,
		uiRuntime: state.uiRuntime,
		uiBase: state.uiBase,
		manifestDiags: state.manifestDiags,
		runtimeDiags: state.runtimeDiags,
		pluginLogs: state.pluginLogs,
		ledgers: state.ledgers,
		inboxes: state.inboxes,
		activatingGates: state.activatingGates,
		activatingEffects: state.activatingEffects,
		pluginBgTasks: state.pluginBgTasks,
		agentTools: state.agentTools,
		pluginMarkers: state.pluginMarkers,
		pluginCommands: state.pluginCommands,
		grants: state.grants,
		permGrants: state.permGrants,
		dataDir: state.dataDir,
		statsHandlers: state.statsHandlers,
		streamingHandlers: state.streamingHandlers,
		chatWaiters: state.chatWaiters,
		senders: state.senders,
		panelRunning: state.panelRunning,
		lastPluginData: state.lastPluginData,
		manager,
		pushToAll: () => pushToAll(host),
		notifyAll: (level, text, textEn) => notifyAll(host, level, text, textEn),
		get epochCounter() {
			return state.epochCounter;
		},
		set epochCounter(v) {
			state.epochCounter = v;
		},
		get lifecycleGeneration() {
			return state.lifecycleGeneration;
		},
		set lifecycleGeneration(v) {
			state.lifecycleGeneration = v;
		},
		get reloading() {
			return state.reloading;
		},
		set reloading(v) {
			state.reloading = v;
		},
		get panelPushTimer() {
			return state.panelPushTimer;
		},
		set panelPushTimer(v) {
			state.panelPushTimer = v;
		},
		get panelSweepTimer() {
			return state.panelSweepTimer;
		},
		set panelSweepTimer(v) {
			state.panelSweepTimer = v;
		},
		get conversationProvider() {
			return manager.conversationProvider;
		},
		get onAgentToolsChanged() {
			return manager.onAgentToolsChanged;
		},
		get onMarkersChanged() {
			return manager.onMarkersChanged;
		},
		get onCommandsChanged() {
			return manager.onCommandsChanged;
		},
		get onBgTasksChanged() {
			return manager.onBgTasksChanged;
		},
		get cwdValue() {
			return state.cwdValue;
		},
		get workspaceRoots() {
			return state.workspaceRoots;
		},
		get chatProvider() {
			return manager.chatProvider;
		},
		get newChatProvider() {
			return manager.newChatProvider;
		},
		get workItemsProvider() {
			return manager.workItemsProvider;
		},
		scan: (lang?: () => string) => scanPlugins(discoveryHost(), lang),
		activate: (info, lang) => activatePlugin.call(host, info, lang),
		setFrozenRefusal: (info, message, detail) => markFrozenRefusal(discoveryHost(), info, message, detail),
		cascadeRequiresRefusals: (found, lang) => cascadeRequiresRefusals(discoveryHost(), found, lang),
		agentToolsSnapshot: (pluginId) => agentToolsSnapshot(host, pluginId),
		deliverAll: (msg) => deliverAll(host, msg),
		clearPluginLogs: (pluginId) => clearPluginLogs(host, pluginId),
		getPluginLogs: (pluginId) => getPluginLogs(host, pluginId),
		loadedPlugins: () => state.loaded.values(),
		pushRuntimeDiag: (pluginId, message) => pushRuntimeDiag(host, pluginId, message),
		diagnosticsOf: (pluginId) => diagnosticsOf(host, pluginId),
		canUse: (pluginId, family) => canUse(host, pluginId, family),
		isInsideWorkspace: (abs) => isInsideWorkspace(host, abs),
		runDeactivate: (pluginId, deactivate) => runDeactivate(pluginId, deactivate),
		maybeConsentNotice: (info, stateDir, perms) => maybeConsentNotice(host, info, stateDir, perms),
		registerCommand: (pluginId, command) => registerCommand(host, pluginId, command),
		getMemoryService: () => getSharedMemoryService(state.dataDir),
		registerAgentTool: (pluginId, tool) => registerAgentTool(host, pluginId, tool),
		registerMarker: (pluginId, marker) => registerEventMarker(host, pluginId, marker),
		uiRuntimeFor: (pluginId) => uiRuntimeFor(host, pluginId),
		removeUiItem: (pluginId, itemId) => removeUiItem(host, pluginId, itemId),
		waitRunEnd: (conversationId, timeoutMs, runId) => waitRunEnd(host, conversationId, timeoutMs, runId),
	};
	function discoveryHost(): PluginDiscoveryHost {
		return {
			agentToolsSnapshot: (pluginId) => agentToolsSnapshot(host, pluginId),
			dataDir: () => state.dataDir,
			deactivateEntry: (id, plugin, opts) => deactivateEntry(host, id, plugin, opts),
			diagnosticsOf: (pluginId) => diagnosticsOf(host, pluginId),
			domConsentStore: () => state.domConsentStore,
			domWants: () => state.domWants,
			lifecycleGeneration: () => state.lifecycleGeneration,
			loaded: () => state.loaded,
			manifestDiags: () => state.manifestDiags,
			pluginLogs: () => state.pluginLogs,
			pluginsDir: () => state.pluginsDir,
			pushRuntimeDiag: (pluginId, msg) => pushRuntimeDiag(host, pluginId, msg),
			runtimeDiags: () => state.runtimeDiags,
			syncBuiltinPlugins: () => syncBuiltinPlugins(),
			uiBase: () => state.uiBase,
			uiOf: (pluginId) => manager.uiOf(pluginId),
		};
	}
	async function syncBuiltinPlugins(): Promise<void> {
		await syncBuiltinPluginSources({
			builtinCatalogPath: state.builtinCatalogPath,
			dataDir: state.dataDir,
			pluginsDir: state.pluginsDir,
			catalog: () => manager.catalog(),
		});
	}
	return host;
}
