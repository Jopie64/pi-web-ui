/** 插件契约的共享原语与常量（单源）：宿主能力端口在 host-contract.ts，这里只做单向再导出，禁止反向 import 入口。 */
import type { PluginAgentTool, PluginConversationSnapshot } from "../core/runtime/contracts/plugin.js";
export type { PluginAgentTool, PluginConversationSnapshot };
export type {
	PluginChatRequest,
	PluginConversationQuery,
	PluginNewChatRequest,
} from "../core/runtime/contracts/plugin.js";
export type { ConversationDeliveryPayload, ConversationDeliverySpec } from "../core/runtime/contracts/plugin.js";
export type { PluginRunEvent } from "../core/runtime/contracts/plugin.js";
export type { GateRecord, LoadedPlugin, PluginBgTask, PluginToolEvent, Sender } from "./loaded-plugin.js";
export type { PluginChatResult, PluginCommandDef, PluginNewChatResult } from "./host-contract.js";
export type { PluginConversationListItem, PluginHost, PluginMarkerDef } from "./host-contract.js";
/** 对话快照的插件侧深拷贝：保证插件拿到独立副本，改不到宿主状态。 */
export function copySnapshotForPlugins(snap: PluginConversationSnapshot): PluginConversationSnapshot {
	return {
		...snap,
		messages: snap.messages.map((m) => {
			try {
				return structuredClone(m);
			} catch {
				try {
					return JSON.parse(JSON.stringify(m)) as typeof m;
				} catch {
					return { ...m };
				}
			}
		}),
	};
}
/** 加载作用域：`all` 全部插件（首个客户端 attach / 手动扫描）；`alwaysOn` 仅 manifest.alwaysOn === true 的常驻插件（宿主启动时，无 WS 连接）。 */
export type PluginLoadScope = "all" | "alwaysOn";
export const PLUGIN_API_VERSION = 2;
export type AgentToolTable = Map<string, PluginAgentTool>;
export { PluginEffectStack, type PluginEffect } from "./effect-stack.js";
