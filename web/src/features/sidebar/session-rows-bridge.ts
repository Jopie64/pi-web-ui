/**
 * `SessionRow` → 旧行形状的**过渡桥**（P1b-2 第 2 步，feature flag 后）。
 *
 * 为什么存在：侧栏渲染还吃 `ConversationSummary` / `SessionSummary`（P2 才换掉）。这一步只换**数据源**
 * —— 从 `session_rows` 帧（一条会话一行）反推旧的两族：
 * - `resident` → 打开行（`ConversationSummary`，`id` 用 `handleId ?? key.id`，激活态与旧命令才认得出它）；
 * - 其余 → 历史行（`SessionSummary`，`path` 用 `address ?? key.id`）。
 *
 * 与旧模型的关键差别：**同一条会话只会落在其中一族**（旧模型是两条帧各发一遍再靠 `rowKind` 去重）。
 * P2 删掉旧行组件后，本文件一起删。
 */
import type { ConversationSummary, SessionRow, SessionSummary } from "../../types";
import { sessionKeyId } from "../../../../shared/session";
import type { SidebarSessionSummary } from "./project-tree";

/** 驻留会话的句柄 id：旧客户端的 `activeConversationId` / `switch_conversation` 还认它。 */
export function handleIdOf(row: SessionRow): string {
	return row.handleId ?? row.key.id;
}

/** 历史行的地址：pi = 转录文件路径，其余引擎 = `key.id`。 */
export function addressOf(row: SessionRow): string {
	return row.address ?? row.key.id;
}

export function conversationFromRow(
	row: SessionRow,
	handleBySessionId: ReadonlyMap<string, string> = new Map(),
): ConversationSummary {
	const isChild = Boolean(row.lineage?.parent);
	// 旧模型里对话的父子边认**对话 id**（句柄）；父会话驻留时把会话 id 换成它的句柄 id，
	// 否则子行挂不到父行下（`buildConversationRows` 按 `parentId` 归组）、计数也数不到。
	const parentSessionId = row.lineage?.parent?.id;
	const parentId = parentSessionId ? (handleBySessionId.get(parentSessionId) ?? parentSessionId) : undefined;
	return {
		id: handleIdOf(row),
		title: row.title,
		cwd: row.project,
		messageCount: row.messageCount,
		isStreaming: Boolean(row.activity.streaming),
		// 一次性子代理（不落盘 + 有父）：旧模型里它自占一行、按子代理行渲染。
		isSubagent: !row.persisted && isChild,
		...(row.activity.pending ? { completionPending: true } : {}),
		...(parentId ? { parentId } : {}),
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
		...(row.badges?.nativeCliLive ? { nativeCli: row.badges.nativeCliLive } : {}),
		...(row.badges?.readOnly ? { readOnly: true } : {}),
		...(row.badges?.agentPreset ? { agentPreset: row.badges.agentPreset } : {}),
		...(row.badges?.error ? { error: row.badges.error } : {}),
		...(row.badges?.botId ? { botId: row.badges.botId } : {}),
		...(row.badges?.botName ? { botName: row.badges.botName } : {}),
		engine: row.key.engine,
	};
}

export function sessionSummaryFromRow(row: SessionRow): SidebarSessionSummary {
	const childCount = row.lineage?.childCount ?? 0;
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
		...(childCount ? { subagentChildCount: childCount, subagentTotalCount: childCount } : {}),
		...(row.badges?.channel ? { channel: row.badges.channel } : {}),
		...(row.badges?.nativeCli ? { nativeCli: row.badges.nativeCli } : {}),
	};
}

export interface BridgedSessionRows {
	/** 打开行（全局一份，对应旧 `conversations` 帧）。 */
	conversations: ConversationSummary[];
	/** 历史行（按项目归一化键，对应旧 `projectSessions`）。 */
	projectSessions: Record<string, SidebarSessionSummary[]>;
}

/** 按项目把 `session_rows` 桥接成旧的两族：一条会话只落在一族里。 */
export function bridgeSessionRows(
	rowsByProject: Record<string, SessionRow[]>,
	normalizeProject: (path: string) => string,
): BridgedSessionRows {
	// 会话 id → 驻留句柄 id：父子边要落在对话 id（句柄）上才挂得住。
	const handleBySessionId = new Map<string, string>();
	for (const rows of Object.values(rowsByProject)) {
		for (const row of rows) {
			if (row.resident) handleBySessionId.set(row.key.id, handleIdOf(row));
		}
	}
	// 跨项目唯一：一条会话只落在一个项目里（优先它自己 `project` 指的那个；跨项目子代理由服务端挂到父项目）。
	const ownerOf = new Map<string, string>();
	for (const [projectKey, rows] of Object.entries(rowsByProject)) {
		const key = normalizeProject(projectKey) || projectKey;
		for (const row of rows) {
			const id = sessionKeyId(row.key);
			const own = normalizeProject(row.project) || key;
			const prev = ownerOf.get(id);
			if (prev === undefined || (prev !== own && own === key)) ownerOf.set(id, key);
		}
	}
	const conversations: ConversationSummary[] = [];
	const projectSessions: Record<string, SidebarSessionSummary[]> = {};
	for (const [projectKey, rows] of Object.entries(rowsByProject)) {
		const key = normalizeProject(projectKey) || projectKey;
		const history: SidebarSessionSummary[] = [];
		for (const row of rows) {
			if (ownerOf.get(sessionKeyId(row.key)) !== key) continue;
			if (row.resident) conversations.push(conversationFromRow(row, handleBySessionId));
			else history.push(sessionSummaryFromRow(row));
		}
		projectSessions[key] = history;
	}
	return { conversations, projectSessions };
}
