/**
 * `SessionRow` → 旧行形状的**过渡桥**（P1b-2 第 2 步，feature flag 后）。
 *
 * 为什么存在：侧栏渲染还吃 `ConversationSummary` / `SessionSummary`（P2 才换掉）。这一步只换**数据源**
 * —— 从 `session_rows` 帧（一条会话一行）反推旧的两族：
 * - `resident` → 打开行（`ConversationSummary`，`id` 用 `handleId ?? key.id`，激活态与旧命令才认得出它）；
 * - 其余 → 历史行（`SessionSummary`，`path` 用 `address ?? key.id`）。
 *
 * 与旧模型的关键差别：**同一条会话只会落在其中一族**（旧模型是两条帧各发一遍再靠 `rowKind` 去重）。
 * 已知取舍：`badges.nativeCli` 是布尔，而旧 `SessionSummary.nativeCli` 要整份配置 → 这里**不映射**，
 * 即 flag 打开时原生 CLI 行暂时没有 CLI 徽标（P2 直接读 `badges` 就没了）。
 *
 * P2 删掉旧行组件后，本文件一起删。
 */
import type { ConversationSummary, SessionRow, SessionSummary } from "../../types";

/** 驻留会话的句柄 id：旧客户端的 `activeConversationId` / `switch_conversation` 还认它。 */
export function handleIdOf(row: SessionRow): string {
	return row.handleId ?? row.key.id;
}

/** 历史行的地址：pi = 转录文件路径，其余引擎 = `key.id`。 */
export function addressOf(row: SessionRow): string {
	return row.address ?? row.key.id;
}

export function conversationFromRow(row: SessionRow): ConversationSummary {
	const isChild = Boolean(row.lineage?.parent);
	return {
		id: handleIdOf(row),
		title: row.title,
		cwd: row.project,
		messageCount: row.messageCount,
		isStreaming: Boolean(row.activity.streaming),
		// 一次性子代理（不落盘 + 有父）：旧模型里它自占一行、按子代理行渲染。
		isSubagent: !row.persisted && isChild,
		...(row.activity.pending ? { completionPending: true } : {}),
		...(isChild ? { parentId: row.lineage?.parent?.id } : {}),
		...(row.persisted && isChild ? { subagentChild: true } : {}),
		...(row.pinned ? { pinned: true } : {}),
		...(row.address ? { sessionFile: row.address } : {}),
		sessionId: row.key.id,
		modified: row.modified,
		...(row.editedAt !== undefined ? { editedAt: row.editedAt } : {}),
		...(row.activity.question !== undefined
			? { hasQuestion: true, ...(row.activity.question ? { questionTitle: row.activity.question } : {}) }
			: {}),
		...(!row.persisted ? { isEphemeral: true } : {}),
		...(row.badges?.channel ? { channel: row.badges.channel } : {}),
		...(row.badges?.readOnly ? { readOnly: true } : {}),
		engine: row.key.engine,
		rowKind: "open",
	};
}

export function sessionSummaryFromRow(row: SessionRow): SessionSummary {
	return {
		path: addressOf(row),
		sessionId: row.key.id,
		name: row.title,
		displayName: row.displayName,
		firstMessage: row.firstMessage,
		messageCount: row.messageCount,
		modified: row.modified,
		cwd: row.project,
		engine: row.key.engine,
		...(row.editedAt !== undefined ? { editedAt: row.editedAt } : {}),
		...(row.pinned ? { pinned: true } : {}),
		...(row.lineage?.parent
			? { subagentParentSessionId: row.lineage.parent.id, subagentDepth: row.lineage.depth }
			: {}),
		...(row.lineage?.childCount ? { subagentChildCount: row.lineage.childCount } : {}),
		...(row.badges?.channel ? { channel: row.badges.channel } : {}),
	};
}

export interface BridgedSessionRows {
	/** 打开行（全局一份，对应旧 `conversations` 帧）。 */
	conversations: ConversationSummary[];
	/** 历史行（按项目归一化键，对应旧 `projectSessions`）。 */
	projectSessions: Record<string, SessionSummary[]>;
}

/** 按项目把 `session_rows` 桥接成旧的两族：一条会话只落在一族里。 */
export function bridgeSessionRows(
	rowsByProject: Record<string, SessionRow[]>,
	normalizeProject: (path: string) => string,
): BridgedSessionRows {
	const conversations: ConversationSummary[] = [];
	const projectSessions: Record<string, SessionSummary[]> = {};
	for (const [projectKey, rows] of Object.entries(rowsByProject)) {
		const key = normalizeProject(projectKey) || projectKey;
		const history: SessionSummary[] = [];
		for (const row of rows) {
			if (row.resident) conversations.push(conversationFromRow(row));
			else history.push(sessionSummaryFromRow(row));
		}
		projectSessions[key] = history;
	}
	return { conversations, projectSessions };
}
