/**
 * 跨端交互辅助（问答定位 / 待答问卷汇总）。
 *
 * 历史文件：它曾经还承载「会话过户」（把 Conversation 从来源运行态迁到目标运行态）。
 * 现在多端共享模型下**不再迁移对话所有权**：任何端通过共享视图附着到宿主对话读写，
 * 「过户」已退化为一次轻量的控制权交接（见 `shared-conversation.ts` 的 `handoff`）。
 */
import type { ServerMessage } from "../../../../shared/protocol.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { AskUserWaiter } from "../domains/interactions/questions.js";

export interface TakeoverDeps {
	runtimes: Map<string, ClientRuntime>;
	sendNotice: (clientId: string, notice: ServerMessage) => void;
	askWaiters?: Map<string, AskUserWaiter>;
	/** 把目标端附着到别处托管的对话上（共享可写视图；不迁移对话）；缺省 = 不支持。 */
	attachShared?: (targetId: string, ownerId: string, convId: string) => boolean;
}

export function peekElsewhereQuestion(deps: TakeoverDeps, targetId: string, ownerId: string, convId: string): void {
	const source = deps.runtimes.get(ownerId);
	const target = deps.runtimes.get(targetId);
	if (!source || !target) return;
	const waiter = deps.askWaiters?.get(ownerId);
	const q = waiter?.pendingForSnapshot(convId)[0];
	if (!q) {
		deps.sendNotice(targetId, {
			type: "notice",
			level: "warning",
			text: "那张问卷已不在（对方刚回答/取消或对话已结束）",
			textEn: "That question is gone (just answered/cancelled there, or the run ended).",
		});
		return;
	}
	target.options.transport.send({
		type: "elsewhere_question",
		owner: ownerId,
		convId,
		id: q.id,
		questions: q.questions,
		...(source.registry.get(convId)?.meta.title ? { conversationTitle: source.registry.get(convId)!.meta.title } : {}),
	});
}

export async function navigateQuestion(deps: TakeoverDeps, targetId: string, id: string): Promise<void> {
	const target = deps.runtimes.get(targetId);
	if (!target) return;
	const localWaiter = deps.askWaiters?.get(targetId);
	const localQ = localWaiter?.list().find((q) => q.id === id);
	if (localQ && target.registry.has(localQ.conversationId)) {
		target.registry.activate(localQ.conversationId);
		target.pushConversations();
		target.publisher.flush({ forceFull: true });
		return;
	}
	for (const [ownerId, waiter] of deps.askWaiters ?? []) {
		if (ownerId === targetId) continue;
		const found = waiter.list().find((q) => q.id === id);
		if (!found) continue;
		const source = deps.runtimes.get(ownerId);
		const conv = source?.registry.get(found.conversationId);
		if (conv) {
			const rootId = conv.meta.parentId ?? conv.id;
			// 共享视图：任何端都能附着（不要求与观众同项目），输入仍走宿主对话的同一把活跃运行 / 输入控制锁。
			if (deps.attachShared?.(targetId, ownerId, rootId)) {
				deps.sendNotice(targetId, {
					type: "notice",
					level: "info",
					text: "已打开对话共享视图（对话仍在原持有方，可直接继续聊）。",
					textEn: "Opened the shared conversation view (the conversation stays with its owner; keep chatting here).",
				});
				return;
			}
		}
	}
	deps.sendNotice(targetId, {
		type: "notice",
		level: "warning",
		text: "问卷已结束，无法定位来源",
		textEn: "The question has ended; its source is no longer available.",
	});
}

export function answerElsewhereQuestion(
	deps: TakeoverDeps,
	targetId: string,
	ownerId: string,
	id: string,
	answers: { id: string; selected: string[]; custom?: string }[],
	cancelled?: boolean,
	cancelReason?: string,
): void {
	const target = deps.runtimes.get(targetId);
	if (!target) return;
	let ok = false;
	const sourceWaiter = ownerId ? deps.askWaiters?.get(ownerId) : undefined;
	if (sourceWaiter?.answer(id, answers, cancelled, cancelReason)) {
		ok = true;
	} else if (deps.askWaiters) {
		for (const [oid, waiter] of deps.askWaiters) {
			if (oid !== ownerId && waiter.answer(id, answers, cancelled, cancelReason)) {
				ok = true;
				break;
			}
		}
	}
	if (!ok) {
		deps.sendNotice(targetId, {
			type: "notice",
			level: "warning",
			text: "那张问卷已不在（对方刚回答/取消或对话已结束），你的回答没有送出",
			textEn:
				"That question is gone (just answered/cancelled there, or the run ended) — your answer was not delivered.",
		});
		target.pushConversations();
	}
}

export function resolveGlobalQuestion(
	askWaiters: ReadonlyMap<string, AskUserWaiter>,
	id: string,
	answers: { id: string; selected: string[]; custom?: string }[],
	cancelled?: boolean,
	cancelReason?: string,
	owner?: string,
): boolean {
	if (owner) {
		return askWaiters.get(owner)?.answer(id, answers, cancelled, cancelReason) ?? false;
	}
	for (const waiter of askWaiters.values()) {
		if (waiter.answer(id, answers, cancelled, cancelReason)) return true;
	}
	return false;
}

export function collectQueuedQuestions(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	askWaiters: ReadonlyMap<string, AskUserWaiter>,
	forClientId: string,
): import("../../../../shared/protocol.js").UiQueuedQuestion[] {
	const current = runtimes.get(forClientId);
	if (!current) return [];
	const list: import("../../../../shared/protocol.js").UiQueuedQuestion[] = [];
	for (const [ownerId, waiter] of askWaiters) {
		const own = ownerId === forClientId;
		const ownerRuntime = runtimes.get(ownerId);
		if (!ownerRuntime) continue;
		for (const q of waiter.list()) {
			const conv = ownerRuntime.registry.get(q.conversationId);
			if (!conv) continue;
			if (!own && conv.meta.cwd !== current.cwd) continue;
			let root = conv;
			const seen = new Set<string>();
			while (root.meta.parentId && !seen.has(root.id)) {
				seen.add(root.id);
				const parent = ownerRuntime.registry.get(root.meta.parentId);
				if (!parent || parent.meta.cwd !== conv.meta.cwd) break;
				root = parent;
			}
			list.push({
				id: q.id,
				questions: q.questions,
				owner: ownerId,
				conversationId: conv.id,
				conversationTitle: conv.meta.title,
				rootConversationId: root.id,
				cwd: conv.meta.cwd,
				createdAt: q.createdAt,
				audience: "user",
			});
		}
	}
	list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	return list;
}
