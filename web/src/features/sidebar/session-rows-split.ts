/**
 * `session_rows` 帧 → 侧栏要的两族行（P2-b）：**运行行**（驻留中）与**历史行**（其余）。
 *
 * 这不是「适配到旧形状」的桥：输出仍是 `SessionRow`，只是按 `resident` 分成两族，
 * 因为左栏把它们画在同一个项目列表里的两个位置（运行行可展开子代理、历史行走分页）。
 *
 * - 一条会话只落一族、只落一个项目（`SessionKey` 唯一；跨项目时优先它自己 `project` 指的那个）；
 * - 不再生成 `ConversationSummary` / `SessionSummary`：行组件直接吃 `SessionRow`；
 * - 空闲席位的空白对话不出行：每个引擎席位（pi / claude / codex / …）都需要一条活动对话来接命令，
 *   于是各自持有一条默认标题、零消息、未落盘的空白行。它们不是用户开的对话，全部列出就是左栏
 *   一堆删不掉的「新对话」。当前对话、在跑/排队/待答、一次性子代理照样保留（判据见 `isIdleSeatBlank`）。
 */
import type { SessionRow, SessionRowsFrame } from "../../types";
import type { ConversationOrderTarget } from "../../conversation-order";
import { isBlankSessionRow, sessionKeyId } from "../../../../shared/session";
import { rowId } from "./session-row-view";

export interface SplitSessionRows {
	/** 运行行（驻留中：当前对话、在跑、持有租约）。 */
	running: SessionRow[];
	/** 历史行，按项目归一化键分组。 */
	idle: Record<string, SessionRow[]>;
}

/**
 * 空闲席位的空白对话：未落盘 + 默认标题 + 零消息，且不是当前对话、不在跑、不是子代理。
 * 判据只在 `SessionRow` 的既有事实上做（`isBlankSessionRow` 是空白行的单源），不新造字段。
 */
function isIdleSeatBlank(row: SessionRow, activeConversationId?: string): boolean {
	if (row.ephemeral) return false;
	if (!isBlankSessionRow(row)) return false;
	if (activeConversationId && rowId(row) === activeConversationId) return false;
	if (row.lineage?.parent) return false;
	const activity = row.activity;
	if (activity.streaming || activity.pending || activity.question !== undefined || activity.elsewhere !== undefined) {
		return false;
	}
	return true;
}

export function splitSessionRows(
	framesByProject: Record<string, SessionRowsFrame>,
	normalizeProject: (path: string) => string,
	activeConversationId?: string,
): SplitSessionRows {
	// 跨项目唯一：一条会话只落在一个项目里（优先它自己 `project` 指的那个）。
	const ownerOf = new Map<string, string>();
	for (const [projectKey, frame] of Object.entries(framesByProject)) {
		const key = normalizeProject(projectKey) || projectKey;
		for (const row of frame.rows) {
			const id = sessionKeyId(row.key);
			const own = normalizeProject(row.project) || key;
			const prev = ownerOf.get(id);
			if (prev === undefined || (prev !== own && own === key)) ownerOf.set(id, key);
		}
	}

	const running: SessionRow[] = [];
	const idle: Record<string, SessionRow[]> = {};
	for (const [projectKey, frame] of Object.entries(framesByProject)) {
		const key = normalizeProject(projectKey) || projectKey;
		const history: SessionRow[] = [];
		for (const row of frame.rows) {
			if (ownerOf.get(sessionKeyId(row.key)) !== key) continue;
			if (isIdleSeatBlank(row, activeConversationId)) continue;
			if (row.resident || row.activity.elsewhere !== undefined) running.push(row);
			else history.push(row);
		}
		idle[key] = history;
	}
	return { running, idle };
}

/** 全部项目的行（扁平，按帧顺序）：跨项目查一条会话的事实（横幅 / 通知 / 改名确认）用。 */
export function allSessionRows(framesByProject: Record<string, SessionRowsFrame> | undefined): SessionRow[] {
	return framesByProject ? Object.values(framesByProject).flatMap((frame) => frame.rows) : [];
}

/** 各项目的分页下界（`session_rows.hasMore`）：侧栏「显示更多」只认这一份，不再读旧 `sessions` 帧。 */
export function sessionRowsHasMoreByProject(
	framesByProject: Record<string, SessionRowsFrame> | undefined,
	normalizeProject: (path: string) => string,
): Record<string, boolean> {
	const out: Record<string, boolean> = {};
	for (const [projectKey, frame] of Object.entries(framesByProject ?? {})) {
		if (!frame.hasMore) continue;
		const key = normalizeProject(projectKey) || projectKey;
		out[key] = true;
	}
	return out;
}

/** 会话行 → 对话排序目标（`recordUserPrompt` 的输入）：身份/父子边/创作时间全从行来，不再读旧 `conversations`。 */
export function conversationOrderTargets(
	framesByProject: Record<string, SessionRowsFrame> | undefined,
): Array<ConversationOrderTarget & { cwd: string }> {
	const rows = allSessionRows(framesByProject);
	const idByKey = new Map(rows.map((row) => [`${row.key.engine}:${row.key.id}`.toLowerCase(), rowId(row)]));
	return rows.map((row) => ({
		id: rowId(row),
		cwd: row.project,
		sessionId: row.key.id,
		...((row.address ?? "") && row.address !== row.key.id ? { sessionFile: row.address } : {}),
		...(row.lineage?.parent
			? {
					parentId:
						idByKey.get(`${row.lineage.parent.engine}:${row.lineage.parent.id}`.toLowerCase()) ?? row.lineage.parent.id,
				}
			: {}),
		pinned: row.pinned,
		modified: row.modified,
		...(row.editedAt !== undefined ? { editedAt: row.editedAt } : {}),
	}));
}

/** 按对话 id（`rowId`）或会话 id（`key.id`，大小写不敏感）在行帧里找一行。 */
export function findSessionRow(
	framesByProject: Record<string, SessionRowsFrame> | undefined,
	id: string | undefined,
): SessionRow | undefined {
	if (!id) return undefined;
	const target = id.trim().toLowerCase();
	return allSessionRows(framesByProject).find(
		(row) => rowId(row).toLowerCase() === target || row.key.id.toLowerCase() === target,
	);
}

/** 按会话 id（转录 uuid / 通用会话 id）找一行（不看句柄 id）。 */
export function findSessionRowBySessionId(
	framesByProject: Record<string, SessionRowsFrame> | undefined,
	sessionId: string | undefined,
): SessionRow | undefined {
	if (!sessionId) return undefined;
	const target = sessionId.trim().toLowerCase();
	return allSessionRows(framesByProject).find((row) => row.key.id.toLowerCase() === target);
}
