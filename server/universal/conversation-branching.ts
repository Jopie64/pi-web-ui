import { buildRebuiltContext } from "./turn-plan.js";
/**
 * 对话分支：回滚到某条消息、持久化、分叉与就地编辑重发。
 * 从 universal-session.ts 拆出；会话表与运行态仍归 UniversalSession（端口 ConversationBranchingHost）。
 */
import type { PromptAttachment, ServerMessage } from "../../shared/protocol.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalSessionStore } from "./session-store.js";
import { rollbackUniversalSession, type TranscriptEditHost } from "./transcript-edits.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";
import type { UniversalConversation } from "./universal-types.js";

export interface ConversationBranchingHost {
	activeConversation(): UniversalConversation;
	activeConversationId(): string;
	setActiveConversationId(id: string): void;
	activeTurns(): Map<string, ActiveUniversalTurn>;
	conversationDriver(conv: UniversalConversation): BaseAgentDriver;
	conversations(): Map<string, UniversalConversation>;
	createEmptyConversation(title: string, persisted: boolean): UniversalConversation;
	cwd(): string;
	emitConversations(): void;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	flushSnapshot(): void;
	isStreaming(): boolean;
	prompt(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		targetConv?: UniversalConversation,
		rebuiltContext?: string,
		clientId?: string,
	): Promise<void>;
	refreshSessions(): Promise<void>;
	resolveConversationAcrossProjects(id: string): { conv?: UniversalConversation; cwd?: string };
	settleTranscript(conv: UniversalConversation, resetDriver: boolean): Promise<void>;
	store(): UniversalSessionStore;
	transcriptEditHost(): TranscriptEditHost;
}

export async function rollbackUniversalConversation(
	host: ConversationBranchingHost,
	messageId: string,
	conversationId?: string,
	_restoreWorkspace?: boolean,
): Promise<void> {
	await rollbackUniversalSession(host.transcriptEditHost(), messageId, conversationId);
}

export async function persistUniversalConversation(host: ConversationBranchingHost, id: string): Promise<void> {
	const conv = host.conversations().get(id) ?? (host.activeConversationId() === id ? host.activeConversation() : null);
	if (!conv) {
		host.notice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
		return;
	}
	if (!conv.isEphemeral) {
		host.notice(
			"info",
			`对话「${conv.title}」已是持久化对话，无需固化`,
			`Conversation "${conv.title}" is already persistent`,
		);
		return;
	}
	conv.isEphemeral = false;
	await host.settleTranscript(conv, false);
	host.notice("info", `临时对话「${conv.title}」已转为正式对话`, `Ephemeral conversation "${conv.title}" persisted`);
}

export async function forkUniversalSession(
	host: ConversationBranchingHost,
	messageId: string,
	position: "before" | "at" = "before",
	targetConvId?: string,
): Promise<void> {
	let targetConv = targetConvId ? host.resolveConversationAcrossProjects(targetConvId).conv : undefined;
	if (!targetConv) {
		targetConv = host.activeConversation();
	}

	const idx = targetConv.messages.findIndex((m) => m.id === messageId);
	if (idx < 0) {
		host.notice("error", "找不到指定的消息节点（可能不在当前分支）", "Message node to fork from not found");
		host.flushSnapshot();
		return;
	}

	const count = position === "at" ? idx + 1 : idx;
	const forkedMessages = structuredClone(targetConv.messages.slice(0, count));
	const forkedConv = host.createEmptyConversation(`${targetConv.title} (分支)`, Boolean(targetConv.isEphemeral));
	forkedConv.cwd = targetConv.cwd ?? host.cwd();
	forkedConv.messages = forkedMessages;
	if (forkedMessages.length > 0) {
		forkedConv.updatedAt = Date.now();
	}

	const sourceDriver = host.conversationDriver(targetConv);
	const isTailFork = count === targetConv.messages.length;
	if (isTailFork && targetConv.driverSessionId && typeof sourceDriver.forkSession === "function") {
		try {
			const forkedSid = await sourceDriver.forkSession(targetConv.driverSessionId);
			if (forkedSid) {
				forkedConv.driverSessionId = forkedSid;
			}
		} catch {}
	}
	if (!forkedConv.driverSessionId && forkedMessages.length > 0) {
		forkedConv.pendingContextRebuild = true;
	}

	host.conversations().set(forkedConv.id, forkedConv);
	host.setActiveConversationId(forkedConv.id);
	await host.settleTranscript(forkedConv, false);
	host.notice("info", "已从指定消息分叉新会话", "Forked new session from message");
}

export async function editUniversalMessage(
	host: ConversationBranchingHost,
	messageId: string,
	text: string,
	attachments?: PromptAttachment[],
	conversationId?: string,
): Promise<void> {
	const conv =
		(conversationId ? host.resolveConversationAcrossProjects(conversationId).conv : undefined) ??
		host.activeConversation();
	if (host.activeTurns().has(conv.id)) {
		host.notice("warning", "当前轮次正在生成中，请等待完成或点击停止", "Generation in progress, please wait or abort");
		return;
	}

	const trimmed = text.trim();
	const hasAttachments = Boolean(attachments && attachments.length > 0);
	if (!trimmed && !hasAttachments) {
		host.notice("warning", "编辑内容为空，已取消", "Edited content is empty — cancelled");
		host.flushSnapshot();
		return;
	}

	const idx = conv.messages.findIndex((m) => m.id === messageId);
	if (idx < 0) {
		host.notice("warning", "找不到要编辑的消息", "Message to edit not found");
		host.flushSnapshot();
		return;
	}

	let cutIdx = idx;
	while (
		cutIdx > 0 &&
		conv.messages[cutIdx - 1]?.role === "custom" &&
		(conv.messages[cutIdx - 1] as { customType?: string })?.customType === "file"
	) {
		cutIdx--;
	}
	conv.messages.splice(cutIdx);
	conv.driverSessionId = undefined;
	conv.pendingContextRebuild = false;
	const context = buildRebuiltContext(conv.messages);
	conv.updatedAt = Date.now();
	const activeTurn = host.activeTurns().get(conv.id);
	if (activeTurn) {
		activeTurn.steeringQueue.length = 0;
		activeTurn.followUpQueue.length = 0;
	}
	if (!conv.isEphemeral) {
		await host.store().saveConversation(conv.cwd ?? host.cwd(), conv);
	}
	host.emitConversations();
	if (conv.messages.length > 0) host.flushSnapshot();
	void host.refreshSessions();

	await host.prompt(text, attachments, undefined, conv, context);
}
