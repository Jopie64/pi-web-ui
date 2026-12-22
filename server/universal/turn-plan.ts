/**
 * 单轮编排的**纯决策层**：从 `universal-session.ts` 搬出来的那一段「拼接 / 记账 / 收口」判定。
 *
 * 这里只放**不碰宿主会话状态**的真相（纯函数 + 一个回合的内存形状）：
 * - 上下文重建文案（`buildRebuiltContext`）与交互参数格式化（`argumentsField` 一族）；
 * - 回合对象 `ActiveUniversalTurn` 的字段定义（谁写它仍只有 `UniversalSession`）；
 * - 「哪些工具调用没拿到结果」的收口（`closeOrphanToolCalls`）与「引擎能不能吃插队」的判定
 *   （`canSteerTurn`）——规则住这里，副作用（落转录、注入）仍在会话那边。
 *
 * 判定与落盘分家的原因：这些规则以前埋在 6000 行的类里，改一条要读半个文件；而它们本身
 * 只依赖入参，搬出来之后既可以直接单测，也不会被宿主状态偷偷影响。
 */
import type { BaseAgentDriver } from "./driver-base.js";
import type { QueuedMessageEntry } from "../queue-utils.js";
import type { UiContentBlock, UiMessage, UiToolCallBlock } from "../../shared/protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import type { PluginTurnTimer } from "../core/runtime/plugin-run-timing.js";
import { formatToolArgumentsText } from "../../shared/tool-args-text.js";
import { danglingToolResultText, findDanglingToolCalls } from "../core/runtime/dangling-tools.js";
import { classifyModelError, modelErrorReport } from "../core/runtime/model-error.js";
import { messageTextWithQuotes } from "../../shared/text-quote.js";
import { planLiveDelivery, type LiveDeliveryPlan } from "./live-delivery.js";

/** 重建上下文的前缀上限：超过就只留最后一段（宁可丢早期上下文，也不许把首包撑成超时）。 */
export const MAX_REBUILT_CONTEXT_CHARS = 64_000;

/**
 * Formats prior local messages into a bounded context prefix used when an engine session
 * must be rebuilt from scratch (after rollback, edit, retry, or fallback fork).
 */
export function buildRebuiltContext(messages: readonly UiMessage[]): string {
	const lines: string[] = [];
	for (const message of messages) {
		const body = messageTextWithQuotes(message).trim();
		if (!body) continue;
		lines.push(`[${message.role}] ${body}`);
	}
	if (lines.length === 0) return "";
	let joined = lines.join("\n");
	if (joined.length > MAX_REBUILT_CONTEXT_CHARS) {
		joined = `...[earlier context truncated]\n${joined.slice(-MAX_REBUILT_CONTEXT_CHARS)}`;
	}
	return `Previous conversation context:\n${joined}`;
}

/**
 * `argumentsText` 字段本身：没有入参时**不写这个键**（`{}` 会让「无参」与「参数没送到」同形，#1136）。
 * 判定与格式化单源在 `server/core/runtime/tool-args-text.ts`。
 */
export function argumentsField(args: unknown): { argumentsText?: string } {
	const text = formatToolArgumentsText(args);
	return text === undefined ? {} : { argumentsText: text };
}

/** A toolCall block that follows the same "no arguments ⇒ no field" rule. */
export function makeToolCallBlock(id: string, name: string, args: unknown): UiToolCallBlock {
	return { type: "toolCall", id, name, ...argumentsField(args) };
}

/** Update an existing toolCall block's formatted arguments when streamed input refines. */
export function applyToolCallArgs(
	blocks: UiContentBlock[] | undefined,
	callId: string,
	args: Record<string, unknown>,
): boolean {
	const block = blocks?.find((item): item is UiToolCallBlock => item.type === "toolCall" && item.id === callId);
	if (!block) return false;
	const next = argumentsField(args);
	if (next.argumentsText === undefined) delete block.argumentsText;
	else block.argumentsText = next.argumentsText;
	return true;
}

/**
 * One in-flight context compaction reported by an ACP engine. The summary is
 * accumulated from `compaction_summary_chunk` and replaced by the complete
 * `summary` on the terminal frame when the engine sends one.
 */
export interface ActiveCompaction {
	id: string;
	reason: string;
	startedAt: number;
	summary: string;
	tokensBefore?: number;
}

/**
 * 一个在跑的回合（`UniversalSession.activeTurns` 的值）。字段写者仍只有会话本体，
 * 这里只提供形状给 `steer` / 收口 / 插队判定共用。
 */
export interface ActiveUniversalTurn {
	conv: UniversalConversation;
	cwd: string;
	driver: BaseAgentDriver;
	streamingMessage: UiMessage | null;
	streamingThinking: string;
	streamingText: string;
	streamingBlockRaw: string;
	/** All assistant text emitted in this turn, across steering-split stretches. */
	markerText: string;
	/** True while a mid-turn `steerActiveTurn` async attempt is in flight for this turn. */
	steeringInFlight: boolean;
	/**
	 * 本回合落进转录的**第一段** assistant 消息 id。插队会把一个回合切成多段，
	 * 收口孤儿工具调用必须从第一段往后扫——只看最后一段会漏掉前面几段里没拿到结果的调用。
	 */
	stretchStartId?: string;
	pendingToolResults: UiMessage[];
	steeringQueue: QueuedMessageEntry[];
	followUpQueue: QueuedMessageEntry[];
	pendingToolCalls: number;
	runId: string;
	turnTimer: PluginTurnTimer;
	abortController: AbortController;
	checkpointTimer?: ReturnType<typeof setTimeout> | null;
	settleSubagents?: () => void;
	/** The prompt was `/compact …`; an ACP compaction in this turn is user-triggered. */
	manualCompact?: boolean;
	/** In-flight ACP compaction; cleared by its terminal frame or by turn end. */
	compaction?: ActiveCompaction;
	/** 本轮输入控制端（发起本次 prompt 的端点；本地 = host.clientId，共享观众 = 观众 clientId）。 */
	controllerId?: string;
	/**
	 * 「本步已经重试过几次」：只服务收尾那个错误气泡上的「已重试 N 次后失败」。
	 * 一旦本步真的吐了内容或开始跑工具就清掉——那说明那几次重试已经成功过了。
	 */
	modelRetries?: { attempt: number; maxAttempts: number };
}

/**
 * 本层只负责把合成结果当场落进会话，不另写第二套「哪些调用没结果」的规则。
 *
 * `skipToolCallIds` 用于仍在跑的原生子代理合成卡：连接还活着，结果稍后由子会话送来，
 * 收尾时写 `interrupted` 会把「还在跑」误报成「已中断」。
 */
export function closeOrphanToolCalls(
	conv: UniversalConversation,
	turnStartId?: string,
	skipToolCallIds?: ReadonlySet<string>,
): number {
	// 只扫**本回合**（从本轮 assistant 消息到转录末尾）：历史回合的孤儿不在每次收尾时重扫——
	// 把陈年结果补在转录末尾会破坏「调用后面紧跟结果」的配对语义（重建上下文尤其敏感），
	// 历史数据交给前端判 `interrupted` 兜底（#1113）。
	const start = turnStartId ? conv.messages.findIndex((m) => m.id === turnStartId) : -1;
	if (start < 0) return 0;
	const dangling = findDanglingToolCalls(conv.messages.slice(start)).filter(
		(call) => !skipToolCallIds?.has(call.toolCallId),
	);
	if (dangling.length === 0) return 0;
	const text = danglingToolResultText("interrupted");
	for (const call of dangling) {
		conv.messages.push({
			id: `t-${call.toolCallId}`,
			role: "toolResult",
			toolCallId: call.toolCallId,
			content: [{ type: "text", text }],
			isError: true,
			timestamp: Date.now(),
		});
	}
	return dangling.length;
}

/** 引擎能不能吃「轮中注入」：能力缺失按能吃算（与 `steerActiveTurn` 的降级路径一致）。 */
export function canSteerTurn(turn: ActiveUniversalTurn): boolean {
	return turn.driver.getEngineCapabilities?.().steer !== false;
}

/**
 * 回合以错误收尾时的 assistant 错误气泡（`stopReason: "error"` + `errorMessage` + `errorInfo`）。
 *
 * 形状与 pi 引擎 `serializeAssistantMessage` 同一份：文案分类单源在 `model-error.ts`，
 * 前端 `Message.tsx` 按 `errorInfo` 渲染分类 / HTTP 状态 / 摘要 / 原文折叠；
 * `retries` 是收尾时固定下来的重试次数（「已重试 N 次后失败」）。
 */
export function makeTurnErrorMessage(input: {
	readonly id: string;
	readonly errText: string;
	readonly now: number;
	readonly model?: string;
	readonly retries?: { attempt: number; maxAttempts: number };
}): UiMessage {
	const report = modelErrorReport(classifyModelError(input.errText));
	return {
		id: input.id,
		role: "assistant",
		content: [],
		timestamp: input.now,
		...(input.model ? { model: input.model } : {}),
		stopReason: "error",
		errorMessage: input.errText,
		errorInfo: input.retries ? { ...report, retries: input.retries } : report,
	};
}

// ---------------------------------------------------------------------------
// 单轮开场：这一段输入现在该走哪条路
// ---------------------------------------------------------------------------

export interface TurnOpenInput {
	/** 只读视角（原生子代理对话）：不允许从子会话发起新一轮。 */
	subagentReadOnly: boolean;
	/** 项目正在切换 / 会话已销毁 / 本对话正在中止。 */
	switchingProject: boolean;
	disposed: boolean;
	abortRequested: boolean;
	/** 本对话已有在跑的回合时传入它；没有则不传。 */
	activeTurn?: ActiveUniversalTurn;
	/** 用户显式要求排队（`_queue`）：不再问投递策略，直接进跟随队列。 */
	queueRequested?: boolean;
	/** 这条输入是否是斜杠命令（影响能否注入）。 */
	isSlash?: boolean;
}

/**
 * 开场结论：调用方只按 `kind` 执行，不再自己排优先级。
 *
 * 顺序即语义（与拆分前 `prompt()` 的判定顺序逐条对应）：
 * 1. 只读视角先挡（在审查者转交之前）；
 * 2. 切换 / 销毁 / 中止中直接停（在跑回合也不该再收东西）；
 * 3. 在跑回合：显式排队 → 跟随队列；否则交给 `planLiveDelivery`；
 * 4. 都没有才开新一轮。
 */
export type TurnOpenPlan =
	| { kind: "read-only" }
	| { kind: "stop" }
	| { kind: "queue-follow-up" }
	| { kind: "deliver"; delivery: LiveDeliveryPlan }
	| { kind: "proceed" };

/** 在跑回合的投递现状：只读取回合字段，不写它。 */
function deliveryState(turn: ActiveUniversalTurn, isSlash: boolean, canInject: boolean) {
	return {
		isSlash,
		canInject,
		injectPreempts: turn.driver.steerPreempts,
		pendingToolCalls: turn.pendingToolCalls,
		steerQueueDepth: turn.steeringQueue.length,
		followUpQueueDepth: turn.followUpQueue.length,
		steeringInFlight: turn.steeringInFlight,
	};
}

export function planTurnOpen(input: TurnOpenInput): TurnOpenPlan {
	if (input.subagentReadOnly) return { kind: "read-only" };
	if (input.switchingProject || input.disposed || input.abortRequested) return { kind: "stop" };
	const turn = input.activeTurn;
	if (!turn) return { kind: "proceed" };
	if (input.queueRequested === true) return { kind: "queue-follow-up" };
	return {
		kind: "deliver",
		delivery: planLiveDelivery(deliveryState(turn, input.isSlash === true, canSteerTurn(turn))),
	};
}

/**
 * 注入失败后的重判：只把「能不能注入」按失败算，其余现状取最新值。
 *
 * 与 `planTurnOpen` 同一个判定函数，避免失败回退路径自己写一套分支。
 */
export function planAfterFailedInject(turn: ActiveUniversalTurn, isSlash: boolean): LiveDeliveryPlan {
	return planLiveDelivery(deliveryState(turn, isSlash, false));
}

/**
 * 模型列表刷新后的兼容回退结论：当前模型不在引擎模型表里时，切到默认/首个可用模型。
 * 只决定「切不切、切到谁」，落盘与通知仍由会话执行。
 */
export interface ModelFallbackInput {
	currentModel: string;
	/** 引擎本次至少报回一个模型。 */
	hasModels: boolean;
	/** 当前模型是否仍在模型表里。 */
	isCompatible: boolean;
	/** 候选回退模型（引擎默认 → "default" → 列表首个）。 */
	fallback: string | undefined;
}

export interface ModelFallbackPlan {
	/** 要切换到的模型；null = 保持不动。 */
	switchTo: string | null;
}

export function planModelFallback(input: ModelFallbackInput): ModelFallbackPlan {
	if (!input.hasModels || input.isCompatible) return { switchTo: null };
	const fallback = input.fallback;
	if (!fallback || fallback === input.currentModel) return { switchTo: null };
	return { switchTo: fallback };
}

// ---------------------------------------------------------------------------
// 入站整理：这一轮要落哪些副作用
// ---------------------------------------------------------------------------

export interface IngestPlanInput {
	/** 用户这次输入的文字。 */
	text: string;
	/** 当前转录（判断是否首条 user 消息、是否需要重建上下文）。 */
	messages: readonly UiMessage[];
	/** 标题是否仍是默认值。 */
	isDefaultTitle: boolean;
	/** 临时对话不落盘。 */
	isEphemeral?: boolean;
	/** 已有引擎会话 id（有则 resume，无则 create）。 */
	hasDriverSessionId: boolean;
	/** 上一轮遗留的「需要重建上下文」标记。 */
	pendingContextRebuild?: boolean;
	/** 调用方已经算好的重建上下文（优先于按转录重算）。 */
	rebuiltContext: string;
	/** 已物化的附件数（>0 才追加附件卡）。 */
	attachmentCount: number;
}

/** 调用方按字段执行；判定（标题、上下文、落盘、草稿、广播）都在这里。 */
export interface IngestPlan {
	/** 要落的新标题；null = 不改标题。 */
	title: string | null;
	/** 本轮提示词前要拼的上下文前缀（"" = 不拼）。 */
	rebuiltContext: string;
	/** 消费掉 `pendingContextRebuild` 标记。 */
	clearPendingContextRebuild: boolean;
	/** 追加附件卡。 */
	appendAttachmentCards: boolean;
	/** 落盘对话。 */
	saveConversation: boolean;
	/** 清掉输入草稿。 */
	clearDraft: boolean;
	/** 广播会话列表。 */
	emitConversations: boolean;
	/** 标题变了要刷新侧栏。 */
	refreshSessions: boolean;
}

export function planIngest(input: IngestPlanInput): IngestPlan {
	const hasUserMessages = input.messages.some((m) => m.role === "user");
	const trimmed = input.text.trim().replace(/\s+/g, " ");
	const title =
		input.isDefaultTitle && !hasUserMessages && trimmed
			? trimmed.length > 30
				? `${trimmed.slice(0, 30)}…`
				: trimmed
			: null;
	const rebuiltContext =
		input.rebuiltContext ||
		(!input.hasDriverSessionId && input.pendingContextRebuild && input.messages.length > 0
			? buildRebuiltContext(input.messages)
			: "");
	return {
		title,
		rebuiltContext,
		clearPendingContextRebuild: input.pendingContextRebuild === true,
		appendAttachmentCards: input.attachmentCount > 0,
		saveConversation: !input.isEphemeral,
		clearDraft: true,
		emitConversations: true,
		refreshSessions: title !== null,
	};
}
