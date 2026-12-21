/**
 * 对话删除与收尾：删单条 / 删整个项目、关闭对话（含子代理与驱动）。
 * 从 universal-session.ts 拆出；会话表与运行态仍归 UniversalSession（端口 ConversationRemovalHost）。
 */
import type { ServerMessage } from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { PlanStore } from "../core/runtime/domains/goals/plan-store.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";

export interface ConversationRemovalHost {
	cwd(): string;
	activeConversationId(): string;
	conversations(): Map<string, UniversalConversation>;
	activeTurns(): Map<string, unknown>;
	conversationDrivers(): Map<string, BaseAgentDriver>;
	driver(): BaseAgentDriver;
	sessionCwdById(): Map<string, string>;
	sessionDrafts(): Map<string, unknown>;
	store(): UniversalSessionStore;
	planStore(): PlanStore;
	uiBridge(): { release(id: string): void };
	askWaiter(): { cancelConversation(id: string, reason: string): void };
	activateConversation(conv: UniversalConversation): void;
	createEmptyConversation(title: string, persisted: boolean): UniversalConversation;
	newChat(): Promise<unknown>;
	stopSubagent(id: string): Promise<void>;
	abortConversation(id: string): Promise<unknown>;
	emitConversations(): void;
	flushSnapshot(): void;
	pushSessionsForCwd(cwd: string): Promise<void>;
	refreshSessions(): Promise<void>;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
}

export async function deleteUniversalSession(host: ConversationRemovalHost, path: string): Promise<void> {
	const targetId = path.trim() || host.activeConversationId();
	const knownCwd =
		host.sessionCwdById().get(targetId) ??
		host.conversations().get(targetId)?.cwd ??
		(host.conversations().has(targetId) ? host.cwd() : host.store().findConversationById(targetId)?.cwd) ??
		host.cwd();
	if (host.conversations().has(targetId)) {
		await dismissUniversalConversation(host, targetId, true, true);
	}
	await host.store().deleteConversation(knownCwd, targetId);
	host.planStore().setPlan(targetId, [], null, targetId, null);
	host.flushSnapshot();
	if (normalizePathKey(knownCwd) !== normalizePathKey(host.cwd())) {
		void host.pushSessionsForCwd(knownCwd);
	} else {
		void host.refreshSessions();
	}
}

export async function deleteUniversalProjectSessions(host: ConversationRemovalHost, projectCwd: string): Promise<void> {
	const targetKey = normalizePathKey(projectCwd);
	const protectedIds = new Set<string>();
	let activeRemoved = false;

	for (const conv of Array.from(host.conversations().values())) {
		const convKey = normalizePathKey(conv.cwd ?? host.cwd());
		if (convKey !== targetKey) continue;
		const isRunning = Boolean(host.activeTurns().has(conv.id) || conv.subagentStreaming);
		if (isRunning) {
			protectedIds.add(conv.id);
			continue;
		}
		const driver = host.conversationDrivers().get(conv.id);
		if (driver && driver !== host.driver()) {
			try {
				void driver.dispose();
			} catch {}
		}
		host.conversationDrivers().delete(conv.id);
		host.conversations().delete(conv.id);
		host.uiBridge().release(conv.id);
		host.sessionDrafts().delete(conv.id);
		host.sessionCwdById().delete(conv.id);
		if (host.activeConversationId() === conv.id) activeRemoved = true;
	}

	if (activeRemoved) {
		const remaining = Array.from(host.conversations().values()).filter(
			(c) => normalizePathKey(c.cwd ?? host.cwd()) === normalizePathKey(host.cwd()) && !c.isSubagent,
		);
		if (remaining.length > 0) {
			host.activateConversation(remaining[0]);
		} else {
			host.activateConversation(host.createEmptyConversation("新对话", false));
		}
	}

	let deletedCount = 0;
	for (const conv of host.store().listConversations(projectCwd)) {
		if (protectedIds.has(conv.id)) continue;
		await host.store().deleteConversation(projectCwd, conv.id);
		host.sessionCwdById().delete(conv.id);
		deletedCount++;
	}

	if (normalizePathKey(projectCwd) === normalizePathKey(host.cwd())) {
		host.emitConversations();
		host.flushSnapshot();
		await host.refreshSessions();
	} else {
		await host.pushSessionsForCwd(projectCwd);
	}

	if (protectedIds.size > 0) {
		host.notice(
			"warning",
			`已删除 ${deletedCount} 条对话记录，另有 ${protectedIds.size} 条正在后台运行的对话未删除`,
			`Deleted ${deletedCount} transcript(s); ${protectedIds.size} running in background were kept`,
		);
	} else if (deletedCount > 0) {
		host.notice("info", `已删除 ${deletedCount} 条对话记录`, `Deleted ${deletedCount} transcript(s)`);
	}
}

export async function dismissUniversalConversation(
	host: ConversationRemovalHost,
	id: string,
	withFinishedSubagents = false,
	force = false,
): Promise<void> {
	const conv = host.conversations().get(id);
	if (!conv) return;

	if (withFinishedSubagents) {
		const kids = Array.from(host.conversations().values()).filter(
			(c) => c.isSubagent && c.subagentParentId === id && !c.subagentStreaming,
		);
		for (const kid of kids) {
			await dismissUniversalConversation(host, kid.id, false, force);
		}
	}

	if (conv.isSubagent && conv.subagentStreaming) {
		await host.stopSubagent(id);
	}
	if (host.activeTurns().has(id)) await host.abortConversation(id);
	host.askWaiter().cancelConversation(id, "Conversation dismissed");
	const driver = host.conversationDrivers().get(id);
	if (driver && driver !== host.driver()) {
		try {
			void driver.dispose();
		} catch {}
	}
	host.conversationDrivers().delete(id);
	host.conversations().delete(id);
	// 对话没了，插件命令 / 扩展写的桌面部到此为止（条目只有这一个回收时机）。
	host.uiBridge().release(id);
	host.sessionDrafts().delete(id);

	if (host.activeConversationId() === id) {
		const curKey = normalizePathKey(host.cwd());
		const curConvs = Array.from(host.conversations().values()).filter(
			(c) => normalizePathKey(c.cwd ?? host.cwd()) === curKey,
		);
		const nonSubagents = curConvs.filter((c) => !c.isSubagent);
		if (nonSubagents.length > 0) {
			host.activateConversation(nonSubagents[0]);
		} else if (curConvs.length > 0) {
			host.activateConversation(curConvs[0]);
		} else {
			await host.newChat();
			return;
		}
	}
	host.emitConversations();
	host.flushSnapshot();
	void host.refreshSessions();
}

export async function dismissUniversalFinishedSubagents(
	host: ConversationRemovalHost,
	parentId?: string,
): Promise<void> {
	const targets = Array.from(host.conversations().values()).filter(
		(c) => c.isSubagent && !c.subagentStreaming && (!parentId || c.subagentParentId === parentId),
	);
	for (const t of targets) {
		await dismissUniversalConversation(host, t.id, false, true);
	}
}
