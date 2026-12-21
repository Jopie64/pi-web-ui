/**
 * 通用引擎会话的只读工具查询：工具详情 / 工具提示词 / 压缩消息回放。
 *
 * 为什么单列一个邻居文件：这些方法只做「查工具 → 发一帧」的投影，
 * 不碰对话或轮次的运行态；工具来源与发送端由 `ToolIntrospectionHost` 提供。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ServerMessage, UiMessage } from "../../shared/protocol.js";
import { TERMINAL_TOOL_NAMES } from "../../shared/tool-catalog.js";
import { CONVERSATION_TOOL_NAME, makeSubagentTools, type SubagentToolHost } from "../subagents.js";
import { unsupportedToolInfo } from "../tool-info.js";
import type { UniversalConversation } from "./universal-types.js";

export interface ToolIntrospectionHost {
	subagentHost(): SubagentToolHost;
	terminalTools(): ToolDefinition[];
	activeConversation(): UniversalConversation;
	activeConversationId(): string;
	conversation(id: string): UniversalConversation | undefined;
	send(message: ServerMessage): void;
}

export function sendToolInfo(host: ToolIntrospectionHost, name: string): void {
	if (name === CONVERSATION_TOOL_NAME) {
		const tools = makeSubagentTools(host.subagentHost());
		const target = tools.find((t) => t.name === name) ?? tools[0];
		if (target) {
			host.send({
				type: "tool_info",
				name: target.name,
				found: true,
				description: target.description,
				promptSnippet: (target as any).promptSnippet,
				parameters: target.parameters as Record<string, unknown>,
			});
			return;
		}
	}

	if ((TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) {
		const tools = host.terminalTools();
		const target = tools.find((t) => t.name === name);
		if (target) {
			host.send({
				type: "tool_info",
				name: target.name,
				found: true,
				label: (target as any).label,
				description: target.description,
				promptSnippet: (target as any).promptSnippet,
				promptGuidelines: (target as any).promptGuidelines,
				parameters: target.parameters as Record<string, unknown>,
			});
			return;
		}
	}

	host.send({ type: "tool_info", ...unsupportedToolInfo(name) });
}

export function sendToolPrompt(host: ToolIntrospectionHost, name: string): void {
	let targetTool: ToolDefinition | undefined;
	if (name === CONVERSATION_TOOL_NAME) {
		const tools = makeSubagentTools(host.subagentHost());
		targetTool = tools.find((t) => t.name === name) ?? tools[0];
	} else if ((TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) {
		const tools = host.terminalTools();
		targetTool = tools.find((t) => t.name === name);
	}

	if (targetTool) {
		host.send({
			type: "tool_prompt",
			name,
			found: true,
			defaultDescription: targetTool.description,
			defaultPromptSnippet: (targetTool as any).promptSnippet,
			defaultPromptGuidelines: (targetTool as any).promptGuidelines,
		});
		return;
	}

	host.send({
		type: "tool_prompt",
		name,
		found: false,
		unsupported: true,
	});
}

export function sendCompactedMessages(
	host: ToolIntrospectionHost,
	compactionMessageId: string,
	conversationId?: string,
): void {
	const conv = conversationId ? host.conversation(conversationId) : host.activeConversation();
	const msg = conv?.messages.find((m) => m.id === compactionMessageId);
	const compacted = (msg?.details as { compactedMessages?: UiMessage[] } | undefined)?.compactedMessages ?? [];
	host.send({
		type: "compacted_messages_result",
		compactionMessageId,
		conversationId: conv?.id ?? host.activeConversationId(),
		messages: compacted,
	});
}
