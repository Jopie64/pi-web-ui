/**
 * 通用引擎会话的左栏投影：会话摘要帧（`conversations`）与历史行分页（`sessions`）。
 *
 * 为什么单列一个邻居文件：这里只做「内存 + 磁盘会话 → 两帧」的投影与分页记账；
 * 会话表、历史行记账与发送端仍归 `UniversalSession`（端口 `SessionListHost`）。
 */
import type {
	ConversationSummary,
	ElsewhereRunning,
	EngineId,
	ServerMessage,
	SessionSearchResult,
	UiTextBlock,
} from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import { conversationRowKind } from "../conversation-rows.js";
import { lastUserMessageAt } from "../core/runtime/domains/history/edited-at.js";
import { historyRowsPage, type HistoryRowSource, type HistoryRowsPage, type SentHistoryRows } from "./history-rows.js";
import { shadowSessionRowsEnabled } from "../session-frame.js";
import { emitUniversalShadowSessionRows } from "./session-rows-shadow.js";
import type { UniversalConversation } from "./universal-types.js";

export interface SessionListHost {
	cwd(): string;
	conversations(): Map<string, UniversalConversation>;
	listConversations(cwd: string): UniversalConversation[];
	listSubagentConversationsAcrossProjects?: () => UniversalConversation[];
	sessionTitle(cwd: string, id: string): string | undefined;
	isStreaming(conv: UniversalConversation): boolean;
	activeConversationId(): string;
	engineActive(): boolean;
	questions(): Array<{ conversationId: string; id: string; questions: Array<{ question?: string }> }>;
	lang(): string;
	sessionCwdById(): Map<string, string>;
	sentHistory(): SentHistoryRows;
	sessionListLimits(): Map<string, number>;
	notifyPluginConversationChanged(activeId: string): void;
	refreshUiBridge(): void;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	send(message: ServerMessage): void;
	elsewhere(): ElsewhereRunning[];
	isDefaultTitle(title?: string): boolean;
}

/** 有真实内容的会话才进历史行（空白/默认标题的会话由 `conversations` 帧画成打开行）。 */
function hasHistoryRow(host: SessionListHost, c: UniversalConversation): boolean {
	return (
		(!c.isSubagent || !c.isEphemeral) && (c.messages.length > 0 || Boolean(c.pinned) || !host.isDefaultTitle(c.title))
	);
}

export function sessionConversations(host: SessionListHost, targetCwd: string): UniversalConversation[] {
	const targetKey = normalizePathKey(targetCwd);
	const memoryConvs = Array.from(host.conversations().values()).filter(
		(c) => normalizePathKey(c.cwd ?? host.cwd()) === targetKey,
	);
	const diskConvs = host.listConversations(targetCwd);
	const convMap = new Map<string, UniversalConversation>();
	for (const c of diskConvs) {
		convMap.set(c.id, c);
	}
	for (const c of memoryConvs) {
		convMap.set(c.id, c);
	}
	for (const c of convMap.values()) {
		const savedTitle = host.sessionTitle(targetCwd, c.id);
		if (savedTitle && !host.isDefaultTitle(savedTitle)) {
			c.title = savedTitle;
		}
	}
	return Array.from(convMap.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function emitUniversalConversations(host: SessionListHost): UniversalConversation[] {
	const allList = sessionConversations(host, host.cwd());
	// 跨引擎子代理（父是 pi 会话、cwd 在别的项目）：不在本席位当前 cwd 的列表里，
	// 也要带进会话帧（summary 的 cwd 用本席位 cwd → 归到父行所在项目），否则左栏整条消失。
	try {
		const have = new Set(allList.map((c) => c.id));
		for (const extra of host.listSubagentConversationsAcrossProjects?.() ?? []) {
			if (have.has(extra.id)) continue;
			if (!extra.isSubagent || !extra.subagentParentId) continue;
			// 只捞「父不在通用引擎里」的（跨引擎）；通用引擎原生子会话归它自己项目管。
			if (/^(uconv-|subconv-)/.test(String(extra.subagentParentId))) continue;
			allList.push(extra);
			have.add(extra.id);
		}
	} catch {}
	const listed = allList.filter((c) => {
		const isStreaming = host.isStreaming(c);
		if (isStreaming || c.pinned || c.isSubagent || c.isEphemeral) return true;
		if (!host.isDefaultTitle(c.title)) return true;
		if (c.messages.length > 0) return true;
		return host.engineActive() && c.id === host.activeConversationId();
	});
	// ConversationSummary 是单源协议；会话身份（sessionId=会话 id）必须带上，
	// 否则客户端无法把「运行中对话」和「历史会话」认成同一条，左栏会重复一遍。
	// rowKind：只有真的已进 `sendSessionList` 历史行的会话才标 `hasHistoryRow: true`，
	// 新建空白对话还没有历史行，由 `conversationRowKind` 判为 `open` 在左栏自占一行。
	const subagentParentIds = new Set(listed.map((c) => c.subagentParentId).filter((id): id is string => Boolean(id)));
	const questionsByConversation = new Map(host.questions().map((question) => [question.conversationId, question]));
	const editedAtById = new Map(listed.map((c) => [c.id, lastUserMessageAt(c.messages)]));
	const convs: ConversationSummary[] = listed.map((c) => ({
		id: c.id,
		title: c.title,
		cwd: host.cwd(),
		messageCount: c.messages.length,
		isStreaming: host.isStreaming(c),
		isSubagent: Boolean(c.isSubagent),
		pinned: Boolean(c.pinned),
		sessionId: c.id,
		...(c.handoffFrom
			? { handoffFrom: { conversationId: c.handoffFrom.conversationId, engine: c.handoffFrom.engine } }
			: {}),
		...(questionsByConversation.has(c.id)
			? {
					hasQuestion: true,
					questionId: questionsByConversation.get(c.id)!.id,
					questionTitle: questionsByConversation.get(c.id)!.questions[0]?.question,
				}
			: {}),
		modified: c.updatedAt,
		...(editedAtById.get(c.id) ? { editedAt: editedAtById.get(c.id) } : {}),
		rowKind: conversationRowKind({
			isStreaming: host.isStreaming(c),
			isSubagent: c.isSubagent,
			parentId: c.subagentParentId,
			pinned: c.pinned,
			isEphemeral: c.isEphemeral,
			hasQuestion: questionsByConversation.has(c.id),
			// 「已发出去的」而不是「该发的」：`hasHistoryRow` 的判据不看 `limit`，拿它收口会让
			// 超出当前页的对话在左栏两行都不出（历史行被截断、运行行又被判为 history）。
			hasHistoryRow: host.sentHistory().sentFor(normalizePathKey(host.cwd())).has(c.id),
			forceOpen: subagentParentIds.has(c.id),
		}),
		...(c.isEphemeral ? { isEphemeral: true as const } : {}),
		...(c.subagentParentId ? { parentId: c.subagentParentId } : {}),
		...(c.subagentReadOnly ? { readOnly: true as const } : {}),
		...(c.subagentType ? { agentPreset: c.subagentType } : {}),
		...(c.subagentError ? { error: c.subagentError } : {}),
	}));
	const elsewhere = host.elsewhere();
	host.send({
		type: "conversations",
		conversations: convs,
		activeId: host.activeConversationId(),
		...(elsewhere.length > 0 ? { elsewhere } : {}),
	});
	host.notifyPluginConversationChanged(host.activeConversationId());
	// 与 core 的 `pushConversations() → uiBridge.refresh()` 同一口径（切到没有条目的对话也要清空面板）。
	host.refreshUiBridge();
	return allList;
}

export function refreshUniversalSessions(host: SessionListHost, engine: EngineId): void {
	// 顺序不能反：先算出「这一帧真正会发出去的历史行」并记账，再出 `conversations` 帧。
	// 反过来就会出现「裁决为 history，但历史行没发」—— 超出当前页的对话两行都不画。
	const frame = historyRowsFor(host, host.cwd(), sessionConversations(host, host.cwd()));
	host.sentHistory().note(normalizePathKey(host.cwd()), frame.rows);
	emitUniversalConversations(host);
	sendSessionList(host, host.cwd(), frame);
	// 影子会话行（P0，设计稿 §5）：默认关、只加不改、前端不消费；新旧投影比对走 `session-frame-shadow.test.ts`。
	if (shadowSessionRowsEnabled()) emitUniversalShadowSessionRows(host, engine);
}

export function setUniversalSessionListLimit(host: SessionListHost, cwd: string, limit?: number): number {
	const key = normalizePathKey(cwd);
	if (typeof limit === "number" && Number.isFinite(limit))
		host.sessionListLimits().set(key, Math.max(20, Math.min(5000, Math.floor(limit))));
	return host.sessionListLimits().get(key) ?? 200;
}

export async function pushUniversalSessionsForCwd(host: SessionListHost, targetCwd: string): Promise<void> {
	try {
		const frame = historyRowsFor(host, targetCwd, sessionConversations(host, targetCwd));
		host.sentHistory().note(normalizePathKey(targetCwd), frame.rows);
		sendSessionList(host, targetCwd, frame);
	} catch {
		host.notice(
			"error",
			"无法读取项目历史会话，请检查目录权限后重试。",
			"Could not read project sessions. Check directory permissions and retry.",
		);
	}
}

function sendSessionList(host: SessionListHost, targetCwd: string, frame: HistoryRowsPage): void {
	host.send({ type: "sessions", sessions: frame.rows, cwd: targetCwd, hasMore: frame.hasMore });
}

/** 这一轮历史行：返回的就是会发出去的那一页（截断 + `hasMore` 与记账同源）。 */
function historyRowsFor(host: SessionListHost, targetCwd: string, allList: UniversalConversation[]): HistoryRowsPage {
	for (const c of allList) host.sessionCwdById().set(c.id, targetCwd);
	const sources: HistoryRowSource[] = allList
		.filter((c) => hasHistoryRow(host, c))
		.map((c) => {
			const firstText = c.messages.find((m) => m.role === "user")?.content.find((b) => b.type === "text");
			const firstMsg =
				firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
					? (firstText as UiTextBlock).text
					: c.title;
			// `updatedAt` 是「最近活动」：引擎在流式输出里会一直推它，不能当排序键。
			const editedAt = lastUserMessageAt(c.messages);
			return {
				id: c.id,
				title: c.title,
				updatedAt: c.updatedAt,
				...(editedAt ? { editedAt } : {}),
				pinned: c.pinned,
				firstMessage: firstMsg,
				messageCount: c.messages.length,
				displayName: resolveUniversalSessionDisplayName(host, c, firstMsg),
			};
		});
	return historyRowsPage(sources, targetCwd, setUniversalSessionListLimit(host, targetCwd));
}

export function resolveUniversalSessionDisplayName(
	host: SessionListHost,
	conv: UniversalConversation,
	firstMsg: string,
): string {
	if (conv.title && !host.isDefaultTitle(conv.title)) {
		return conv.title;
	}
	if (firstMsg && !host.isDefaultTitle(firstMsg)) {
		const t = firstMsg.trim().replace(/\s+/g, " ");
		return t.length > 30 ? `${t.slice(0, 30)}…` : t;
	}
	return conv.title || (host.lang() === "zh" ? "新对话" : "New chat");
}

/** 左栏搜索：内存 + 磁盘会话按标题/消息全文匹配，返回最多 50 条锚点结果。 */
export async function searchUniversalSessions(host: SessionListHost, query: string, reqId: number): Promise<void> {
	const q = query.trim().toLowerCase();
	if (!q) {
		host.send({ type: "session_search_results", reqId, query, ok: true, results: [] });
		return;
	}
	try {
		const memoryConvs = Array.from(host.conversations().values());
		const diskConvs = host.listConversations(host.cwd());
		const convMap = new Map<string, UniversalConversation>();
		for (const c of diskConvs) {
			convMap.set(c.id, c);
		}
		for (const c of memoryConvs) {
			convMap.set(c.id, c);
		}

		const results: SessionSearchResult[] = [];
		for (const conv of convMap.values()) {
			const titleMatches = conv.title.toLowerCase().includes(q);
			const anchors: { role: string; timestamp: number }[] = [];
			let anyMessageMatches = false;

			for (const m of conv.messages) {
				let msgText = "";
				for (const b of m.content) {
					if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
						msgText += (b as UiTextBlock).text + "\n";
					}
				}
				if (msgText.toLowerCase().includes(q)) {
					anyMessageMatches = true;
					anchors.push({
						role: m.role,
						timestamp: m.timestamp ?? conv.updatedAt,
					});
				}
			}

			if (titleMatches || anyMessageMatches) {
				const firstUser = conv.messages.find((m) => m.role === "user");
				const firstText = firstUser?.content.find((b) => b.type === "text");
				const firstMsg =
					firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
						? (firstText as UiTextBlock).text
						: conv.title;

				results.push({
					path: conv.id,
					sessionId: conv.id,
					name: conv.title,
					displayName: resolveUniversalSessionDisplayName(host, conv, firstMsg),
					firstMessage: firstMsg,
					messageCount: conv.messages.length,
					modified: conv.updatedAt,
					source: "web",
					anchors: anchors.slice(0, 10),
				});
			}
		}
		results.sort((a, b) => b.modified - a.modified);
		const payload: ServerMessage = {
			type: "session_search_results",
			reqId,
			query,
			ok: true,
			results: results.slice(0, 50),
		};
		(payload as Record<string, unknown>).hits = payload.results;
		host.send(payload);
	} catch {
		host.send({ type: "session_search_results", reqId, query, ok: false, results: [] });
	}
}
