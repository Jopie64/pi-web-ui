/**
 * 技能 / 扩展清单的跨端协议类型。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */

export interface UiSkillInfo {
	name: string;
	description: string;
	enabled: boolean;
}

export interface UiExtensionInfo {
	id: string;
	name: string;
	path: string;
	enabled: boolean;
}

/** #885 T1：扩展统一清单条目（三类来源统一 shape，只读）。 */
export type UiExtensionInventorySource = "cli" | "webui" | "external";

/** #885 健康探测：仅读聚合，不建新连接。online=运行中，offline=离线，error=异常，stopped=已停用，unknown=未知。 */
export type UiExtensionInventoryHealth = "online" | "offline" | "error" | "stopped" | "unknown";

export interface UiExtensionInventoryEntry {
	name: string;
	source: UiExtensionInventorySource;
	enabled: boolean;
	version?: string;
	description?: string;
	error?: string;
	/** cli 内置隐藏扩展不可单独启停时为 false，前端置灰（T3，绝不静默跳过）。 */
	switchable?: boolean;
	/** #885 健康状态：external 由 listMcpServers status/error/enabled 只读映射；cli/webui 缺席为 undefined。 */
	health?: UiExtensionInventoryHealth;
	/** #885 MCP 工具数（listMcpServers tools.length 只读透出）。 */
	toolCount?: number;
}

export type * from "./protocol-settings.js";
