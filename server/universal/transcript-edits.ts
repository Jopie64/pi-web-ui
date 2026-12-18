/**
 * 改写本地转录的两个入口：删一条消息（`deleteMessage`）、回滚到某条之前（`rollbackSession`）。
 *
 * 为什么单列一个邻居文件：通用引擎没有条目树，**任何一次改写转录**都要兑现同一条不变量——
 * 清掉驱动会话并置 `pendingContextRebuild`，下一轮按剩下的消息重建上下文；而「删哪几条」
 * （与 pi 侧 `messageDeletionTargets` 同语义）也只该有一份实现。规则与编排住这里，
 * 对话表与引擎会话状态仍归 `UniversalSession`（端口 `TranscriptEditHost`）。
 */
import type { UiMessage, UiToolCallBlock } from "../../shared/protocol.js";
import type { UniversalConversation } from "./universal-types.js";

export interface TranscriptEditHost {
	/** 当前对话；没有时与宿主一样随手补一条空的。 */
	activeConversation(): UniversalConversation;
	findConversation(conversationId: string): UniversalConversation | undefined;
	hasActiveTurn(conversationId: string): boolean;
	abortConversation(conversationId: string): Promise<void>;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	flushSnapshot(): void;
	/**
	 * 改写后的统一收尾：落盘 → 通知前端 → 刷新历史。
	 * `resetDriver` = 本地转录已不能代表引擎上下文，下一轮必须按剩下的消息重建。
	 */
	settleTranscript(conv: UniversalConversation, resetDriver: boolean): Promise<void>;
}

/**
 * 删除一条消息要连带摘掉的本地消息 id（含目标本身）。
 *
 * 与 pi 的条目树（`domains/turns/entries.ts: messageDeletionTargets`）同一语义，输入换成通用引擎的
 * 扁平 `messages`：删用户消息带上它紧邻的附件卡（`customType: "file"` 的 `custom` 行，前后都认，
 * 与 `question-attachments.ts` 的读取口径一致），删助手消息带上它工具调用留下的 `toolResult`。
 * 拒绝时的文案与 pi 路径逐字一致。
 */
export function messageDeletionTargetsIn(messages: readonly UiMessage[], messageId: string): string[] {
	const index = messages.findIndex((message) => message.id === messageId);
	const target = messages[index];
	if (!target) throw new Error("Message not found");
	const role = target.role;
	if (role !== "user" && role !== "assistant") throw new Error("Message is no longer available for deletion");
	const isAside = (message: UiMessage | undefined): boolean =>
		message?.role === "custom" && message.customType === "file";
	const ids = new Set<string>([target.id]);
	if (role === "user") {
		for (let i = index - 1; i >= 0 && isAside(messages[i]); i--) ids.add(messages[i]!.id);
		for (let i = index + 1; i < messages.length && isAside(messages[i]); i++) ids.add(messages[i]!.id);
	} else {
		const callIds = new Set<string>();
		for (const block of target.content) {
			if (block.type !== "toolCall") continue;
			const id = (block as UiToolCallBlock).id;
			if (typeof id === "string" && id) callIds.add(id);
		}
		for (const message of messages.slice(index + 1)) {
			if (message.role !== "toolResult") continue;
			const toolCallId = message.toolCallId;
			if (toolCallId && callIds.has(toolCallId)) ids.add(message.id);
		}
	}
	return [...ids];
}

/** 删一条消息：生成中拒绝、找不到拒绝，其余按 `messageDeletionTargetsIn` 摘干净再重建上下文。 */
export async function deleteUniversalMessage(
	host: TranscriptEditHost,
	messageId: string,
	conversationId?: string,
): Promise<void> {
	const conv = conversationId ? host.findConversation(conversationId) : host.activeConversation();
	const reject = (reason: string): void => {
		host.notice("error", `删除消息失败：${reason}`, `Failed to delete message: ${reason}`);
		host.flushSnapshot();
	};
	if (!conv) return reject("Conversation is no longer available");
	if (host.hasActiveTurn(conv.id)) return reject("Stop generation before deleting a message");
	let ids: string[];
	try {
		ids = messageDeletionTargetsIn(conv.messages, messageId);
	} catch (error) {
		return reject((error as Error).message);
	}
	const drop = new Set(ids);
	conv.messages = conv.messages.filter((message) => !drop.has(message.id));
	await host.settleTranscript(conv, true);
}

/** 回滚到某条消息之前：生成中先停，截断后同样走上下文重建。 */
export async function rollbackUniversalSession(
	host: TranscriptEditHost,
	messageId: string,
	conversationId?: string,
): Promise<void> {
	const targetConv = (conversationId ? host.findConversation(conversationId) : undefined) ?? host.activeConversation();
	if (host.hasActiveTurn(targetConv.id)) await host.abortConversation(targetConv.id);
	const idx = targetConv.messages.findIndex((message) => message.id === messageId);
	if (idx < 0) {
		host.notice("error", "找不到指定的回滚目标消息", "Rollback target message not found");
		host.flushSnapshot();
		return;
	}
	targetConv.messages = targetConv.messages.slice(0, idx);
	await host.settleTranscript(targetConv, true);
	host.notice("info", "已回滚到指定历史位置", "Rolled back to message");
}
