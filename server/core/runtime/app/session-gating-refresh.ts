import type { ClientRuntime } from "./client-runtime.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { PluginToolsBinder } from "./plugin-tools-binder.js";
import type { PluginAgentToolFilter } from "../adapters/tools/plugin-agent-tools.js";
import type { ToolGating } from "./tool-gating.js";

export interface SessionGatingRefreshHost {
	clientId: string;
	pluginTools: PluginToolsBinder;
	pluginToolFilter(clientId: string, conv: Conversation): PluginAgentToolFilter;
	gating: ToolGating;
	getRuntime(): ClientRuntime;
	sessionOf(conversationId: string): unknown;
	botFaceOf(conv: Conversation): unknown;
}

/**
 * 会话门控 / 插件工具刷新的运行态：运行中的回合不立刻改活动工具表（避免同一回合工具列表变化
 * 打穿输入缓存），推迟到下一轮 `agent_start` 重放。
 */
export function createSessionGatingRefresh(host: SessionGatingRefreshHost) {
	const deferredPluginSync = new Set<string>();
	const isSessionBusy = (conv: Conversation, session: unknown): boolean =>
		conv.phase === "running" || (session as { isStreaming?: unknown } | undefined)?.isStreaming === true;

	return {
		isSessionBusy,
		applySettings(syncPlugins: boolean): void {
			const runtime = host.getRuntime();
			for (const conv of runtime.registry.list()) {
				const session = host.sessionOf(conv.id);
				if (!session || host.botFaceOf(conv)) continue;
				if (isSessionBusy(conv, session)) {
					if (syncPlugins) deferredPluginSync.add(conv.id);
					continue;
				}
				if (syncPlugins) {
					deferredPluginSync.delete(conv.id);
					host.pluginTools.syncInto(host.clientId, conv.id, session, host.pluginToolFilter(host.clientId, conv));
				}
				host.gating.replay(conv, session);
			}
			runtime.publisher.request();
		},
		replayToolGating(conversationId?: string): void {
			const runtime = host.getRuntime();
			let replayed = false;
			for (const conv of conversationId ? [runtime.registry.get(conversationId)] : runtime.registry.list()) {
				if (!conv || host.botFaceOf(conv)) continue;
				const session = host.sessionOf(conv.id);
				if (!session || isSessionBusy(conv, session)) continue;
				host.gating.replay(conv, session);
				replayed = true;
			}
			if (replayed) runtime.publisher.request();
		},
		onAgentStart(conv: Conversation, session: unknown): void {
			if (host.botFaceOf(conv)) return;
			if (deferredPluginSync.delete(conv.id)) {
				host.pluginTools.syncInto(host.clientId, conv.id, session, host.pluginToolFilter(host.clientId, conv));
			}
			host.gating.replay(conv, session);
		},
		onToolStart(conv: Conversation, session: unknown, toolName: string): void {
			host.gating.autoActivate(conv, session, toolName, { deferReplay: isSessionBusy(conv, session) });
		},
		onClosed(conversationId: string): void {
			deferredPluginSync.delete(conversationId);
		},
		onTransfer(sourceId: string, targetId: string): void {
			if (deferredPluginSync.delete(sourceId)) deferredPluginSync.add(targetId);
		},
	};
}

export type SessionGatingRefresh = ReturnType<typeof createSessionGatingRefresh>;
