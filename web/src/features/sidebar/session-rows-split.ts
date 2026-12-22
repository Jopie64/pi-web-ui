/**
 * `session_rows` 帧 → 侧栏要的两族行（P2-b）：**运行行**（驻留中）与**历史行**（其余）。
 *
 * 这不是「适配到旧形状」的桥：输出仍是 `SessionRow`，只是按 `resident` 分成两族，
 * 因为左栏把它们画在同一个项目列表里的两个位置（运行行可展开子代理、历史行走分页）。
 *
 * - 一条会话只落一族、只落一个项目（`SessionKey` 唯一；跨项目时优先它自己 `project` 指的那个）；
 * - 不再生成 `ConversationSummary` / `SessionSummary`：行组件直接吃 `SessionRow`。
 */
import type { SessionRow } from "../../types";
import { sessionKeyId } from "../../../../shared/session";

export interface SplitSessionRows {
	/** 运行行（驻留中：当前对话、在跑、持有租约）。 */
	running: SessionRow[];
	/** 历史行，按项目归一化键分组。 */
	idle: Record<string, SessionRow[]>;
}

export function splitSessionRows(
	rowsByProject: Record<string, SessionRow[]>,
	normalizeProject: (path: string) => string,
): SplitSessionRows {
	// 跨项目唯一：一条会话只落在一个项目里（优先它自己 `project` 指的那个）。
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

	const running: SessionRow[] = [];
	const idle: Record<string, SessionRow[]> = {};
	for (const [projectKey, rows] of Object.entries(rowsByProject)) {
		const key = normalizeProject(projectKey) || projectKey;
		const history: SessionRow[] = [];
		for (const row of rows) {
			if (ownerOf.get(sessionKeyId(row.key)) !== key) continue;
			if (row.resident) running.push(row);
			else history.push(row);
		}
		idle[key] = history;
	}
	return { running, idle };
}
