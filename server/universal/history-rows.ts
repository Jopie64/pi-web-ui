import type { SessionSummary } from "../../shared/protocol.js";

/**
 * universal 引擎的历史行出口（`sessions` 帧）与「已发记账」。
 *
 * 为什么两件事必须住在一起：`ConversationSummary.rowKind` 的行归属判据是
 * **「这份转录已经由历史行代表」**，而历史行是按 `limit` 分页发的。谁在这里截断、
 * 谁就得同时记下「这一页到底发了哪几行」——分开写就会出现「裁定为 history，但那一行没发出去」，
 * 客户端两行都不画，对话在左栏整条消失。
 */
export interface HistoryRowSource {
	id: string;
	title: string;
	updatedAt: number;
	/** 用户创作时间（最后一条用户消息）；引擎自己的输出不推进它。 */
	editedAt?: number;
	pinned?: boolean;
	firstMessage: string;
	messageCount: number;
	displayName: string;
}

/** 一页历史行：`rows` 就是最终发出去的那一份（不是全量）。 */
export interface HistoryRowsPage {
	rows: SessionSummary[];
	hasMore: boolean;
}

const EMPTY_SENT: ReadonlySet<string> = new Set();

export function historyRowsPage(
	sources: readonly HistoryRowSource[],
	targetCwd: string,
	limit: number,
): HistoryRowsPage {
	const rows: SessionSummary[] = sources.map((c) => ({
		path: c.id,
		sessionId: c.id,
		// Ids carry no project slug; without cwd the left panel attaches them to every project.
		cwd: targetCwd,
		name: c.title,
		displayName: c.displayName,
		firstMessage: c.firstMessage,
		messageCount: c.messageCount,
		modified: c.updatedAt,
		...(c.editedAt ? { editedAt: c.editedAt } : {}),
		pinned: Boolean(c.pinned),
	}));
	return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** 每个项目「上一帧真正发出去的历史行」：`rowKind` 只读它（空集 = 这一帧没发）。 */
