import type {
	ConversationSummary,
	ElsewhereRunning,
	EngineId,
	ProjectSummary,
	SessionSearchResult,
	SessionSummary,
} from "../shared/protocol.js";
import { normalizePathKey } from "./client-state.js";

export interface StoredConversations {
	conversations: ConversationSummary[];
	activeId: string;
	elsewhere?: ElsewhereRunning[];
}

export interface StoredSessions {
	engine: EngineId;
	cwdKey: string;
	cwd?: string;
	sessions: SessionSummary[];
	hasMore?: boolean;
}

/** 合并所有引擎的运行中对话列表：置顶优先，其次按更新时间降序。 */
export function mergeConversationsList(
	allEngines: readonly EngineId[],
	conversationsByEngine: ReadonlyMap<EngineId, StoredConversations>,
): { conversations: ConversationSummary[]; elsewhere: ElsewhereRunning[] } {
	const merged: ConversationSummary[] = [];
	const elsewhere: ElsewhereRunning[] = [];
	for (const engine of allEngines) {
		const stored = conversationsByEngine.get(engine);
		if (!stored) continue;
		merged.push(...stored.conversations);
		if (stored.elsewhere) elsewhere.push(...stored.elsewhere);
	}
	merged.sort((a, b) => {
		if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
		return (b.modified ?? 0) - (a.modified ?? 0);
	});
	return { conversations: merged, elsewhere };
}

/** 合并各引擎的项目列表：同路径取最近 `lastUsed` 与已有的名称/沙盒元数据。 */
export function mergeProjectsList(projectsByEngine: ReadonlyMap<EngineId, ProjectSummary[]>): ProjectSummary[] {
	const byPath = new Map<string, ProjectSummary>();
	for (const list of projectsByEngine.values()) {
		for (const p of list) {
			const key = normalizePathKey(p.path);
			if (!key) continue;
			const prev = byPath.get(key);
			if (!prev) {
				byPath.set(key, p);
			} else {
				byPath.set(key, {
					path: prev.path || p.path,
					lastUsed: Math.max(prev.lastUsed ?? 0, p.lastUsed ?? 0),
					...(prev.name || p.name ? { name: prev.name ?? p.name } : {}),
					...(prev.sandbox || p.sandbox ? { sandbox: prev.sandbox ?? p.sandbox } : {}),
				});
			}
		}
	}
	return Array.from(byPath.values()).sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
}

/** 合并指定工作区下的多引擎历史会话列表：置顶优先，其次按更新时间降序。 */
export function mergeSessionsList(
	sessionsByKey: ReadonlyMap<string, StoredSessions>,
	cwdKey: string,
	cwd?: string,
): { sessions: SessionSummary[]; hasMore: boolean; cwd?: string } {
	const merged: SessionSummary[] = [];
	let hasMore = false;
	let resolvedCwd = cwd;
	for (const entry of sessionsByKey.values()) {
		if (entry.cwdKey !== cwdKey) continue;
		if (!resolvedCwd && entry.cwd) resolvedCwd = entry.cwd;
		if (entry.hasMore) hasMore = true;
		merged.push(...entry.sessions);
	}
	merged.sort((a, b) => {
		if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
		return (b.modified ?? 0) - (a.modified ?? 0);
	});
	return { sessions: merged, hasMore, cwd: resolvedCwd };
}

/** 合并实时搜索结果与持久化索引搜索结果，去重并保留带锚点的结果。 */
export function mergeSearchResults(
	liveResults: readonly SessionSearchResult[],
	indexedResults: readonly SessionSearchResult[],
	fallbackEngine: EngineId,
): SessionSearchResult[] {
	const deduped = new Map<string, SessionSearchResult>();
	const pushResult = (item: SessionSearchResult) => {
		const eng = item.engine ?? fallbackEngine;
		const key = `${eng}:${normalizePathKey(item.path) || item.sessionId || item.path}`;
		const prev = deduped.get(key);
		if (!prev || (item.anchors.length > 0 && prev.anchors.length === 0)) {
			deduped.set(key, { ...item, engine: eng });
		}
	};
	for (const r of liveResults) pushResult(r);
	for (const r of indexedResults) pushResult(r);
	return Array.from(deduped.values()).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
}
