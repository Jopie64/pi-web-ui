/** 插件事件面：运行时事件与对话快照分发、工具/命令/标记登记、UI 运行时、诊断日志与面板推送；只依赖传入的宿主视图。 */
import type {
	BgServer,
	PluginPanelGroup,
	PluginStats,
	ServerMessage,
	UiPluginAgentTool,
	UiPluginUi,
} from "../../shared/protocol.js";
import { LeftPanelRunningStore } from "../left-panel-running.js";
import type { MarkerTool } from "../markers/index.js";
import { isInsideRoots } from "../path-boundary.js";
import type { PluginLogEntry } from "../plugin-logs.js";
import { mergeUiPluginUi, type UiRuntimeUi } from "../plugin-manifest.js";
import {
	pluginAgentTools,
	pluginAgentToolsGrouped,
	pluginAgentToolsSnapshot,
	registerPluginAgentTool,
	registerPluginCommand,
	registerPluginMarker,
	type PluginRegistriesHost,
} from "../plugin-registries.js";
import {
	copySnapshotForPlugins,
	type PluginConversationQuery,
	type PluginConversationSnapshot,
	type AgentToolTable,
	type GateRecord,
	type LoadedPlugin,
	type PluginAgentTool,
	type PluginBgTask,
	type PluginCommandDef,
	type PluginMarkerDef,
	type PluginRunEvent,
	type Sender,
} from "./contracts.js";
import { pushRuntimeDiag } from "./plugin-diagnostics.js";
/** 事件面需要的最小宿主视图（由入口装配，标量用访问器保持实时语义）。 */
export interface PluginEventsHost {
	readonly statsHandlers: Set<(s: PluginStats) => void>;
	readonly streamingHandlers: Set<(ev: { conversationId?: string; delta: string }) => void>;
	readonly activatingGates: Map<string, GateRecord>;
	readonly loaded: Map<string, LoadedPlugin>;
	readonly chatWaiters: Array<{ conversationId: string; runId?: string; done: (ended: boolean) => void }>;
	readonly conversationProvider: ((options?: PluginConversationQuery) => PluginConversationSnapshot | null) | undefined;
	readonly runtimeDiags: Map<string, string[]>;
	readonly manifestDiags: Map<string, string[]>;
	readonly uiRuntime: Map<string, UiRuntimeUi>;
	readonly uiBase: Map<string, UiPluginUi>;
	readonly cwdValue: string;
	readonly workspaceRoots: string[];
	readonly agentTools: Map<string, AgentToolTable>;
	readonly pluginMarkers: Map<string, Map<string, MarkerTool<unknown>>>;
	readonly pluginCommands: Map<string, Map<string, PluginCommandDef>>;
	readonly pluginBgTasks: Map<string, Map<string, PluginBgTask>>;
	readonly onAgentToolsChanged: (() => void) | undefined;
	readonly onMarkersChanged: (() => void) | undefined;
	readonly onCommandsChanged: (() => void) | undefined;
	readonly onBgTasksChanged: (() => void) | undefined;
	readonly pluginLogs: Map<string, PluginLogEntry[]>;
	readonly senders: Set<Sender>;
	readonly panelRunning: LeftPanelRunningStore;
	panelPushTimer: ReturnType<typeof setTimeout> | null;
	panelSweepTimer: ReturnType<typeof setInterval> | null;
}
export function emitStats(host: PluginEventsHost, s: PluginStats): void {
	for (const h of host.statsHandlers) {
		try {
			h(s);
		} catch (err) {
			console.error("[plugins] stats handler failed:", err);
		}
	}
}
export function emitStreaming(host: PluginEventsHost, ev: { conversationId?: string; delta: string }): void {
	for (const h of host.streamingHandlers) {
		try {
			h(ev);
		} catch (err) {
			console.error("[plugins] streaming handler failed:", err);
		}
	}
}
export function canUse(host: PluginEventsHost, pluginId: string, family: string): boolean {
	const rec: GateRecord | undefined = host.activatingGates.get(pluginId) ?? host.loaded.get(pluginId);
	const fam = String(family ?? "");
	const deny = (what: string): boolean => {
		console.error(`[plugin:${pluginId}] 缺少能力声明 "${what}"（manifest.permissions）——请求被拒`);
		pushRuntimeDiag(host, pluginId, `missing capability "${what}" (manifest.permissions) — request denied`);
		return false;
	};
	if (!rec) return deny(fam);
	const full = new Set(rec.permsDeclared ?? []);
	const strict = rec.strictMode ?? (rec.permsDeclared?.length ?? 0) > 0;
	const legacy = (what: string): boolean => {
		if (!strict) {
			if (!rec.legacyWarned) {
				rec.legacyWarned = true;
				console.warn(
					`[plugin:${pluginId}] manifest 未声明 permissions（旧格式全权模式）——已放行 "${what}"；apiVersion 2 起将默认拒绝，请尽快声明`,
				);
			}
			return true;
		}
		return deny(what);
	};
	if (fam === "fs:read" || fam === "fs:write") {
		if (full.has("fs") || full.has(fam)) return true;
		return legacy(fam);
	}
	if (fam === "fs") {
		if (full.has("fs")) return true;
		return legacy(fam);
	}
	if ((rec.permFamilies ?? new Set<string>()).has(fam)) return true;
	return legacy(fam);
}
export function waitRunEnd(
	host: PluginEventsHost,
	conversationId: string,
	timeoutMs: number,
	runId?: string,
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const entry = {
			conversationId,
			...(runId ? { runId } : {}),
			done: (ended: boolean) => {
				clearTimeout(timer);
				const i = host.chatWaiters.indexOf(entry);
				if (i >= 0) host.chatWaiters.splice(i, 1);
				resolve(ended);
			},
		};
		const timer = setTimeout(() => entry.done(false), timeoutMs);
		host.chatWaiters.push(entry);
	});
}
export function getActiveConversation(
	host: PluginEventsHost,
	options?: PluginConversationQuery,
): PluginConversationSnapshot | null {
	let snap: PluginConversationSnapshot | null;
	try {
		snap = host.conversationProvider?.(options) ?? null;
	} catch (err) {
		console.error("[plugins] conversationProvider failed:", err);
		return null;
	}
	return snap ? copySnapshotForPlugins(snap) : null;
}
export function emitClientModelChanged(host: PluginEventsHost, snap: PluginConversationSnapshot): void {
	const copy = copySnapshotForPlugins(snap);
	for (const p of host.loaded.values()) {
		const hs = p.modelChangeHandlers;
		if (!hs || hs.size === 0) continue;
		for (const h of hs) {
			try {
				h(copy);
			} catch (err) {
				console.error(`[plugin:${p.info.id}] client-model-changed handler failed:`, err);
			}
		}
	}
}
export function emitConversationChanged(host: PluginEventsHost): void {
	for (const p of host.loaded.values()) {
		if (p.convChangeHandlers.size === 0) continue;
		for (const h of p.convChangeHandlers) {
			try {
				h();
			} catch (err) {
				console.error(`[plugin:${p.info.id}] conversation-changed handler failed:`, err);
			}
		}
	}
}
export function emitRunEvent(host: PluginEventsHost, ev: PluginRunEvent): void {
	if (ev.type === "run_end" && (ev.conversationId || ev.runId)) {
		for (const w of host.chatWaiters) {
			const byRun = Boolean(ev.runId && w.runId && ev.runId === w.runId);
			const byConv = Boolean(ev.conversationId) && w.conversationId === ev.conversationId && !w.runId;
			if (!byRun && !byConv) continue;
			try {
				w.done(true);
			} catch (err) {
				console.error(`[plugins] chatWait waiter failed:`, err);
			}
		}
	}
	for (const p of host.loaded.values()) {
		if (p.runHandlers.size === 0) continue;
		for (const h of p.runHandlers) {
			try {
				h(ev);
			} catch (err) {
				console.error(`[plugin:${p.info.id}] run-event handler failed:`, err);
			}
		}
	}
}
export function agentToolsSnapshot(host: PluginEventsHost, pluginId: string): UiPluginAgentTool[] {
	return pluginAgentToolsSnapshot(registriesHost(host), pluginId);
}
export function getAgentToolsGrouped(host: PluginEventsHost): { pluginId: string; tools: UiPluginAgentTool[] }[] {
	return pluginAgentToolsGrouped(registriesHost(host));
}
export function getAgentTools(host: PluginEventsHost): PluginAgentTool[] {
	return pluginAgentTools(registriesHost(host));
}
export function registerAgentTool(host: PluginEventsHost, pluginId: string, tool: PluginAgentTool): () => void {
	return registerPluginAgentTool(registriesHost(host), pluginId, tool);
}
export function registerMarker<State = unknown>(
	host: PluginEventsHost,
	pluginId: string,
	marker: PluginMarkerDef<State>,
): () => void {
	return registerPluginMarker(registriesHost(host), pluginId, marker as PluginMarkerDef<unknown>);
}
export function registerCommand(host: PluginEventsHost, pluginId: string, cmd: PluginCommandDef): () => void {
	return registerPluginCommand(registriesHost(host), pluginId, cmd);
}
export function listCommands(host: PluginEventsHost): PluginCommandDef[] {
	const out: PluginCommandDef[] = [];
	for (const id of [...host.pluginCommands.keys()].sort()) {
		out.push(...host.pluginCommands.get(id)!.values());
	}
	return out;
}
export function findCommand(host: PluginEventsHost, name: string): { def: PluginCommandDef; pluginId: string } | null {
	for (const [pluginId, table] of host.pluginCommands) {
		if (table.has(name)) return { def: table.get(name)!, pluginId };
	}
	return null;
}
export function backgroundTasks(host: PluginEventsHost): BgServer[] {
	const out: BgServer[] = [];
	for (const [pluginId, table] of host.pluginBgTasks) {
		for (const t of table.values()) {
			out.push({
				taskId: t.id,
				plugin: pluginId,
				since: t.since,
				name: t.label,
				...(t.status ? { status: t.status } : {}),
			});
		}
	}
	return out;
}
export function stopBackgroundTask(host: PluginEventsHost, taskId: string): boolean {
	for (const [pluginId, table] of host.pluginBgTasks) {
		const t = table.get(taskId);
		if (!t) continue;
		try {
			t.stop?.();
		} catch (err) {
			console.error(`[plugin:${pluginId}] background task ${taskId} stop failed:`, err);
		}
		table.delete(taskId);
		if (table.size === 0) host.pluginBgTasks.delete(pluginId);
		try {
			host.onBgTasksChanged?.();
		} catch {}
		return true;
	}
	return false;
}
export function registriesHost(host: PluginEventsHost): PluginRegistriesHost {
	return {
		agentTools: () => host.agentTools,
		pluginMarkers: () => host.pluginMarkers,
		pluginCommands: () => host.pluginCommands,
		pushRuntimeDiag: (pluginId, msg) => pushRuntimeDiag(host, pluginId, msg),
		notifyAgentToolsChanged: () => host.onAgentToolsChanged?.(),
		notifyMarkersChanged: () => host.onMarkersChanged?.(),
		notifyCommandsChanged: () => host.onCommandsChanged?.(),
	};
}
export function uiRuntimeFor(host: PluginEventsHost, pluginId: string): UiRuntimeUi {
	let rt = host.uiRuntime.get(pluginId);
	if (!rt) host.uiRuntime.set(pluginId, (rt = { items: new Map(), removed: new Set(), arrange: [] }));
	return rt;
}
export function removeUiItem(host: PluginEventsHost, pluginId: string, itemId: string): void {
	const rt = uiRuntimeFor(host, pluginId);
	rt.items.delete(itemId);
	rt.removed.add(itemId);
}
export function isInsideWorkspace(host: PluginEventsHost, abs: string): boolean {
	// 边界判定单源（server/path-boundary.ts）：目标与根都过 realpath，链接指到区外 = 区外。
	return isInsideRoots(abs, [host.cwdValue, ...host.workspaceRoots]);
}
export function uiOf(host: PluginEventsHost, pluginId: string): UiPluginUi | undefined {
	return mergeUiPluginUi(host.uiBase.get(pluginId), host.uiRuntime.get(pluginId));
}
export function deliverAll(host: PluginEventsHost, msg: ServerMessage): void {
	for (const s of host.senders) {
		try {
			s.send(msg);
		} catch {}
	}
}
export function schedulePanelPush(host: PluginEventsHost): void {
	if (host.panelPushTimer) return;
	host.panelPushTimer = setTimeout(() => {
		host.panelPushTimer = null;
		deliverAll(host, { type: "plugin_panel_items", groups: host.panelRunning.groups() });
	}, 500);
	host.panelPushTimer.unref?.();
}
export function ensurePanelSweep(host: PluginEventsHost): void {
	if (host.panelSweepTimer) return;
	host.panelSweepTimer = setInterval(() => {
		const expired = host.panelRunning.sweep();
		if (expired.length) schedulePanelPush(host);
		if (host.panelRunning.size === 0 && host.panelSweepTimer) {
			clearInterval(host.panelSweepTimer);
			host.panelSweepTimer = null;
		}
	}, 5000);
	host.panelSweepTimer.unref?.();
}
export function panelGroups(host: PluginEventsHost): PluginPanelGroup[] {
	return host.panelRunning.groups();
}
