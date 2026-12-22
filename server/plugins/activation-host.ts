/** 激活期宿主装配：`PluginActivationHost` 表面契约、PluginHost 依赖对象与失效守卫；不 import 入口。 */
import type { Request, Response } from "express";
import { normalizePluginChatAttachments } from "../plugin-chat-attachments.js";
import { guardPluginFacade } from "../plugin-facade.js";
import { PluginSecrets, PluginStorage, type WorkspaceFS } from "../plugin-facilities.js";
import { createPluginHost, type CrossDirFs } from "../plugin-host.js";
import type { ToolPostHandler, ToolPreHandler } from "../plugin-tool-guard.js";
import type { UiRuntimeUi } from "../plugin-manifest.js";
import type { MemoryService } from "../memory/index.js";
import type { UiPluginInfo } from "../../shared/protocol.js";
import type { PluginWorkItems } from "../../plugin-sdk/index.js";
import {
	type GateRecord,
	type LoadedPlugin,
	type PluginAgentTool,
	type PluginBgTask,
	type PluginChatRequest,
	type PluginChatResult,
	type PluginCommandDef,
	type PluginNewChatRequest,
	type PluginNewChatResult,
	type PluginConversationSnapshot,
	type PluginMarkerDef,
	type PluginRunEvent,
	type PluginEffectStack,
	type PluginHost,
	type PluginToolEvent,
} from "./contracts.js";
import type { PluginGrantsStore } from "../plugin-grants.js";
/** `createPluginHost` 需要的管理器类型，避免子模块反向 import 入口。 */
type HostManager = Parameters<typeof createPluginHost>[0]["manager"];
/** 激活期用到的管理器表面：字段转发原对象（Map/Set 同一引用），方法用箭头函数转发以保持 `this`；形状只服务 activatePlugin。 */
export interface PluginActivationHost {
	readonly attempted: Set<string>;
	readonly loaded: Map<string, LoadedPlugin>;
	readonly messageHandlers: Map<string, Set<(payload: unknown, from?: string) => void>>;
	readonly activatingEffects: Set<PluginEffectStack>;
	readonly activatingGates: Map<string, GateRecord>;
	readonly pluginBgTasks: Map<string, Map<string, PluginBgTask>>;
	readonly grants: PluginGrantsStore;
	readonly dataDir: string;
	readonly pluginsDir: string;
	readonly epochCounter: number;
	readonly lifecycleGeneration: number;
	readonly cwdValue: string;
	readonly workspaceRoots: string[];
	readonly chatProvider: ((pluginId: string, req: PluginChatRequest) => Promise<PluginChatResult>) | undefined;
	readonly newChatProvider: ((pluginId: string, req: PluginNewChatRequest) => Promise<PluginNewChatResult>) | undefined;
	readonly workItemsProvider:
		((pluginId: string, method: keyof PluginWorkItems, args: Record<string, unknown>) => Promise<unknown>) | undefined;
	readonly manager: HostManager;
	diagnosticsOf(pluginId: string): string[] | undefined;
	pushRuntimeDiag(pluginId: string, message: string): void;
	canUse(pluginId: string, family: string): boolean;
	isInsideWorkspace(abs: string): boolean;
	runDeactivate(pluginId: string, deactivate?: () => void): void;
	maybeConsentNotice(info: UiPluginInfo, stateDir: string, perms: string[]): Promise<void>;
	registerCommand(pluginId: string, command: PluginCommandDef): () => void;
	getMemoryService(): MemoryService;
	registerAgentTool(pluginId: string, tool: PluginAgentTool): () => void;
	registerMarker<State = unknown>(pluginId: string, marker: PluginMarkerDef<State>): () => void;
	uiRuntimeFor(pluginId: string): UiRuntimeUi;
	removeUiItem(pluginId: string, itemId: string): void;
	waitRunEnd(conversationId: string, timeoutMs: number, runId?: string): Promise<boolean>;
}
/** 激活期本地的处理器集合与运行时对象（由 `activatePlugin` 创建并最终登记）。 */
export interface ActivationHostInput {
	readonly info: UiPluginInfo;
	readonly dir: string;
	readonly stateDir: string;
	readonly storage: PluginStorage;
	readonly secrets: PluginSecrets;
	readonly workspaceFs: WorkspaceFS;
	readonly crossDirFs: CrossDirFs;
	readonly netAllow: string[];
	readonly effects: PluginEffectStack;
	readonly isCurrent: () => boolean;
	readonly handlers: Set<(payload: unknown, from?: string) => void>;
	readonly toolHandlers: Set<(ev: PluginToolEvent) => void>;
	readonly preGuards: Set<ToolPreHandler>;
	readonly postGuards: Set<ToolPostHandler>;
	readonly runHandlers: Set<(ev: PluginRunEvent) => void>;
	readonly convChangeHandlers: Set<() => void>;
	readonly modelChangeHandlers: Set<(snap: PluginConversationSnapshot) => void>;
	readonly attachHandlers: Set<(clientId: string) => void>;
	readonly cwdHandlers: Set<(cwd: string) => void>;
	readonly httpRoutes: Map<string, (req: Request, res: Response) => void>;
	readonly bgTaskTable: Map<string, PluginBgTask>;
	readonly settingsHandlers: Set<(values: Record<string, unknown>) => void>;
}
export function createActivationHost(
	self: PluginActivationHost,
	input: ActivationHostInput,
): { host: PluginHost; guardedHost: PluginHost } {
	const { info } = input;
	const can = (family: string): boolean => self.canUse(info.id, family);
	const canRead = (): boolean => self.canUse(info.id, "fs:read");
	const canWrite = (): boolean => self.canUse(info.id, "fs:write");
	const sendChat = (req: PluginChatRequest): Promise<PluginChatResult> => {
		if (!can("chat")) return Promise.reject(new Error(`插件未声明能力 "chat"（manifest.permissions）——请求被拒`));
		if (!self.chatProvider) {
			return Promise.reject(new Error("宿主未提供无头调用（chatProvider 未接入）——请升级 pi-web-ui"));
		}
		const text = String((req as PluginChatRequest | undefined)?.text ?? "").trim();
		if (!text) return Promise.reject(new Error("chat: text 为空"));
		if (text.length > 8000) return Promise.reject(new Error("chat: text 超长（>8000 字），请裁剪后重发"));
		const accountId = String((req as PluginChatRequest | undefined)?.accountId ?? "default").slice(0, 64);
		const r = ((req as PluginChatRequest | undefined) ?? {}) as PluginChatRequest;
		const passthrough: PluginChatRequest = { text, accountId, ...(r.delivery ? { delivery: r.delivery } : {}) };
		try {
			const attachments = normalizePluginChatAttachments(r.attachments);
			if (attachments?.length) passthrough.attachments = attachments;
		} catch (err) {
			return Promise.reject(err);
		}
		const cwd = String(r.cwd ?? "").trim();
		if (cwd) passthrough.cwd = cwd.slice(0, 1024);
		const conversationId = String(r.conversationId ?? "").trim();
		if (conversationId) passthrough.conversationId = conversationId.slice(0, 128);
		const title = String(r.title ?? "").trim();
		if (title) passthrough.title = title.slice(0, 60);
		const sessionId = String(r.sessionId ?? "").trim();
		if (sessionId) passthrough.sessionId = sessionId.slice(0, 4096);
		const model = String(r.model ?? "").trim();
		if (model) passthrough.model = model.slice(0, 256);
		const thinkingLevel = String(r.thinkingLevel ?? "").trim();
		if (thinkingLevel) passthrough.thinkingLevel = thinkingLevel.slice(0, 64);
		if ("agentProfile" in r) passthrough.agentProfile = r.agentProfile;
		return self.chatProvider(info.id, passthrough);
	};
	const newChat = (req: PluginNewChatRequest): Promise<PluginNewChatResult> => {
		if (!can("chat")) return Promise.reject(new Error(`插件未声明能力 "chat"（manifest.permissions）——请求被拒`));
		if (!self.newChatProvider) {
			return Promise.reject(new Error("宿主未提供新建对话能力（newChatProvider 未接入）——请升级 pi-web-ui"));
		}
		const r = (req ?? {}) as PluginNewChatRequest;
		const passthrough: PluginNewChatRequest = {};
		const accountId = String(r.accountId ?? "").trim();
		if (accountId) passthrough.accountId = accountId.slice(0, 64);
		const cwd = String(r.cwd ?? "").trim();
		if (cwd) passthrough.cwd = cwd.slice(0, 1024);
		const title = String(r.title ?? "").trim();
		if (title) passthrough.title = title.slice(0, 60);
		const model = String(r.model ?? "").trim();
		if (model) passthrough.model = model.slice(0, 256);
		const thinkingLevel = String(r.thinkingLevel ?? "").trim();
		if (thinkingLevel) passthrough.thinkingLevel = thinkingLevel.slice(0, 64);
		if (Object.prototype.hasOwnProperty.call(r, "agentProfile")) passthrough.agentProfile = r.agentProfile;
		return self.newChatProvider(info.id, passthrough);
	};
	const workItemsCall = async <T>(method: keyof PluginWorkItems, args: Record<string, unknown>): Promise<T> => {
		if (!can("chat")) throw new Error('Work items require the "chat" capability');
		if (!self.workItemsProvider) throw new Error("Work item service unavailable");
		return (await self.workItemsProvider(info.id, method, args)) as T;
	};
	let pluginAbort: AbortController | null = null;
	let leftPanelOwned = false;
	const host: PluginHost = createPluginHost({
		manager: self.manager,
		info,
		dir: input.dir,
		stateDir: input.stateDir,
		dataDir: self.dataDir,
		pluginBgTasks: self.pluginBgTasks,
		storage: input.storage,
		bgTaskTable: input.bgTaskTable,
		can,
		canRead,
		canWrite,
		sendChat,
		newChat,
		workItemsCall,
		secrets: input.secrets,
		workspaceFs: input.workspaceFs,
		crossDirFs: input.crossDirFs,
		netAllow: input.netAllow,
		effects: input.effects,
		isCurrent: input.isCurrent,
		handlers: input.handlers,
		toolHandlers: input.toolHandlers,
		preGuards: input.preGuards,
		postGuards: input.postGuards,
		runHandlers: input.runHandlers,
		convChangeHandlers: input.convChangeHandlers,
		modelChangeHandlers: input.modelChangeHandlers,
		attachHandlers: input.attachHandlers,
		cwdHandlers: input.cwdHandlers,
		httpRoutes: input.httpRoutes,
		settingsHandlers: input.settingsHandlers,
		getLeftPanelOwned: () => leftPanelOwned,
		setLeftPanelOwned: (v: boolean) => {
			leftPanelOwned = v;
		},
		getPluginAbort: () => pluginAbort,
		setPluginAbort: (v: AbortController | null) => {
			pluginAbort = v;
		},
		registerCommand: (pluginId, cmd) => self.registerCommand(pluginId, cmd),
		getMemoryService: () => self.getMemoryService(),
		registerAgentTool: (pluginId, tool) => self.registerAgentTool(pluginId, tool),
		registerMarker: (pluginId, marker) => self.registerMarker(pluginId, marker),
		pushRuntimeDiag: (pluginId, msg) => self.pushRuntimeDiag(pluginId, msg),
		cwdValue: () => self.cwdValue,
		uiRuntimeFor: (pluginId) => self.uiRuntimeFor(pluginId),
		removeUiItem: (pluginId, id) => self.removeUiItem(pluginId, id),
		waitRunEnd: (conversationId, timeoutMs, runId) => self.waitRunEnd(conversationId, timeoutMs, runId),
	});
	// 失效语义：只拒出站/会话/UI 类调用，返回同形状拒绝值；登记类交给副作用栈收口。
	const staleNotes = new Set<string>();
	const guardedHost = guardPluginFacade(host, {
		isCurrent: input.isCurrent,
		onRefuse: (path) => {
			if (staleNotes.size >= 8 || staleNotes.has(path)) return;
			staleNotes.add(path);
			console.warn(`[plugin:${info.id}] activation disposed — ${path}() ignored`);
			self.pushRuntimeDiag(info.id, `ignored ${path}() after dispose`);
		},
	});
	return { host, guardedHost };
}
