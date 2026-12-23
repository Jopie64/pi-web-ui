import type { InlineExtension } from "@earendil-works/pi-coding-agent";

type ContentBlock = { type?: unknown; id?: unknown; name?: unknown; text?: unknown };
type ContextMessage = {
	role?: unknown;
	content?: unknown;
	toolCallId?: unknown;
	stopReason?: unknown;
	timestamp?: unknown;
};

function isUnavailableToolCall(block: unknown, activeSet: ReadonlySet<string>): block is ContentBlock {
	if (!block || typeof block !== "object") return false;
	const b = block as ContentBlock;
	return b.type === "toolCall" && typeof b.name === "string" && !activeSet.has(b.name);
}

/**
 * 清理历史消息中「本会话未激活/未授权」的工具调用及其 toolResult：
 * 当模型幻觉调用了当前活跃集以外的工具时，内核虽会回 `Tool xxx not found`，
 * 但下一轮若带着未在 `tools` 声明的 `toolCall`/`toolResult` 发给上游模型 API，
 * 不少模型与网关会直接返回 400（例如 `(The model asked for a tool this session doesn't have.)`）
 * 导致整轮对话中断。这里在请求前把不可用的 `toolCall` 折叠为纯文本提示并移除对应 `toolResult`，
 * 让模型自动跳过不可用工具并继续回复。
 */
export function sanitizeUnavailableToolCalls<T extends ContextMessage>(
	messages: readonly T[],
	activeToolNames: readonly string[],
): T[] | undefined {
	const activeSet = new Set(activeToolNames);
	let hasUnavailable = false;
	for (const msg of messages) {
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		if (msg.content.some((block) => isUnavailableToolCall(block, activeSet))) {
			hasUnavailable = true;
			break;
		}
	}
	if (!hasUnavailable) return undefined;

	const skippedIds = new Set<string>();
	const out: T[] = [];
	let trailingSkippedNames: string[] = [];

	for (const msg of messages) {
		if (msg?.role === "assistant" && Array.isArray(msg.content)) {
			const skippedNames: string[] = [];
			const kept: unknown[] = [];
			for (const block of msg.content) {
				if (isUnavailableToolCall(block, activeSet)) {
					if (typeof block.id === "string" && block.id) skippedIds.add(block.id);
					if (typeof block.name === "string" && !skippedNames.includes(block.name)) {
						skippedNames.push(block.name);
					}
					continue;
				}
				kept.push(block);
			}
			if (skippedNames.length === 0) {
				out.push(msg);
				trailingSkippedNames = [];
				continue;
			}
			const hasVisibleOrTool = kept.some((b) => {
				if (!b || typeof b !== "object") return false;
				const t = (b as ContentBlock).type;
				return t === "text" || t === "toolCall";
			});
			if (!hasVisibleOrTool) {
				kept.push({
					type: "text",
					text: `[Skipped unavailable tool call: ${skippedNames.join(", ")}]`,
				});
			}
			const hasRemainingToolCall = kept.some(
				(b) => b && typeof b === "object" && (b as ContentBlock).type === "toolCall",
			);
			const nextAssistant: T = {
				...msg,
				content: kept,
				...(!hasRemainingToolCall && msg.stopReason === "toolUse" ? { stopReason: "stop" } : {}),
			};
			out.push(nextAssistant);
			trailingSkippedNames = skippedNames;
			continue;
		}

		if (msg?.role === "toolResult" && typeof msg.toolCallId === "string" && skippedIds.has(msg.toolCallId)) {
			continue;
		}

		out.push(msg);
		if (msg?.role === "user") trailingSkippedNames = [];
	}

	if (out.length > 0 && out[out.length - 1]?.role === "assistant" && trailingSkippedNames.length > 0) {
		out.push({
			role: "user",
			content: [
				{
					type: "text",
					text: `Note: the requested tool(s) (${trailingSkippedNames.join(", ")}) are not available in this session and were skipped. Please continue and reply directly without using those tools.`,
				},
			],
			timestamp: Date.now(),
		} as T);
	}

	return out;
}

export function createSanitizeUnavailableToolsExtension(): InlineExtension {
	return {
		name: "keel-sanitize-unavailable-tools",
		hidden: true,
		factory: (pi) => {
			pi.on("context", (event) => {
				const next = sanitizeUnavailableToolCalls(event.messages, pi.getActiveTools());
				return next ? { messages: next } : undefined;
			});
		},
	};
}
