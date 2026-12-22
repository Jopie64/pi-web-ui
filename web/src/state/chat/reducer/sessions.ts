import { writeCachedProjects } from "../project-removal";
import { normalizeSessionPathKey } from "../session-cache";
import type { Action, ChatState } from "../types";

export function reduceSessions(state: ChatState, action: Action): ChatState | undefined {
	switch (action.type) {
		// 会话行（一条会话一行）：按项目归一化键存（行 + 分页下界），侧栏唯一行数据源；
		// 行帧同时带跨端运行列表（`elsewhere`）与活动对话 id（替代旧 `conversations` 帧的两个字段）。
		case "session_rows": {
			const projectKey = normalizeSessionPathKey(action.project) || action.project;
			return {
				...state,
				sessionRows: {
					...state.sessionRows,
					[projectKey]: { rows: action.rows, ...(action.hasMore ? { hasMore: true } : {}) },
				},
				...(action.elsewhere !== undefined ? { elsewhere: action.elsewhere } : {}),
				...(action.activeId !== undefined ? { activeConversationId: action.activeId } : {}),
			};
		}
		case "optimistic_delete_session": {
			const target = normalizeSessionPathKey(action.path);
			if (!target) return state;
			// 行帧同步摘掉这一行（按转录地址或会话 id 命中）：删除后不用等服务器重发整帧。
			let nextSessionRows = state.sessionRows;
			if (state.sessionRows) {
				let changed = false;
				const updated: NonNullable<ChatState["sessionRows"]> = {};
				for (const [projKey, frame] of Object.entries(state.sessionRows)) {
					const rows = frame.rows.filter(
						(row) =>
							normalizeSessionPathKey(row.address ?? "") !== target && row.key.id.trim().toLowerCase() !== target,
					);
					if (rows.length !== frame.rows.length) {
						changed = true;
						updated[projKey] = { ...frame, rows };
					} else {
						updated[projKey] = frame;
					}
				}
				if (changed) nextSessionRows = updated;
			}
			return state.sessionRows && nextSessionRows !== state.sessionRows
				? { ...state, sessionRows: nextSessionRows }
				: state;
		}
		case "optimistic_delete_project_sessions": {
			const normTarget = normalizeSessionPathKey(action.cwd);
			if (!normTarget) return state;
			return state.sessionRows
				? { ...state, sessionRows: { ...state.sessionRows, [normTarget]: { rows: [] } } }
				: state;
		}
		case "conversations":
			// 旧帧过渡：只续写活动对话 id / 跨端运行列表（两者已并入 `session_rows` 帧）；对话摘要不再进状态。
			return {
				...state,
				elsewhere: action.elsewhere ?? [],
				activeConversationId: action.activeId,
			};
		case "projects": {
			writeCachedProjects(action.projects);
			return { ...state, projects: action.projects };
		}
		case "session_search_result":
			return { ...state, sessionSearch: action.result };
		default:
			return undefined;
	}
}
