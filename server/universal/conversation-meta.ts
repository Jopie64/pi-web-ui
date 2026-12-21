/**
 * 对话元信息：重命名、置顶与草稿保存。
 * 从 universal-session.ts 拆出；会话表、存储与草稿表仍归 UniversalSession（端口 ConversationMetaHost）。
 */
import type { ComposerDraftValue } from "../../shared/composer-draft.js";
import type { QueuedPromptAttachment } from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import type { ClientStateStore } from "../client-state.js";
import { normalizeDraftAttachments } from "../core/runtime/composer-drafts.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";

export interface ConversationMetaHost {
	cwd(): string;
	activeConversationId(): string;
	activeConversation(): UniversalConversation;
	resolveConversationAcrossProjects(id: string): { conv?: UniversalConversation; cwd?: string };
	store(): UniversalSessionStore;
	stateStore(): ClientStateStore | undefined;
	emitConversations(): void;
	flushSnapshot(): void;
	pushSessionsForCwd(cwd: string): Promise<void>;
	refreshSessions(): Promise<void>;
	sessionDrafts(): Map<string, ComposerDraftValue>;
}

export async function renameUniversalConversation(host: ConversationMetaHost, id: string, name: string): Promise<void> {
	const trimmed = (name ?? "").trim();
	if (!trimmed) return;
	const { conv, cwd: targetCwd } = host.resolveConversationAcrossProjects(id);
	if (conv) {
		const convCwd = conv.cwd ?? targetCwd ?? host.cwd();
		conv.cwd = convCwd;
		conv.title = trimmed;
		conv.updatedAt = Date.now();
		if (!conv.isEphemeral) {
			await host.store().saveConversation(convCwd, conv);
		}
		if (host.stateStore()) {
			host.stateStore()?.saveSessionTitle(convCwd, id, trimmed);
		}
		host.emitConversations();
		host.flushSnapshot();
		if (normalizePathKey(convCwd) !== normalizePathKey(host.cwd())) {
			void host.pushSessionsForCwd(convCwd);
		} else {
			void host.refreshSessions();
		}
	}
}

export async function renameUniversalSession(host: ConversationMetaHost, path: string, name: string): Promise<void> {
	const trimmed = (name ?? "").trim();
	if (!trimmed) return;
	const id = path.trim() || host.activeConversationId();
	const resolved = host.resolveConversationAcrossProjects(id);
	const conv = resolved.conv ?? (host.activeConversationId() === id ? host.activeConversation() : null);
	if (conv) {
		const convCwd = conv.cwd ?? resolved.cwd ?? host.cwd();
		conv.cwd = convCwd;
		conv.title = trimmed;
		conv.updatedAt = Date.now();
		if (!conv.isEphemeral) {
			await host.store().saveConversation(convCwd, conv);
		}
		if (host.stateStore()) {
			host.stateStore()?.saveSessionTitle(convCwd, conv.id, trimmed);
		}
		host.emitConversations();
		host.flushSnapshot();
		if (normalizePathKey(convCwd) !== normalizePathKey(host.cwd())) {
			void host.pushSessionsForCwd(convCwd);
		} else {
			void host.refreshSessions();
		}
	}
}

export async function pinUniversalSession(host: ConversationMetaHost, path: string, pinned: boolean): Promise<void> {
	const targetId = path.trim() || host.activeConversationId();
	await setUniversalConversationPinned(host, targetId, pinned);
}

export async function setUniversalConversationPinned(
	host: ConversationMetaHost,
	id: string,
	pinned: boolean,
): Promise<void> {
	const { conv, cwd: targetCwd } = host.resolveConversationAcrossProjects(id);
	if (conv) {
		const convCwd = conv.cwd ?? targetCwd ?? host.cwd();
		conv.cwd = convCwd;
		conv.pinned = pinned;
		if (!conv.isEphemeral) {
			await host.store().pinConversation(convCwd, id, pinned);
		}
		if (host.stateStore()) {
			host.stateStore()?.setSessionPinned(convCwd, id, pinned);
		}
		host.emitConversations();
		host.flushSnapshot();
		if (normalizePathKey(convCwd) !== normalizePathKey(host.cwd())) {
			void host.pushSessionsForCwd(convCwd);
		} else {
			void host.refreshSessions();
		}
	}
}

export function saveUniversalDraft(
	host: ConversationMetaHost,
	sessionId: string,
	text: string,
	ts: number,
	attachments?: QueuedPromptAttachment[],
): void {
	const refs = normalizeDraftAttachments(attachments);
	if (!text && refs.length === 0) {
		host.sessionDrafts().delete(sessionId);
	} else {
		host.sessionDrafts().set(sessionId, { text, attachments: refs, ts: ts || Date.now() });
	}
}
