import type { PluginContext } from "../kernel/types.js";
import type {
	CoreAssistantMessage,
	CoreMessage,
	CoreToolResultMessage,
	ModelRef,
	ModelTransport,
	ThinkingLevel,
} from "../transport/types.js";
import { modelRetryDelayMs, shouldRetryModelStep, retrySleep } from "./model-retry.js";
import type { PromptComposer } from "./prompt-composer.js";
import { isReadOnlyTool, type ToolPolicy, type ToolRegistry, type ToolResult } from "./tool-registry.js";

export type TurnEvent =
	| { readonly type: "turn_start"; readonly sessionId: string; readonly step: number }
	| { readonly type: "text_delta"; readonly sessionId: string; readonly delta: string }
	| { readonly type: "thinking_delta"; readonly sessionId: string; readonly delta: string }
	| {
			readonly type: "tool_call_delta";
			readonly sessionId: string;
			readonly callId: string;
			readonly name: string;
			readonly delta: string;
	  }
	| {
			readonly type: "tool_exec_start";
			readonly sessionId: string;
			readonly callId: string;
			readonly name: string;
			readonly args: Record<string, unknown>;
	  }
	| {
			readonly type: "tool_exec_end";
			readonly sessionId: string;
			readonly callId: string;
			readonly name: string;
			readonly result: ToolResult;
	  }
	| { readonly type: "assistant_message"; readonly sessionId: string; readonly message: CoreAssistantMessage }
	| {
			/** 模型请求瞬时失败、本步即将退避重试（`attempt` 从 1 起）。 */
			readonly type: "model_retry";
			readonly sessionId: string;
			readonly attempt: number;
			readonly maxRetries: number;
			readonly delayMs: number;
			readonly errorMessage: string;
	  }
	| {
			readonly type: "turn_end";
			readonly sessionId: string;
			readonly finalMessage?: CoreAssistantMessage;
			readonly steps: number;
			readonly aborted: boolean;
			readonly overflow: boolean;
			readonly maxStepsReached: boolean;
	  };

export interface TurnLoopOptions {
	readonly sessionId: string;
	readonly cwd?: string;
	/** 可选 Cordis 作用域：启用 `prompt:compose` waterfall 与 `tool:before_exec` bail 钩子。 */
	readonly ctx?: PluginContext;
	readonly transport: ModelTransport;
	readonly tools: ToolRegistry;
	readonly promptComposer: PromptComposer;
	readonly getModel: () => ModelRef;
	readonly getThinkingLevel?: () => ThinkingLevel | undefined;
	readonly getPolicy: () => ToolPolicy;
	readonly messages: CoreMessage[];
	readonly drainSteer: () => CoreMessage[];
	readonly onEvent: (event: TurnEvent) => void;
	/** 每条完整消息（assistant 回复 / tool_result / steer）落定后立即回调，用于增量持久化。 */
	readonly onMessageCommitted?: (message: CoreMessage) => Promise<void> | void;
	readonly signal: AbortSignal;
	readonly maxSteps?: number;
	/** 模型请求瞬时失败的每步重试次数（0 = 不重试）。 */
	readonly maxRetries?: number;
	/** 退避时长注入（仅测试用，缺省走 `modelRetryDelayMs`）。 */
	readonly retryDelayMs?: (retryIndex: number) => number;
}

export interface TurnLoopResult {
	readonly addedMessages: readonly CoreMessage[];
	readonly finalMessage?: CoreAssistantMessage;
	readonly steps: number;
	readonly aborted: boolean;
	readonly overflow: boolean;
	readonly maxStepsReached: boolean;
}

/**
 * 自研核心 Agent Loop：
 * - 每步动态解析活跃工具集（严格校验）与结构化系统提示词；
 * - 流式消费 ModelTransport（瞬时失败按 `maxRetries` 退避重试，重试发生在落账之前）；
 * - 只读工具并行执行，写/副作用工具串行执行；
 * - 每步工具收口后排空 steer 插话队列；
 * - 显式回报 overflow / aborted / maxStepsReached 状态供 Session 状态机决策。
 */
export async function runTurnLoop(opts: TurnLoopOptions): Promise<TurnLoopResult> {
	// 主对话默认不设硬步数上限（与 pi 一致，避免长任务/多工具链在第 50 步静默截断）；
	// 子代理等受限场景通过显式传 `maxSteps` 约束。
	const maxSteps = opts.maxSteps ?? Number.POSITIVE_INFINITY;
	const maxRetries = opts.maxRetries ?? 0;
	const added: CoreMessage[] = [];
	let finalMessage: CoreAssistantMessage | undefined;
	let steps = 0;
	let overflow = false;
	let maxStepsReached = false;

	while (steps < maxSteps) {
		if (opts.signal.aborted) break;
		steps++;
		opts.onEvent({ type: "turn_start", sessionId: opts.sessionId, step: steps });

		const model = opts.getModel();
		const resolvedTools = opts.tools.resolveActive(opts.getPolicy());
		const rawSystemPrompt = opts.promptComposer.compose({
			sessionId: opts.sessionId,
			cwd: opts.cwd,
			toolGuidelines: resolvedTools.guidelines,
		});
		const systemPrompt = opts.ctx
			? (await opts.ctx.waterfall("prompt:compose", { sessionId: opts.sessionId, systemPrompt: rawSystemPrompt }))
					.systemPrompt
			: rawSystemPrompt;
		const turnMessages = opts.ctx
			? (await opts.ctx.waterfall("context:messages", { sessionId: opts.sessionId, messages: opts.messages })).messages
			: opts.messages;

		const streamOnce = async (): Promise<{ message: CoreAssistantMessage; streamed: boolean }> => {
			let message: CoreAssistantMessage | undefined;
			let streamed = false;
			const stream = opts.transport.stream({
				model,
				systemPrompt,
				messages: turnMessages,
				tools: resolvedTools.schemas,
				thinkingLevel: opts.getThinkingLevel?.(),
				signal: opts.signal,
				sessionId: opts.sessionId,
			});

			for await (const chunk of stream) {
				if (chunk.type === "text_delta") {
					// 空增量不算「已吐给宿主」：provider / faux 在报错前也会先发一个空的 text_delta。
					if (chunk.delta) streamed = true;
					opts.onEvent({ type: "text_delta", sessionId: opts.sessionId, delta: chunk.delta });
				} else if (chunk.type === "thinking_delta") {
					if (chunk.delta) streamed = true;
					opts.onEvent({ type: "thinking_delta", sessionId: opts.sessionId, delta: chunk.delta });
				} else if (chunk.type === "tool_call_delta") {
					opts.onEvent({
						type: "tool_call_delta",
						sessionId: opts.sessionId,
						callId: chunk.callId,
						name: chunk.name,
						delta: chunk.delta,
					});
				} else if (chunk.type === "done") {
					message = chunk.message;
				}
			}

			if (!message) {
				message = {
					role: "assistant",
					content: [],
					stopReason: opts.signal.aborted ? "aborted" : "error",
					errorMessage: opts.signal.aborted ? "Aborted" : "Stream ended without a final message",
					timestamp: Date.now(),
				};
			}
			return { message, streamed };
		};

		// 瞬时失败（429 / 超时 / 5xx…）退避重试，且必须重试在落账之前：
		// 空的失败回复进了上下文 / 转录，下一轮就会把错误当历史。
		let retries = 0;
		let step = await streamOnce();
		while (
			shouldRetryModelStep({
				stopReason: step.message.stopReason,
				errorMessage: step.message.errorMessage,
				streamed: step.streamed,
				overflow: opts.transport.isContextOverflow(step.message, model),
				aborted: opts.signal.aborted,
				retries,
				maxRetries,
			})
		) {
			const delayMs = (opts.retryDelayMs ?? modelRetryDelayMs)(retries);
			retries++;
			opts.onEvent({
				type: "model_retry",
				sessionId: opts.sessionId,
				attempt: retries,
				maxRetries,
				delayMs,
				errorMessage: step.message.errorMessage ?? "",
			});
			if (!(await retrySleep(delayMs, opts.signal))) break;
			step = await streamOnce();
		}
		const assistantMsg = step.message;

		finalMessage = assistantMsg;
		opts.messages.push(assistantMsg);
		added.push(assistantMsg);
		opts.onEvent({ type: "assistant_message", sessionId: opts.sessionId, message: assistantMsg });

		if (opts.transport.isContextOverflow(assistantMsg, model)) {
			overflow = true;
			break;
		}
		await opts.onMessageCommitted?.(assistantMsg);

		if (opts.signal.aborted || assistantMsg.stopReason !== "tool_use") {
			// 收尾投递：插话可能比模型的最后一步来得晚（没有工具就再也没机会排空）。
			// 不在这里落账并继续，`submit(…, "steer")` 承诺的“已投递”就变成永远送不到的消息。
			const trailing = opts.drainSteer();
			for (const steer of trailing) {
				opts.messages.push(steer);
				added.push(steer);
				await opts.onMessageCommitted?.(steer);
			}
			// 只为“新到的插话”再跑一步；没有新插话、已中止或到步数上限就照常收尾。
			if (trailing.length > 0 && !opts.signal.aborted) continue;
			break;
		}

		const toolCalls = assistantMsg.content.filter(
			(b): b is Extract<typeof b, { type: "tool_call" }> => b.type === "tool_call",
		);
		if (toolCalls.length === 0) break;

		// 只读批次可并行：判据走 `isReadOnlyTool()`（能力声明优先，外部工具才看 readOnly）。
		const allReadOnly = toolCalls.every((tc) => {
			const def = opts.tools.get(tc.name);
			return def ? isReadOnlyTool(def) : false;
		});

		const runOne = async (tc: (typeof toolCalls)[number]): Promise<CoreToolResultMessage> => {
			opts.onEvent({
				type: "tool_exec_start",
				sessionId: opts.sessionId,
				callId: tc.callId,
				name: tc.name,
				args: tc.args,
			});
			const veto = opts.ctx
				? await opts.ctx.bail("tool:before_exec", {
						sessionId: opts.sessionId,
						toolName: tc.name,
						args: tc.args,
					})
				: undefined;
			const result = veto
				? {
						content: [{ type: "text" as const, text: veto.reason }],
						isError: true,
					}
				: await opts.tools.execute(
						{
							name: tc.name,
							callId: tc.callId,
							args: tc.args,
							sessionId: opts.sessionId,
							signal: opts.signal,
						},
						opts.transport,
					);
			opts.onEvent({
				type: "tool_exec_end",
				sessionId: opts.sessionId,
				callId: tc.callId,
				name: tc.name,
				result,
			});
			return {
				role: "tool_result",
				callId: tc.callId,
				toolName: tc.name,
				content: result.content,
				isError: Boolean(result.isError),
				timestamp: Date.now(),
			};
		};

		let toolResults: CoreToolResultMessage[];
		if (allReadOnly && toolCalls.length > 1) {
			toolResults = await Promise.all(toolCalls.map(runOne));
		} else {
			toolResults = [];
			for (const tc of toolCalls) {
				if (opts.signal.aborted) break;
				toolResults.push(await runOne(tc));
			}
		}

		for (const tr of toolResults) {
			opts.messages.push(tr);
			added.push(tr);
			await opts.onMessageCommitted?.(tr);
		}

		const steers = opts.drainSteer();
		for (const steer of steers) {
			opts.messages.push(steer);
			added.push(steer);
			await opts.onMessageCommitted?.(steer);
		}

		if (steps >= maxSteps) {
			maxStepsReached = true;
		}
	}

	const aborted = opts.signal.aborted || finalMessage?.stopReason === "aborted";
	opts.onEvent({
		type: "turn_end",
		sessionId: opts.sessionId,
		...(finalMessage ? { finalMessage } : {}),
		steps,
		aborted,
		overflow,
		maxStepsReached,
	});

	return {
		addedMessages: added,
		...(finalMessage ? { finalMessage } : {}),
		steps,
		aborted,
		overflow,
		maxStepsReached,
	};
}
