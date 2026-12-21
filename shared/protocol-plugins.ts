/**
 * 插件体系 / 插件 UI 槽位 / 插件面板的跨端协议类型。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */
import type { ChatDecorationSpec } from "./chat-decorations.js";

export interface UiPluginUpdateInfo {
	id: string;
	name?: string;
	version?: string;
	latestVersion?: string | null;
	source: string;
	localSha: string | null;
	remoteSha: string | null;
	updatable: boolean;
	builtin?: boolean;
	error?: string;
}

export interface UiPluginSettingField {
	key: string;
	type: "text" | "password" | "number" | "boolean" | "select" | "secret";
	label: string;
	labelEn?: string;
	default?: string | number | boolean;
	min?: number;
	max?: number;
	options?: (string | UiSelectOption)[];
	optionsFrom?: "models" | "thinkingLevels";
	hint?: string;
	hintEn?: string;
}

export interface PluginRequires {
	hostApi?: number;
	families?: string[];
	plugins?: string[];
}

export interface UiPluginFileHandler {
	id: string;
	extensions: string[];
	priority: number;
	label?: string;
	labelEn?: string;
}

export interface PluginPanelItem {
	id: string;
	title: string;
	hint?: string;
	status: "running" | "done" | "error";
	icon?: string;
	action?: string;
}

export interface PluginPanelGroup {
	pluginId: string;
	pluginName: string;
	items: PluginPanelItem[];
}

export interface UiPluginInfo {
	id: string;
	/** Display name from the manifest (source language: usually Chinese). */
	name: string;
	/** English display name (`manifest.nameEn`); the client picks by UI locale. */
	nameEn?: string;
	version?: string;
	description?: string;
	/** English description (`manifest.descriptionEn`); the client picks by UI locale. */
	descriptionEn?: string;
	homepage?: string;
	hasClient: boolean;
	icon?: string;
	iconSvg?: string;
	error?: string;
	active?: boolean;
	alwaysOn?: boolean;
	/**
	 * 磁盘上的 manifest 版本 ≠ 正在跑的这份代码的版本：内核还没重载它（改了插件文件/热修之后）。
	 * 界面据此提示「重启服务后生效」——否则用户会以为改动没起作用（issue：QQ 插件换成新代码后仍在跑旧逻辑）。
	 */
	staleVersion?: string;
	permissions?: string[];
	netAllowlist?: string[];
	engines?: Record<string, string>;
	peerPlugins?: string[];
	requires?: PluginRequires;
	settingsSchema?: UiPluginSettingField[];
	settingsValues?: Record<string, unknown>;
	settingsSources?: Record<string, "default" | "override" | "stored">;
	isolated?: boolean;
	source?: string;
	wantsDom?: boolean;
	domGranted?: boolean;
	renderers?: string[];
	messageWidgets?: string[];
	/** 聊天正文装饰（manifest.chatDecorations，服务端只做形状归一；客户端 compile 是唯一语义闸门）。 */
	chatDecorations?: ChatDecorationSpec[];
	attachmentCards?: string[];
	composerProviders?: string[];
	fileHandlers?: UiPluginFileHandler[];
	view?: boolean;
	preload?: boolean;
	ui?: UiPluginUi;
	diagnostics?: string[];
	agentTools?: UiPluginAgentTool[];
}

export interface UiPluginAgentTool {
	name: string;
	label?: string;
	description?: string;
}

export type UiSlotId =
	| "topbar.primary"
	| "topbar.overflow"
	| "bottombar"
	| "composer.leading"
	| "composer.actions"
	| "message.actions"
	| "rightpanel.tabs"
	| "bottomdock.tabs"
	| "contextmenu.topbar"
	| "contextmenu.message"
	| "contextmenu.session"
	| "contextmenu.project"
	| "contextmenu.file"
	| "contextmenu.search"
	| "contextmenu.toolcall"
	| "contextmenu.bot"
	| "tool.card.footer"
	| "settings.pages"
	| "leftpanel.projects.actions"
	| "leftpanel.project"
	| "leftpanel.running.actions"
	| "leftpanel.running"
	| "leftpanel.history"
	| "leftpanel.history.actions"
	| "leftpanel.sections"
	| "leftpanel.sessions"
	| "chat.header"
	| "chat.empty"
	| "file.preview.toolbar"
	| "terminal.toolbar"
	| "scm.toolbar"
	| "goalbar.actions"
	| "notice.actions"
	| "tasks.panel"
	| "modal.dialog"
	| "sidebar.left"
	| "sidebar.right"
	| "device.group.header"
	| "device.group.actions"
	| "device.group.workspace";

export type UiSlotCardinality = "list" | "single";

export interface UiSlotSpec {
	slot: UiSlotId;
	cardinality: UiSlotCardinality;
}

export type UiItemKind =
	"view" | "action" | "badge" | "menu" | "page" | "organizer" | "divider" | "toggle" | "input" | "progress" | "select";

export type UiAlign = "start" | "center" | "end";

export interface UiSelectOption {
	value: string;
	label?: string;
	labelEn?: string;
}

export interface UiContribution {
	id: string;
	slot: UiSlotId;
	label: string;
	labelEn?: string;
	icon?: string;
	iconSvg?: string;
	hint?: string;
	hintEn?: string;
	kind?: UiItemKind;
	children?: UiContribution[];
	order?: number;
	align?: UiAlign;
	group?: string;
	hidden?: boolean;
	action?: string;
	view?: string;
	when?: string[];
	badge?: string;
	checked?: boolean;
	value?: string;
	progress?: number;
	options?: UiSelectOption[];
	/** `bare` = 宿主只提供遮罩与叠层，弹窗外壳由插件自己画（无标题栏、无默认关闭键）。 */
	chrome?: UiModalChrome;
	/**
	 * 点击该项时改为打开 `modal.dialog` 槽里 id 为该值的条目（而不是切工作区视图）。
	 * 让「顶栏一个入口 → 弹窗」不必先切页再浮层。
	 */
	opens?: string;
}

export type UiModalChrome = "bare";

export interface UiArrangeOp {
	id: string;
	slot?: UiSlotId;
	hide?: boolean;
	group?: string;
	order?: number;
	align?: UiAlign;
	label?: string;
	hint?: string;
	icon?: string;
	iconSvg?: string;
}

export interface UiLayoutPrefs {
	hidden?: string[];
	shown?: string[];
	order?: string[];
	groups?: Record<string, string>;
	align?: Record<string, UiAlign>;
	labels?: Record<string, string>;
	topbarText?: boolean;
	sideDockFloat?: boolean;
	slots?: Record<string, UiSlotId>;
}

export interface UiPluginUi {
	items: UiContribution[];
	arrange: UiArrangeOp[];
}

export type PluginPermissionFamily =
	| "fs"
	| "fs:read"
	| "fs:write"
	| "ui"
	| "tools"
	| "http"
	| "chat"
	| "llm"
	| "net"
	| "dom"
	| "dom:anchor"
	| "notify"
	| "storage"
	| "secrets";

export interface PluginBusEvent {
	topic: string;
	from?: string;
	payload?: unknown;
}

export interface PluginModelInfo {
	id: string;
	provider: string;
	vision: boolean;
}

export interface PluginStats {
	conversationId?: string;
	tokens: { input: number; output: number; total: number };
	cost: number;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export interface UiPluginCatalogEntry {
	id: string;
	name: string;
	nameEn?: string;
	description?: string;
	descriptionEn?: string;
	icon?: string;
	iconSvg?: string;
	source: string;
	builtin: boolean;
	overridesBuiltin?: boolean;
	homepage?: string;
	origin?: "builtin" | "community" | "custom";
}
