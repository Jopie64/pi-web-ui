/** 插件宿主能力端口：插件在运行期能拿到的全部宿主 API 与注册面类型（由 activation-host 组装实现）；只放声明，不 import 入口。 */
import type { Request, Response } from "express";
import type {
	PluginAgentTool,
	PluginChatRequest,
	PluginNewChatRequest,
	PluginRunEvent,
} from "../core/runtime/contracts/plugin.js";
import type { PluginConversationQuery, PluginConversationSnapshot } from "../core/runtime/contracts/plugin.js";
export type { ConversationDeliveryPayload, ConversationDeliverySpec } from "../core/runtime/contracts/plugin.js";
import type { PluginBusEvent, PluginModelInfo, PluginStats, UiMcpServer, UiPluginUi } from "../../shared/protocol.js";
import type { ToolPostHandler, ToolPreHandler } from "../plugin-tool-guard.js";
import type { McpCheckResult, McpInstallSpec, McpInstallResult } from "../mcp-manager.js";
import type { MemoryDocMeta, MemoryReadResult, MemorySearchMode } from "../memory/index.js";
import type { MemorySearchResult, MemoryWriteMode, MemoryWriteResult } from "../memory/index.js";
import type { NotificationItem, NotificationPushInput } from "../notifications.js";
import type { PluginAssetProgress, PluginAssetResult, PluginAssetSpec, PluginAssetStatus } from "../plugin-assets.js";
import type { PluginLlmRequest } from "../plugin-llm.js";
import type { ProjectCreateResult, ProjectCreateSpec } from "../plugin-project.js";
import type { SttClient, SttEngine } from "../stt-service.js";
import type { TtsClient, TtsEngine } from "../tts-service.js";
import type { ServerLang } from "../i18n.js";
import type { ApplyResult, MarkerContext, MarkerOverlay, ParsedToken } from "../markers/index.js";
import type { PluginToolEvent } from "./loaded-plugin.js";
export interface PluginChatResult {
	sessionId?: string;
	conversationId: string;
	clientId: string;
	runId?: string;
}
export interface PluginNewChatResult {
	sessionId?: string;
	conversationId: string;
	clientId: string;
}
export interface PluginConversationListItem {
	id: string;
	title: string;
	cwd: string;
	kind: string;
	isStreaming: boolean;
}
export interface PluginMarkerDef<State = unknown> {
	name: string;
	label?: string;
	guidance: string[];
	getGuidance?: (lang: ServerLang) => string[];
	apply: (
		token: ParsedToken,
		ctx: MarkerContext,
		state: State,
		lang?: ServerLang,
	) => Promise<ApplyResult> | ApplyResult;
	overlay?: (state: State, ctx: MarkerContext) => MarkerOverlay | undefined;
	init?: () => State;
}
export interface PluginCommandDef {
	name: string;
	description?: string;
	descriptionEn?: string;
	argumentHint?: string;
	argumentHintEn?: string;
	run(args: string, ctx: { clientId?: string }): unknown | Promise<unknown>;
}
export interface PluginHost {
	broadcast(payload: unknown): void;
	notify(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	/** 写入持久化全局通知中心（支持点击跳转来源，离线不丢）。 */
	notifications?: {
		push(input: NotificationPushInput): NotificationItem | null;
	};
	onMessage(handler: (payload: unknown, from?: string) => void): () => void;
	onClientMessage(handler: (msg: unknown, reply: (payload: unknown) => void) => void | Promise<void>): () => void;
	sendTo(clientId: string, payload: unknown): void;
	onAttach(handler: (clientId: string) => void): () => void;
	onToolEvent(handler: (ev: PluginToolEvent) => void): () => void;
	onToolPre(handler: ToolPreHandler): () => void;
	onToolPost(handler: ToolPostHandler): () => void;
	onRunEvent(handler: (ev: PluginRunEvent) => void): () => void;
	getActiveConversation(options?: PluginConversationQuery): PluginConversationSnapshot | null;
	onClientModelChanged(handler: (snap: PluginConversationSnapshot) => void): () => void;
	chat(req: PluginChatRequest): Promise<PluginChatResult>;
	/** 立刻新开一条对话（不发消息）：插件 `/new` 之后网页侧栏马上就有这一行，而不是等下一条消息。 */
	newChat(req?: PluginNewChatRequest): Promise<PluginNewChatResult>;
	workItems: import("../../plugin-sdk/index.js").PluginWorkItems;
	/** 本地投递账本（至少一次 + 幂等键），跨重启去重；不依赖设备中心。 */
	inbox: import("../../plugin-sdk/index.js").PluginInboxApi;
	/** 出站投递：与 inbox 共用同一个账本（direction=out），退避/死信/统计归宿主。 */
	delivery: import("../../plugin-sdk/index.js").PluginDeliveryApi;
	chatWait(
		req: PluginChatRequest,
		opts?: { timeoutMs?: number },
	): Promise<{ ok: boolean; conversationId?: string; error?: string }>;
	llm: {
		readonly supportsImages: true;
		complete(req: import("../plugin-llm.js").PluginLlmRequest): Promise<{
			ok: boolean;
			text?: string;
			model?: string;
			usage?: { input: number; output: number };
			error?: string;
		}>;
	};
	/** 系统级决策模型门面（供插件做快速结构化判定，支持内置轻量模型或外部 Jev/HTTP 端点）。 */
	decision: {
		evaluate(
			req: import("../decision-service.js").DecisionRequest,
		): Promise<import("../decision-service.js").DecisionResult>;
		evaluateBatch(
			items: readonly import("../decision-service.js").DecisionBatchItem[],
			opts?: { concurrency?: number },
		): Promise<import("../decision-service.js").DecisionBatchResult>;
	};
	requestPermission(req: {
		family: "net" | "llm";
		hosts?: string[];
		models?: string[];
		reason?: string;
		reasonEn?: string;
	}): Promise<boolean>;
	conversations: {
		list(): Array<PluginConversationListItem> | Promise<Array<PluginConversationListItem>>;
		get(id: string): PluginConversationSnapshot | null;
		search(
			query: string,
			limit?: number,
		): Array<{ id: string; title: string }> | Promise<Array<{ id: string; title: string }>>;
	};
	prompt(
		conversationId: string,
		req: { text: string; attachments?: Array<{ path: string; mode?: string }> },
	): Promise<{ ok: boolean; error?: string }>;
	steer(conversationId: string, text: string): Promise<{ ok: boolean; error?: string }>;
	abortRun(conversationId: string): Promise<{ ok: boolean; error?: string }>;
	onConversationChanged(handler: () => void): () => void;
	registerAgentTool(tool: PluginAgentTool): () => void;
	registerTool(tool: {
		name: string;
		description: string;
		label?: string;
		promptSnippet?: string;
		promptGuidelines?: string[];
		parameters?: Record<string, unknown>;
		readOnly?: boolean | ((params: Record<string, unknown>) => boolean);
		execute(args: Record<string, unknown>): Promise<unknown>;
	}): () => void;
	registerMarker<State = unknown>(marker: PluginMarkerDef<State>): () => void;
	dir: string;
	dataDir: string;
	get cwd(): string;
	onCwdChange(handler: (cwd: string) => void): () => void;
	registerCommand(cmd: PluginCommandDef): () => void;
	execCommand?(
		name: string,
		args: string,
		context?: { clientId?: string },
	): Promise<{ ok: boolean; result?: string; error?: string }>;
	getPluginCommands?(): PluginCommandDef[];
	ui: {
		register(items: unknown[] | unknown): () => void;
		update(id: string, patch: Record<string, unknown>): void;
		remove(id: string): void;
		arrange(ops: unknown[] | unknown): void;
		list(): UiPluginUi;
		patch?(arg1: unknown, arg2?: unknown, arg3?: unknown): void;
	};
	storage: {
		get<T>(key: string, fallback?: T): T | undefined;
		set(key: string, value: unknown): Promise<void>;
		delete(key: string): Promise<void>;
		has(key: string): boolean;
		keys(): string[];
		clear(preserveSettings?: boolean): Promise<void>;
		all(): Record<string, unknown>;
	};
	services: {
		provide<T>(name: string, service: T): () => void;
		get<T>(name: string): T | undefined;
		has(name: string): boolean;
		list(): Array<{ name: string; pluginId: string }>;
		on<T>(name: string, handler: (service: T | undefined) => void): () => void;
	};
	provide<T>(name: string, service: T): () => void;
	get<T>(name: string): T | undefined;
	onService<T>(name: string, handler: (service: T | undefined) => void): () => void;
	secrets: {
		set(name: string, value: string): Promise<void>;
		get(name: string): string | undefined;
		has(name: string): boolean;
		delete(name: string): Promise<void>;
		list(): string[];
		getAll(): Record<string, string>;
	};
	tts: TtsClient & { registerEngine(engine: TtsEngine): () => void };
	stt: SttClient & { registerEngine(engine: SttEngine): () => void };
	memory: {
		list(scope?: string, prefix?: string): Promise<MemoryDocMeta[]>;
		read(input: { scope?: string; path: string; startLine?: number; endLine?: number }): Promise<MemoryReadResult>;
		write(input: {
			scope?: string;
			path: string;
			content: string;
			mode?: MemoryWriteMode;
			section?: string;
		}): Promise<MemoryWriteResult>;
		delete(input: { scope?: string; path: string }): Promise<{ ok: true }>;
		search(input: {
			scopes?: string | readonly string[];
			query: string;
			topK?: number;
			mode?: MemorySearchMode;
			minScore?: number;
		}): Promise<MemorySearchResult>;
		reindex(scope?: string): Promise<{ synced: number; skipped: number }>;
		createTool(options?: { defaultScope?: string }): PluginAgentTool;
		createTools(options?: { defaultScope?: string }): PluginAgentTool[];
	};
	ensureDeps(specs: string[], opts?: { onProgress?: (msg: string) => void }): Promise<boolean>;
	route(
		method: "GET" | "POST" | "PUT" | "DELETE" | "OPTIONS",
		path: string,
		handler: (req: Request, res: Response) => void,
	): () => void;
	registerProxy(prefix: string, target: number | { port: number; host?: string }): () => void;
	fs: {
		list(relDir?: string): Promise<{ name: string; type: "file" | "dir" }[]>;
		read(relPath: string): Promise<Buffer>;
		readText(relPath: string, maxBytes?: number): Promise<string>;
		write(relPath: string, data: string | Uint8Array): Promise<void>;
		remove(relPath: string): Promise<void>;
		stat(relPath: string): Promise<{ name: string; type: "file" | "dir"; size: number; mtime: number }>;
		mkdir(relDir: string): Promise<void>;
		append(relPath: string, data: string | Uint8Array): Promise<void>;
		glob(pattern: string, relDir?: string): Promise<string[]>;
		requestAccess(dir: string, reason?: string): Promise<boolean>;
		authorizedDirs(): string[];
		listPath(absDir: string): Promise<{ name: string; type: "file" | "dir" }[]>;
		readPath(absPath: string): Promise<Buffer>;
		readTextPath(absPath: string, maxBytes?: number): Promise<string>;
		writePath(absPath: string, data: string | Uint8Array): Promise<void>;
		removePath(absPath: string): Promise<void>;
		statPath(absPath: string): Promise<{ name: string; type: "file" | "dir"; size: number; mtime: number }>;
		mkdirPath(absDir: string): Promise<void>;
		appendPath(absPath: string, data: string | Uint8Array): Promise<void>;
		globPath(absDir: string, pattern: string): Promise<string[]>;
		watch(relPath: string, handler: (ev: { type: string; path: string }) => void): () => void;
	};
	project: {
		create(spec: ProjectCreateSpec): Promise<ProjectCreateResult>;
	};
	registerBackgroundTask(task: {
		id: string;
		label: string;
		stop?: () => void;
		status?: string;
		check?: () =>
			boolean | { alive: boolean; status?: string } | Promise<boolean | { alive: boolean; status?: string }>;
		intervalMs?: number;
		maxFailures?: number;
		onDead?: (reason?: string) => void;
	}): {
		update(next: Partial<{ label: string; status: string; stop: () => void }>): void;
		unregister(): void;
	};
	leftPanel: {
		setRunning(items: unknown[], opts?: { ttlMs?: number }): void;
		clear(): void;
	};
	getSettings(): Record<string, unknown>;
	onSettingsChanged(handler: (values: Record<string, unknown>) => void): () => void;
	scm: {
		status(): Promise<unknown>;
		log(path?: string, limit?: number): Promise<unknown>;
	};
	bash(
		cmd: string,
		opts?: { cwd?: string; timeoutMs?: number },
	): Promise<{
		ok: boolean;
		output: string;
		exitCode?: number;
		error?: string;
	}>;
	schedule(
		cronOrMs: string | number,
		fn: () => void,
		opts?: { id?: string; persistent?: boolean; catchUp?: "skip" | "once"; label?: string },
	): () => void;
	models: {
		list(): PluginModelInfo[] | Promise<PluginModelInfo[]>;
	};
	mcp: {
		list(): Promise<UiMcpServer[]>;
		check(query: string): Promise<McpCheckResult>;
		install(spec: McpInstallSpec): Promise<McpInstallResult>;
		promptInstall(
			target: string | McpInstallSpec,
			opts?: { conversationId?: string; scope?: "global" | "project" },
		): Promise<{ ok: boolean; conversationId?: string; error?: string }>;
	};
	onStats(handler: (s: PluginStats) => void): () => void;
	onStreaming(handler: (ev: { conversationId?: string; delta: string }) => void): () => void;
	net: {
		fetch(
			url: string,
			init?: { method?: string; body?: string; headers?: Record<string, string> },
		): Promise<{ ok: boolean; status?: number; text?: string; error?: string }>;
	};
	events: {
		emit(topic: string, payload?: unknown): void;
		on(topic: string, handler: (ev: PluginBusEvent) => void): () => void;
	};
	log(level?: string, ...args: unknown[]): void;
	effect(label: string, dispose: () => void): () => void;
	/** 当前激活是否仍有效：reload / 卸载后旧激活失效，「出站 / 会话 / UI」调用返回同形状拒绝值（`{ok:false}` / `() => {}` / `false`）而不抛异常；其余能力照常可用。 */
	isCurrent(): boolean;
	resolveInWorkspace(relOrAbsPath: string): string;
	fetch(
		input: string | URL | globalThis.Request,
		init?: RequestInit & { timeoutMs?: number },
	): Promise<globalThis.Response>;
	assets: {
		ensure(
			spec: PluginAssetSpec,
			opts?: { onProgress?: (progress: PluginAssetProgress) => void; timeoutMs?: number },
		): Promise<PluginAssetResult>;
		status(spec: PluginAssetSpec): PluginAssetStatus;
	};
}
