/**
 * 席位（seat）级跨页可见性：universal / durable 这些「每个客户端一个 `UniversalSession`」的引擎共用一份。
 *
 * 这里只负责「哪些对话还被别的席位握着」的投影；跨端读写不再迁移对话所有权，
 * 统一走 `shared-seat-view.ts` 的共享附着（宿主席位持有对话，观众附着读写）。
 */
import { isPseudoClientId, isUnattendedClientId } from "../core/runtime/client-id-utils.js";
import type { ElsewhereRunning } from "../../shared/protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import { UniversalSession } from "./universal-session.js";

/**
 * 本引擎里**别的席位**正握着的对话（跨页「另一处」行）。
 *
 * 口径：「握着」= 那是该席位**当前的对话**（prompt 只会往它里面写）、或上面有活回合、或有等回答的问卷。
 * 为什么不看该席位内存里的全部会话：universal 席位的会话表会从共享存储**惰性载入**整份历史
 * （`setCwd` / 历史列表），那些副本没人写，摊进「另一处」会把每个页面都变成一堆幻影行。
 * 本页自己握着同一条（同 id）的不重复出行 —— 与 pi 的 `listExternalRunning` 同口径。
 */
export function listSeatElsewhere(
	sessions: ReadonlyMap<string, UniversalSession>,
	excludeClientId: string,
): ElsewhereRunning[] {
	const self = sessions.get(excludeClientId);
	const selfActiveId = self?.activeConversationId();

	const byId = new Map<string, ElsewhereRunning>();
	for (const [clientId, session] of sessions) {
		if (clientId === excludeClientId) continue;
		if (clientId === "") continue;
		const exposeSubagents = isUnattendedClientId(clientId) || isPseudoClientId(clientId);
		const activeId = session.activeConversationId();
		for (const conv of session.heldConversations()) {
			if (conv.isEphemeral) continue;
			const streaming = session.heldConversationStreaming(conv.id);
			const hasQuestion = session.heldConversationHasQuestion(conv.id);
			if (conv.id !== activeId && !streaming && !hasQuestion) continue;
			const isSubagent = Boolean(conv.isSubagent);
			if (isSubagent && !exposeSubagents && !streaming) continue;
			if (isSubagent && !conv.subagentParentId) continue;
			if (!streaming && !hasQuestion && UniversalSession.isDefaultTitle(conv.title) && conv.messages.length === 0) {
				continue;
			}
			if (conv.id === selfActiveId) continue;
			const questionTitle = session.heldQuestionTitle(conv.id);
			const existing = byId.get(conv.id);
			if (existing) {
				const preferNew = (!existing.isStreaming && streaming) || (!existing.hasQuestion && hasQuestion);
				if (preferNew)
					byId.set(conv.id, { ...existing, ...rowFor(session, clientId, conv, streaming, hasQuestion, questionTitle) });
				continue;
			}
			byId.set(conv.id, rowFor(session, clientId, conv, streaming, hasQuestion, questionTitle));
		}
	}
	return [...byId.values()];
}

function rowFor(
	session: UniversalSession,
	clientId: string,
	conv: UniversalConversation,
	streaming: boolean,
	hasQuestion: boolean,
	questionTitle: string | undefined,
): ElsewhereRunning {
	const isSubagent = Boolean(conv.isSubagent);
	return {
		title: conv.title,
		cwd: conv.cwd ?? session.cwd,
		isStreaming: streaming,
		owner: clientId,
		convId: conv.id,
		independent: true,
		...(isSubagent ? { isSubagent: true, parentId: conv.subagentParentId } : {}),
		...(isPseudoClientId(clientId) ? { pseudo: true as const } : {}),
		...(hasQuestion ? { hasQuestion: true as const } : {}),
		...(questionTitle ? { questionTitle } : {}),
	};
}

/** 这条对话此刻是不是**别的席位**的当前对话（新席位不许默默落上去，否则两个页面同时写同一份）。 */
export function isSeatHeldByOther(
	sessions: ReadonlyMap<string, UniversalSession>,
	clientId: string,
	convId: string,
): boolean {
	for (const [id, session] of sessions) {
		if (id === clientId) continue;
		if (session.activeConversationId() === convId) return true;
		if (session.heldConversationStreaming(convId) || session.heldConversationHasQuestion(convId)) return true;
	}
	return false;
}
