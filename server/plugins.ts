export { PLUGIN_API_VERSION, PluginEffectStack } from "./plugins/contracts.js";
export type { PluginAgentTool, PluginBgTask, PluginCommandDef, PluginEffect } from "./plugins/contracts.js";
export type { PluginLoadScope, PluginMarkerDef, PluginRunEvent } from "./plugins/contracts.js";
export type {
	PluginToolEvent,
	PluginChatRequest,
	PluginChatResult,
	PluginNewChatRequest,
	PluginNewChatResult,
} from "./plugins/contracts.js";
export type { PluginConversationListItem, PluginConversationQuery } from "./plugins/contracts.js";
export type { PluginConversationSnapshot, PluginHost, LoadedPlugin } from "./plugins/contracts.js";
export { syncPluginToolsIntoSession } from "./plugins/session-tools.js";
export { PluginManager } from "./plugins/manager.js";
export { resolvePluginClientFile, resolvePluginSharedFile, PROXY_RESERVED_PREFIXES } from "./plugin-proxy.js";
export { normalizeProxyPrefix, normalizeProxyTarget, matchProxyPrefix } from "./plugin-proxy.js";
