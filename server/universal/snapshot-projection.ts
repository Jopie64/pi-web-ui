/**
 * 快照状态投影（从 `UniversalSession` 拆出）。
 *
 * 把当前会话状态、活动回合、模型上下文用量与排队状态投影成不可变的 `UiState` 快照。
 */
import type {
	AgentEngineCapabilities,
	PlanState,
	UiActionSuggestion,
	UiQuestion,
	UiState,
	UiToolApproval,
	WorktreeInfo,
} from "../../shared/protocol.js";
import type { ComposerDraftValue } from "../core/runtime/composer-drafts.js";
import { contextUsagePercent, type ContextWindowSource } from "../core/runtime/context-usage-percent.js";
import { toQueuedPromptItems } from "../queue-utils.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";
import type { UniversalConversation } from "./universal-types.js";

export interface SnapshotProjectionHost {
	readonly clientId: string;
	readonly cwd: string;
	readonly rev: number;
	readonly version: number;
	readonly conversation: UniversalConversation;
	readonly activeTurn: ActiveUniversalTurn | undefined;
	readonly modelInfo: { id: string; name: string; provider: string; vision: boolean };
	readonly contextMeta: { contextWindow: number; source: ContextWindowSource };
	readonly thinkingLevel: string;
	readonly availableThinkingLevels: string[];
	readonly draft: ComposerDraftValue | null;
	readonly engineCapabilities: AgentEngineCapabilities;
	readonly sandbox: UiState["sandbox"];
	readonly worktree: WorktreeInfo | null;
	readonly workspaceRoots: string[];
	readonly actionSuggestions: UiActionSuggestion[] | null;
	readonly plan: PlanState | null;
	readonly pendingQuestion: { id: string; questions: UiQuestion[] } | undefined;
	readonly pendingApprovals: UiToolApproval[];
	readonly subagentHandoffs: ReadonlyArray<NonNullable<UiState["subagentHandoffs"]>[number]>;
	readonly modelDiscovery?: {
		status: "ok" | "stale" | "error" | "empty";
		updatedAt?: number;
		error?: string;
	};
}

export function buildUniversalSnapshotState(host: SnapshotProjectionHost): UiState {
	const conv = host.conversation;
	const ctxMeta = host.contextMeta;
	const win = ctxMeta.contextWindow;
	const convStats = conv.stats ?? {
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cost: 0,
		contextUsage: { tokens: null, contextWindow: win, percent: null, contextWindowSource: ctxMeta.source },
	};
	// 出帧这一层只做「换成当前模型的窗口」：窗口来源在 `applyContextUsage` 落过一次，百分比走单源算法。
	const contextUsage = {
		...convStats.contextUsage,
		contextWindow: win,
		contextWindowSource: convStats.contextUsage.contextWindowSource ?? ctxMeta.source,
		percent: contextUsagePercent(convStats.contextUsage.tokens, win),
	};
	// 帧里的 `messages` 必须是**出帧那一刻**的快照（`conv.messages` 会继续长，模块外可能延后序列化）。
	const activeTurn = host.activeTurn;
	const messages =
		activeTurn && activeTurn.pendingToolResults.length > 0
			? [...conv.messages, ...activeTurn.pendingToolResults]
			: [...conv.messages];
	const pendingQuestion = host.pendingQuestion;

	return {
		clientId: host.clientId,
		cwd: host.cwd,
		sessionId: conv.id,
		sessionFile: conv.id,
		conversationId: conv.id,
		rev: host.rev,
		messages,
		streamingMessage: activeTurn?.streamingMessage ?? null,
		isStreaming: Boolean(activeTurn),
		turnTiming: conv.turnTiming ?? null,
		compaction: activeTurn?.compaction
			? { reason: activeTurn.compaction.reason, startedAt: activeTurn.compaction.startedAt }
			: null,
		isEphemeral: Boolean(conv.isEphemeral),
		readOnly: Boolean(conv.subagentReadOnly),
		draft: host.draft,
		model: {
			id: host.modelInfo.id,
			name: host.modelInfo.name,
			provider: host.modelInfo.provider,
			vision: host.modelInfo.vision,
		},
		thinkingLevel: host.thinkingLevel,
		availableThinkingLevels: host.availableThinkingLevels,
		queue: {
			steering: activeTurn?.steeringQueue.map((q) => q.text) ?? [],
			followUp: activeTurn?.followUpQueue.map((q) => q.text) ?? [],
			entries: {
				steering: toQueuedPromptItems(activeTurn?.steeringQueue ?? []),
				followUp: toQueuedPromptItems(activeTurn?.followUpQueue ?? []),
			},
		},
		tools: [],
		version: host.version,
		engineCapabilities: host.engineCapabilities,
		sandbox: host.sandbox,
		worktree: host.worktree,
		workspaceRoots: host.workspaceRoots,
		actionSuggestions: host.actionSuggestions,
		plan: host.plan,
		planMode: conv.planMode === true,
		delegateMode: conv.delegateMode === true,
		delegateConvId: conv.delegateConvId ?? null,
		pendingQuestion: pendingQuestion
			? { ...pendingQuestion, conversationId: conv.id, conversationTitle: conv.title }
			: null,
		pendingApprovals: host.pendingApprovals,
		subagentHandoffs: host.subagentHandoffs.length > 0 ? [...host.subagentHandoffs] : undefined,
		piConfigured: true,
		piAgentInstalled: true,
		modelDiscovery: host.modelDiscovery,
		stats: {
			totalMessages: conv.messages.length,
			tokens: convStats.tokens,
			cost: convStats.cost,
			contextUsage,
		},
	};
}
