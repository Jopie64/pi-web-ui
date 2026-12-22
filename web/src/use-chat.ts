export { useChat } from "./features/chat/use-chat";
export { reducer, reducer as _chatReducerForTest } from "./state/chat/reducer";
export type {
	Action,
	CatalogSyncState,
	ChatState,
	ConnStatus,
	Notice,
	PluginInstallInspectState,
	PluginJobState,
	PresetCatalogState,
	PresetExportState,
	PresetImportState,
	PresetShareState,
	TerminalMeta,
	UpdateAllItem,
	WorkspaceTransitionState,
} from "./state/chat/types";
export {
	_resetClientIdCacheForTest,
	clearLastCwdIfMatches,
	getClientId,
	logUnknownServerMessage,
	readLastCwd,
	writeLastCwd,
} from "./state/chat/client-id";
export {
	isProjectPendingRemoval,
	markProjectRemoved,
	readCachedProjects,
	readRemovedProjectKeys,
	reconcileRemovedProjects,
	unmarkProjectRemoved,
	writeCachedProjects,
} from "./state/chat/project-removal";
export { normalizeSessionPathKey, wsUrl } from "./state/chat/session-cache";
