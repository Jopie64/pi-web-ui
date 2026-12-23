/**
 * 组合根：`UniversalSession` 的服务装配与启动初始化。
 *
 * - `composeUniversalSession(opts, host)`：只造服务、只接线，返回一组显式字段；构造器负责把
 *   字段装回会话。需要回读会话运行态的依赖一律经 `host` 在调用时读取（driver 会随引擎热切换）。
 * - `bootstrapUniversalSession(opts, host)`：服务装好之后的对话恢复 / 工作区记忆 / 引擎探测。
 *
 * 单源约定不变：喂轮走 `core/runtime/session-turns`，投递门走 `turns/gate`，
 * 出帧走 `snapshot-channel`，子代理结算/通知走 `subagent-settlement` / `subagent-notices`。
 */

import { randomUUID } from "node:crypto";

import { join } from "node:path";
import { resolveDefaultDataDir } from "../../shared/data-dir.js";

import type {
	ElsewhereRunning,
	PromptAttachment,
	ServerMessage,
	SlashCommandInfo,
	ToolBridgeEngineId,
} from "../../shared/protocol.js";

import { PlanStore } from "../core/runtime/domains/goals/plan-store.js";
import { hasUniversalHistoryRow } from "./session-rows.js";
import { FilesService } from "../files-service.js";
import { uploadLimitBytes } from "../payload-limits.js";
import { TerminalManager } from "../terminals.js";

import { createBackgroundPanel, type BackgroundPanel } from "../background-panel.js";
import { EMPTY_PANEL_TASKS } from "../background-task-service.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { ModelAdminService } from "../model-admin.js";

import { createUniversalUiBridge, type UniversalUiBridge } from "./session-ui-bridge.js";
import { ApprovalQueue } from "./approval-queue.js";
import type { AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";

import { subagentSpawnSpecOf, type UniversalSubagentSpawnSpec } from "./subagent-spawn-plan.js";
import { startUniversalResidentSweep } from "./resident-eviction.js";
import { createSubagentRuntime, type SubagentRuntime } from "./subagent-runtime.js";
import { probeClaudeCode } from "./drivers/claude-catalog.js";
import { hasClaudeAcpAdapter } from "./drivers/claude-acp-driver.js";
import { probeCodex } from "./drivers/codex-catalog.js";
import { cloneUniversalConversation, type UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import { type ClientStateStore, normalizePathKey } from "../client-state.js";

import { getModelThinkingLevelFromSettings } from "../model-resolver.js";

import { SandboxManager } from "../sandbox-service.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import { MarkerService } from "../marker-service.js";

import {
	InteractionInbox,
	createAskUserWaiter,
	type AskUserWaiter,
} from "../core/runtime/domains/interactions/index.js";

import { SlashCommandsService } from "../slash-commands.js";

import { type DiscoveredSkill } from "../skill-discovery.js";

import type { SchedulerStore } from "../scheduler-tasks.js";
import type { ClaimStore } from "../claim-store.js";
import { type ParallelPeerView } from "../claim-files-tool.js";

import type { PluginCommandDef, PluginRunEvent } from "../plugins.js";

import { getAppVersion } from "../pkg-info.js";
import { createUpdateChecker, type UpdateChecker } from "../update-service.js";
import { SubagentTemplatesStore } from "../subagent-templates.js";
import { type SubagentToolHost, type SubagentSnapshot } from "../subagents.js";
import type { SettleWakeReason } from "../subagent-settle.js";
import { createSubagentNotices, type SubagentNotices } from "../subagent-notices.js";

import { THINKING_LEVELS, clampThinkingLevelToSupported } from "../../shared/thinking-levels.js";

import type { DriverFactory } from "./universal-service.js";
import { pickInitialUniversalConversation } from "./workspace-ops.js";
import { type ServerLang } from "../i18n.js";

/** UniversalSession 的公开构造入参（原构造器内联类型，逐字搬移）。 */
export interface UniversalSessionOptions {
	clientId: string;
	cwd: string;
	dataDir?: string;
	agentDir?: string;
	send: (msg: ServerMessage) => void;
	store: UniversalSessionStore;
	planStore?: PlanStore;
	stateStore?: ClientStateStore;
	driver: BaseAgentDriver;
	driverFactory?: DriverFactory;
	lang?: string;
	engine?: string;
	backgroundTasks?: BackgroundTaskService;
	pluginToolsProvider?: (cwd?: string) => unknown[];
	pluginCommandsProvider?: () => PluginCommandDef[];
	/** 定时任务调度存储（宿主注入：`UniversalAgentService.schedulerStore`）。 */
	schedulerStore?: () => SchedulerStore | undefined;
	/** 并行认领表（宿主注入：`UniversalAgentService.claimStore`）。 */
	claimStore?: () => ClaimStore | undefined;
	/** 跨引擎同项目并行对话查询（宿主注入）。 */
	parallelPeersProvider?: () =>
		| ((
				cwd: string,
				excludeConvId?: string,
				excludeClientId?: string,
		  ) => Array<ParallelPeerView & { sameClient?: boolean }>)
		| undefined;
	onQuit?: () => boolean;
	onRunEvent?: (event: PluginRunEvent) => void;
	onConversationChanged?: () => void;
	/** 跨引擎子代理完成通知：父对话在别的引擎（pi）时，交给宿主桥投递。 */
	crossEngineDeliver?: (parentId: string, text: string) => Promise<boolean> | boolean;
	/** 别处持有方投影（宿主注入：本引擎里别的席位还开着的对话）。 */
	elsewhere?: () => ElsewhereRunning[];
	/** 这条对话是不是**别的席位**的当前对话（新席位开局不许默默落上去，否则两个页面同时写同一份）。 */
	isHeldElsewhere?: (convId: string) => boolean;
	internalMcpUrl?: () => string | null;
}

/**
 * 组合根回读会话运行态的端口：装配期只接线，调用时才读。
 * driver 会随引擎热切换被替换，cwd/lang/服务也会在构造期后变化，所以一律走 getter 而不是快照。
 */
export interface UniversalSessionCompositionHost {
	readonly clientId: string;
	readonly cwd: string;
	readonly dataDir: string;
	readonly agentDir: string;
	readonly engine: ToolBridgeEngineId;
	readonly store: UniversalSessionStore;
	readonly stateStore?: ClientStateStore;
	readonly backgroundTasks?: BackgroundTaskService;
	readonly pluginCommandsProvider?: () => PluginCommandDef[];
	readonly onQuit?: () => boolean;
	readonly driver: BaseAgentDriver;
	readonly lang: string;
	readonly disposed: boolean;
	readonly activeConvId: string;
	readonly activeConv: UniversalConversation;
	readonly conversations: Map<string, UniversalConversation>;
	readonly conversationDrivers: Map<string, BaseAgentDriver>;
	readonly questionCreatedAt: Map<string, number>;
	/** 这条对话此刻有在跑的轮（生成 / 子代理流式）；驻留自动淘汰拿它当不可淘汰判据。 */
	isTurnActive(convId: string): boolean;
	/** 这条对话从本席位消失时放掉它名下的 UI 桥条目（与 dismiss 同一口径）。 */
	releaseUiBridge(convId: string): void;
	readonly markerOrigins: Map<string, { conv: UniversalConversation; cwd: string }>;
	readonly sinks: Set<(msg: ServerMessage) => void>;
	readonly switchingProject: boolean;
	readonly projectGeneration: number;
	currentModel: string;
	thinkingLevel: string;

	send(msg: ServerMessage): void;
	canWaitForDetachedClient(): boolean;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	emitConversations(): UniversalConversation[];
	pushQuestionQueue(): void;
	flushSnapshot(forceFull?: boolean): void;
	noteConversation(conversationId: string, text: string): Promise<void>;
	markSubagentNotified(runId: string): void;
	markSubagentNotifyFailed(runId: string, reason: string): void;
	createEmptyConversation(title: string, ephemeral?: boolean): UniversalConversation;
	activateConversation(conv: UniversalConversation): void;
	refreshSessions(): Promise<void>;
	refreshWorktreeInfo(): Promise<void>;
	pushSessionsForCwd(targetCwd: string): Promise<void>;
	getLang(): string;
	resolveCurrentModelInfo(): { id: string; name: string; provider: string; vision: boolean };
	seedBuiltinModels(models: ReadonlyArray<{ id: string; name: string }>): void;
	activeConversationId(): string;
	newChat(_preset?: string, ephemeral?: boolean, onReady?: (id: string) => void): Promise<boolean | void>;
	prompt(
		text: string,
		attachments?: PromptAttachment[],
		_queue?: boolean,
		targetConv?: UniversalConversation,
		rebuiltContext?: string,
		clientId?: string,
	): Promise<void>;
	setModel(modelId: string): Promise<void>;
	setCwd(path: string): Promise<void>;
	setThinking(level: string): void;
	renameConversation(id: string, name: string): Promise<void>;
	compactActiveConversation(instructions?: string): Promise<void>;
	reloadSessionResources(): Promise<void>;
	listModels(refresh?: boolean): Promise<void>;
	listAvailableModelsForSlash(): Promise<Array<{ id: string; name: string; provider?: string }>>;
	collectUniversalSkills(cwd?: string): Promise<DiscoveredSkill[]>;
	spawnHostSubagent(spec: UniversalSubagentSpawnSpec): Promise<{ convId: string }>;
	subagentToSnapshot(conv: UniversalConversation): SubagentSnapshot;
	listSubagents(scope?: "all" | "subagent" | "persistent"): SubagentSnapshot[];
	steerSubagent(convId: string, message: string): Promise<void>;
	waitForSubagentChange(ids: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<SettleWakeReason>;
	stopSubagent(convId: string, failure?: string): Promise<void>;
	dismissConversation(id: string, withFinishedSubagents?: boolean, force?: boolean): Promise<void>;
	handoffSubagent(fromRunId: string, toRunId: string, payload: string): Promise<void>;
	liveSubagentCount(): number;
	emptyStats(): UniversalConversationStats;
	deliverSubagentNotice(parentId: string, text: string): Promise<void>;
	scheduleThrottledSnapshot(forceFull?: boolean): void;
	requestApproval(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
		},
	): void;
	settleTurnCost(conv: UniversalConversation, driver: BaseAgentDriver, meta: AgentTurnMeta | undefined): number;
}

/** 组合根交给构造器的显式字段（顺序与原先构造器里的赋值顺序一致）。 */
export interface UniversalSessionComposition {
	approvals: ApprovalQueue;
	askWaiter: AskUserWaiter;
	sandboxes: SandboxManager;
	subagentNotices: SubagentNotices;
	uiBridge: UniversalUiBridge;
	updater: UpdateChecker;
	subagentTemplates: SubagentTemplatesStore;
	subagentRuntime: SubagentRuntime;
	subagentHost: SubagentToolHost;
	slash: SlashCommandsService;
	markerSvc: MarkerService;
	modelAdmin: ModelAdminService;
	files: FilesService;
	terminals: TerminalManager;
	bg: BackgroundPanel;
}

/** 造服务、接线，返回显式字段；不启动对话、不探测引擎（那些在 `bootstrapUniversalSession`）。 */
export function composeUniversalSession(
	opts: UniversalSessionOptions,
	host: UniversalSessionCompositionHost,
): UniversalSessionComposition {
	const approvals = new ApprovalQueue({
		clientId: () => host.clientId,
		sinkCount: () => host.sinks.size,
		canWaitForDetachedClient: () => host.canWaitForDetachedClient(),
		defaultDriver: () => host.driver,
		send: (msg) => host.send(msg),
		emitNotice: (level, text, textEn) => host.emitNotice(level, text, textEn),
	});
	// Restore the UI-selected permission mode (env stays the fallback when unset).
	try {
		const savedMode = host.stateStore?.getSettings(host.clientId)?.claudePermissionMode;
		if (savedMode) host.driver.setPermissionMode?.(savedMode);
	} catch {}
	const askWaiter = createAskUserWaiter({
		inbox: new InteractionInbox(() => {}),
		transport: { send: (msg) => host.send(msg), isClosed: () => host.disposed },
		nextId: () => `q-${host.clientId}-${randomUUID()}`,
		onChanged: () => {
			const pending = askWaiter.list();
			const ids = new Set(pending.map((item) => item.id));
			for (const item of pending) {
				if (!host.questionCreatedAt.has(item.id)) host.questionCreatedAt.set(item.id, Date.now());
			}
			for (const id of host.questionCreatedAt.keys()) {
				if (!ids.has(id)) host.questionCreatedAt.delete(id);
			}
			host.pushQuestionQueue();
			host.emitConversations();
			host.flushSnapshot();
		},
	});
	const sandboxes = new SandboxManager(host.dataDir);
	assertEngineWorkspaceSupported(sandboxes, host.cwd, host.engine);
	void host.refreshWorktreeInfo();
	const subagentNotices = createSubagentNotices({
		now: () => Date.now(),
		deliver: (parentId, text) => host.deliverSubagentNotice(parentId, text),
		markNotified: (runId) => host.markSubagentNotified(runId),
		markNotifyFailed: (runId, reason) => host.markSubagentNotifyFailed(runId, reason),
		// 会话字段就是本引擎的持久半边：已通知 / 已按终态失败留痕的 run 不再通告。
		isNoticeSettled: (runId) => {
			const conv = host.conversations.get(runId);
			return Boolean(conv?.subagentNotifyAt || conv?.subagentNotifyError);
		},
		warn: (text, textEn) => host.emitNotice("warning", text, textEn),
	});
	// 桌面部：活动对话 + 条目寿命都归写者（实现在 `session-ui-bridge.ts`，这里只装配）。
	const uiBridge = createUniversalUiBridge({
		send: (msg) => host.send(msg),
		activeConversationId: () => host.activeConvId,
	});
	const updater = createUpdateChecker({
		agentDir: host.agentDir,
		dataDir: host.dataDir,
		// 与 pi 引擎同口径：webui 行比 keel 自身版本（非 pi 引擎传 `includePiCore: false`）。
		getAppVersion: () => getAppVersion(),
		getCwd: () => host.cwd,
		getLang: () => host.lang,
		emit: (msg) => {
			if (!host.disposed) host.send(msg);
		},
		includePiCore: false,
	});

	const templatesPath = join(resolveDefaultDataDir({ explicit: host.dataDir }), "subagent-templates.json");
	const subagentTemplates = new SubagentTemplatesStore(templatesPath);

	const subagentHost: SubagentToolHost = {
		// 位置参数在这里一次落成具名规格（`subagentSpawnSpecOf` 是唯一解包点），判定与副作用全在 `spawnHostSubagent`。
		spawnSubagent: async (...args) => (await host.spawnHostSubagent(subagentSpawnSpecOf(...args))).convId,
		getSubagent: (convId: string) => {
			const conv = host.conversations.get(convId);
			if (!conv || !conv.isSubagent) return undefined;
			return host.subagentToSnapshot(conv);
		},
		listSubagents: (scope?: "all" | "subagent" | "persistent") => host.listSubagents(scope),
		steerSubagent: async (convId: string, message: string) => {
			await host.steerSubagent(convId, message);
			return { state: "queued" as const };
		},
		waitForSubagentSettle: (ids, opts) => host.waitForSubagentChange(ids, opts),
		stopSubagent: (convId: string) => host.stopSubagent(convId),
		failSubagent: (convId: string, error: string) => host.stopSubagent(convId, error),
		listTemplates: () =>
			subagentTemplates
				.list()
				.filter((t) => t.enabled !== false)
				.map((t) => ({
					name: t.name,
					description: t.description,
					descriptionEn: t.descriptionEn,
					model: t.model,
					thinkingLevel: t.thinkingLevel,
				})),
		isTemplateUsable: (name: string) => {
			const t = subagentTemplates.get(name);
			return !!t && t.enabled !== false;
		},
		getActiveConversationId: () => host.activeConvId,
		dismissSubagent: async (convId: string, opts?: { force?: boolean }) => {
			const conv = host.conversations.get(convId);
			if (!conv) return { ok: false, reason: "not_found" };
			if (convId === host.activeConvId) return { ok: false, reason: "active" };
			if (!conv.isSubagent && !conv.subagentParentId) return { ok: false, reason: "not_subagent" };
			await host.dismissConversation(convId, true, opts?.force);
			const stillThere = host.conversations.has(convId);
			return stillThere ? { ok: false, reason: "retained" } : { ok: true };
		},
		getWatchdogTimeoutMs: () => 20 * 60_000,
		handoffSubagent: (fromRunId: string, toRunId: string, payload: string) =>
			host.handoffSubagent(fromRunId, toRunId, payload),
		lang: () => host.lang as ServerLang,
	};

	// 子代理运行态（单源在 `subagent-runtime.ts`）：组合根只负责把它接到会话运行态上。
	const subagentRuntime = createSubagentRuntime({
		conversations: host.conversations,
		conversationDrivers: host.conversationDrivers,
		subagentTemplates,
		sandboxes,
		store: host.store,
		emitConversations: () => host.emitConversations(),
		get stateStore() {
			return host.stateStore;
		},
		get subagentNotices() {
			return subagentNotices;
		},
		get engine() {
			return host.engine;
		},
		get cwd() {
			return host.cwd;
		},
		get lang() {
			return host.lang as ServerLang;
		},
		get disposed() {
			return host.disposed;
		},
		get switchingProject() {
			return host.switchingProject;
		},
		get projectGeneration() {
			return host.projectGeneration;
		},
		get activeConvId() {
			return host.activeConvId;
		},
		get currentModel() {
			return host.currentModel;
		},
		get clientId() {
			return host.clientId;
		},
		get driver() {
			return host.driver;
		},
		get driverFactory() {
			return opts.driverFactory;
		},
		liveSubagentCount: () => host.liveSubagentCount(),
		emptyStats: () => host.emptyStats(),
		emitNotice: (level, text, textEn) => host.emitNotice(level, text, textEn),
		flushSnapshot: (forceFull) => host.flushSnapshot(forceFull),
		refreshSessions: () => host.refreshSessions(),
		scheduleThrottledSnapshot: (forceFull) => host.scheduleThrottledSnapshot(forceFull),
		requestApproval: (requestId, toolName, params, driver, o) =>
			host.requestApproval(requestId, toolName, params, driver, o),
		settleTurnCost: (conv, driver, meta) => host.settleTurnCost(conv, driver, meta),
	});

	const slash = new SlashCommandsService({
		emit: (msg) => host.send(msg),
		cwd: () => host.cwd,
		newChat: () => host.newChat(),
		prompt: (text) => host.prompt(text),
		setModel: (id) => host.setModel(id),
		setCwd: (path) => host.setCwd(path),
		setThinking: (level) => host.setThinking(level),
		renameSession: async (name) => {
			await host.renameConversation(host.activeConvId, name);
			host.emitNotice("info", `已重命名当前会话为「${name}」`, `Renamed current session to "${name}"`);
		},
		getSessionName: () => host.activeConv.title,
		refreshSessions: () => host.refreshSessions(),
		onQuit: () => host.onQuit?.() ?? false,
		getModel: () => host.resolveCurrentModelInfo(),
		getAvailableModels: async () => host.listAvailableModelsForSlash(),
		getSkills: async () => host.collectUniversalSkills(),
		getExtraCommands: async () => {
			const driverCmds = host.driver.getSlashCommands ? await host.driver.getSlashCommands() : [];
			const subagentCmd: SlashCommandInfo = {
				name: "subagent",
				description:
					host.lang === "zh"
						? "派发后台子代理（同引擎；可 --model 指定本引擎目录里的模型，--template 用子代理模板）"
						: "Spawn a background subagent (same engine; --model picks a model from this engine, --template uses a subagent template)",
				argumentHint: "[--model <provider/id>] [--template <名称>] <提示词>",
				argumentHintEn: "[--model <provider/id>] [--template <name>] <prompt>",
				source: "builtin",
			};
			return [subagentCmd, ...driverCmds];
		},
		execExtraCommand: async (name, args) =>
			host.driver.execSlashCommand
				? await host.driver.execSlashCommand(name, args, {
						emitNotice: (lvl, txt, txtEn) => host.emitNotice(lvl, txt, txtEn),
					})
				: false,
		compact: async (args) => {
			await host.compactActiveConversation(args);
		},
		supportsCompact: () => Boolean(host.driver.handlesNativeSlashCommand?.("compact")),
		getSupportedThinkingLevels: () =>
			typeof host.driver.getSupportedThinkingLevels === "function"
				? host.driver.getSupportedThinkingLevels(host.currentModel)
				: [...THINKING_LEVELS],
		reload: async () => {
			await host.reloadSessionResources();
		},
		pluginCommands: () => host.pluginCommandsProvider?.() ?? [],
		execPluginCommand: async (name, args) => {
			const def = host.pluginCommandsProvider?.().find((c) => c.name === name);
			if (!def) return false;
			try {
				// 命令跑在**当前这条对话**上（切会话不串台、寿命跟这条对话走）。
				const uiContext = uiBridge.uiContextOf(host.activeConversationId());
				const result = await def.run(args, {
					clientId: host.clientId,
					uiContext,
					webUi: uiContext,
				} as any);
				if (typeof result === "string" && result.trim()) {
					host.emitNotice("info", result, result);
				}
			} catch (err) {
				const msg = (err as Error).message;
				host.emitNotice("error", `插件命令 /${name} 执行失败：${msg}`, `Plugin command /${name} failed: ${msg}`);
			}
			return true;
		},
	});

	const markerStateStore =
		host.stateStore ??
		({
			getMarkerSettings: () => ({ disabledMarkers: [] }),
			saveMarkerSettings: () => {},
		} as unknown as ClientStateStore);

	const markerSvc = new MarkerService({
		clientId: host.clientId,
		stateStore: markerStateStore,
		emit: (msg) => host.send(msg),
		isDisposed: () => host.disposed,
		getActiveConversationId: () => host.activeConvId,
		getSessionManager: () => undefined,
		renameConversation: (convId, title) => {
			const origin = host.markerOrigins.get(convId);
			if (!origin || host.disposed) return;
			origin.conv.title = title;
			origin.conv.updatedAt = Date.now();
			if (!origin.conv.isEphemeral) host.store.queueWrite(origin.cwd, origin.conv);
			if (normalizePathKey(host.cwd) === normalizePathKey(origin.cwd)) {
				host.emitConversations();
				host.flushSnapshot();
				void host.refreshSessions();
			} else {
				void host.pushSessionsForCwd(origin.cwd);
			}
		},
		refreshMarkers: () => host.flushSnapshot(),
		onActionsChange: (convId) => {
			if (convId === host.activeConvId) host.flushSnapshot();
		},
		lang: () => host.getLang() as any,
		// 这条路径有 actionSuggestions overlay（`getActionSuggestions`），action/suggest 可以执行。
		capabilities: () => ({ actions: true }),
	});
	if (host.engine === "claude") {
		host.currentModel = "default";
		// 模型表的预填是驱动声明的事实；不声明（测试替身 / 别的引擎）就只复位到默认。
		if (opts.driver.builtinModels?.length) host.seedBuiltinModels(opts.driver.builtinModels);
	} else if (opts.driver.id === "codex") {
		host.currentModel = "default";
		host.thinkingLevel = "medium";
	} else {
		host.currentModel = (opts.driver as any).currentModel ?? "default";
	}
	const savedModel =
		opts.stateStore?.getProjectModel(opts.clientId, opts.cwd, host.engine) ??
		opts.stateStore?.getDefaultModel(host.engine);
	if (savedModel) {
		// Retired Claude 3.x ids saved by older builds make every turn fail; fall back to the CLI default.
		host.currentModel = opts.driver.normalizeModelId?.(savedModel) ?? savedModel;
	}
	// The driver must run the model the UI shows, not its own construction-time default.
	void Promise.resolve(host.driver.setModel?.(host.currentModel)).catch(() => {});

	const rememberedThinking = getModelThinkingLevelFromSettings(host.currentModel, host.agentDir);
	if (rememberedThinking) {
		host.thinkingLevel = rememberedThinking;
	}

	if (typeof host.driver.getSupportedThinkingLevels === "function") {
		const supported = host.driver.getSupportedThinkingLevels(host.currentModel);
		if (supported.length > 0 && !supported.includes(host.thinkingLevel)) {
			host.thinkingLevel = clampThinkingLevelToSupported(supported, host.thinkingLevel);
		}
	}

	if (typeof host.driver.setThinkingLevel === "function") {
		host.driver.setThinkingLevel(host.thinkingLevel);
	}

	const modelAdmin = new ModelAdminService({
		agentDir: host.agentDir,
		emit: (msg) => host.send(msg),
		flushSnapshot: () => host.flushSnapshot(),
		isDisposed: () => host.disposed,
		pushModels: async () => host.listModels(),
	});

	const files = new FilesService({
		emit: (msg) => host.send(msg),
		isDisposed: () => host.disposed,
		getCwd: () => host.cwd,
		getActiveCwd: () => host.cwd,
		getUploadMaxBytes: () => uploadLimitBytes(host.stateStore?.getSettings(host.clientId) ?? {}, "workspace"),
	});

	const terminals = new TerminalManager(
		(msg) => host.send(msg),
		() => host.cwd,
		() => host.getLang(),
		"client",
	);

	// 面板装配单源（`server/background-panel.ts`）：job 行 + 插件行一次装好、清理定时器随构造起跳。
	// 没有任务服务时（独立测试）用空行替身（job 行这一支为空）。
	const bg = createBackgroundPanel({
		clientId: host.clientId,
		tasks: host.backgroundTasks ?? EMPTY_PANEL_TASKS,
		emit: (msg) => host.send(msg),
		flushSnapshot: () => host.flushSnapshot(),
		isDisposed: () => host.disposed,
		pluginTasks: () => [],
		cleanupMinutes: () => host.stateStore?.getSettings(host.clientId)?.bgAutoCleanupMin ?? 0,
	});

	return {
		approvals,
		askWaiter,
		sandboxes,
		subagentNotices,
		uiBridge,
		updater,
		subagentTemplates,
		subagentRuntime,
		subagentHost,
		slash,
		markerSvc,
		modelAdmin,
		files,
		terminals,
		bg,
	};
}

/**
 * 服务装好之后的初始化：恢复/新建对话、记住工作区、探测引擎可用性。
 */
export function bootstrapUniversalSession(opts: UniversalSessionOptions, host: UniversalSessionCompositionHost): void {
	const existing = host.store.listConversations(host.cwd).filter(hasUniversalHistoryRow);
	if (existing.length > 0) {
		// 存储返回的是缓存快照（外壳拷贝）；进内存的活跃对话必须各自独立一份，否则写入会污染缓存。
		const loaded = existing.map((conv) => {
			const owned = cloneUniversalConversation(conv);
			host.conversations.set(owned.id, owned);
			return owned;
		});
		// 开局别默默落进别的页面正在用的那条（universal 席位的会话历史是共享的，最新那条常常正被别人
		// 写着：直接落上去就是两个 writer）。有没人用的就落它，全被占着就开一条空对话——
		// 「另一处」行里能看到被占的那条，需要时再接手。
		const free = pickInitialUniversalConversation(loaded, opts.isHeldElsewhere);
		if (free) {
			host.conversationDrivers.set(free.id, host.driver);
			host.activateConversation(free);
		} else {
			const initialConv = host.createEmptyConversation("新对话");
			host.conversationDrivers.set(initialConv.id, host.driver);
			host.activateConversation(initialConv);
		}
	} else {
		const initialConv = host.createEmptyConversation("新对话");
		host.conversationDrivers.set(initialConv.id, host.driver);
		host.activateConversation(initialConv);
	}

	if (typeof host.stateStore?.remember === "function" && host.cwd) {
		host.stateStore.remember(host.clientId, host.cwd, { promote: false, clearTombstone: false });
	}

	// 驻留自动淘汰（设计稿 §2.8）：超上限且空闲够久的对话从内存放掉（不删盘）。
	startUniversalResidentSweep(host);

	// 判据是引擎身份，不是类：codex 引擎跑 ACP 驱动，`instanceof` 那套已随传输删除。
	if (host.engine === "codex") {
		void probeCodex()
			.then((probe) => {
				if (!probe.available && !host.disposed)
					host.emitNotice(
						"warning",
						"Codex CLI 未安装，请运行 npm i -g @openai/codex 并完成 codex login。",
						"Codex CLI not found; run npm i -g @openai/codex and codex login.",
					);
			})
			.catch(() => {});
	}

	// 判据是**引擎身份**（claude-code），不是类。ACP 适配器跑的仍是本机 `claude` CLI，
	// 缺了要当场说，而不是等第一次开题才失败。
	if (host.engine === "claude") {
		void probeClaudeCode().then((probe) => {
			if (host.disposed) return;
			if (!probe.installed) {
				host.emitNotice(
					"warning",
					"未检测到全局安装的 Claude Code CLI。请在终端执行 npm i -g @anthropic-ai/claude-code 安装并运行 claude 登录。",
					"Claude Code CLI not found; run: npm i -g @anthropic-ai/claude-code and log in with claude.",
				);
				return;
			}
			// 适配器缺了不报错，但会静默 npm i -g（最长 180s）：先给一句话，别让第一条消息像卡死。
			if (!hasClaudeAcpAdapter()) {
				host.emitNotice(
					"info",
					"未检测到 Claude ACP 适配器：首次发消息时会自动执行 npm i -g @agentclientprotocol/claude-agent-acp（可能需数分钟）。也可以先手动安装。",
					"Claude ACP adapter not found: the first message will run npm i -g @agentclientprotocol/claude-agent-acp (may take a few minutes). You can install it manually instead.",
				);
			}
		});
	}
}
