import type { QueuedPromptAttachment } from "./protocol-attachments.js";

export interface CommandDef {
	name: string;
	command: string;
	cwd?: string;
}

export type NativeCliPreset = import("./engine-catalog.js").NativeCliEngineId | "custom";

export interface NativeCliDiscoveryResult {
	target: "local" | "ssh";
	cwd: string;
	clis: Array<{ preset: NativeCliPreset; available: boolean; executable?: string; error?: string }>;
	persistence?: { available: boolean; error?: string };
}

export interface NativeCliStatus {
	phase:
		"starting" | "running" | "working" | "waiting_input" | "waiting_approval" | "disconnected" | "exited" | "error";
	updatedAt: number;
	lastActivityAt?: number;
	activity?: "working" | "idle" | "waiting_input" | "waiting_approval";
	sessionId?: string;
	resumable?: boolean;
	persistent?: boolean;
	nativeEvents?: boolean;
	exitCode?: number | null;
	error?: string;
}

export interface NativeCliConversation {
	config: NativeCliConfig;
	terminalId: string;
	status?: NativeCliStatus;
}

export interface NativeCliConfig {
	preset: NativeCliPreset;
	executable?: string;
	args?: string[];
	keepAlive?: boolean;
	model?: { provider: string; id: string };
}

/**
 * 「我的 CLI」：用户存下来的**自定义 CLI 启动配置**。
 * 存的是可执行文件 + 参数，不是会话：点一下按同一份配置开一个新 CLI 对话（`new_cli_chat`）。
 * 落盘单源 `server/custom-cli-store.ts`，读写走 HTTP（`/api/custom-clis`），不进会话快照。
 */
export interface SavedCustomCli {
	id: string;
	/** 下拉里显示的名字（默认取可执行文件名）。 */
	name: string;
	executable: string;
	args: string[];
	createdAt: number;
	updatedAt: number;
}

export interface TerminalInfo {
	id: string;
	title: string;
	cwd: string;
	cols: number;
	rows: number;
	running: boolean;
	exitCode: number | null;
	command?: CommandDef;
	nativeCli?: NativeCliConfig;
	agentBash?: boolean;
	ownerKind?: "client" | "conversation";
}

export interface SlashCommandInfo {
	name: string;
	description?: string;
	descriptionEn?: string;
	argumentHint?: string;
	argumentHintEn?: string;
	source: "builtin" | "extension" | "prompt" | "skill" | "plugin";
}

/** 随消息上传的内联材料（base64）：**只在线上瞬态存在**，服务端落盘后规格里只留路径。 */
export interface MaterialBlob {
	name?: string;
	mimeType?: string;
	/** base64 */
	data: string;
}

export interface QueuedPromptItem {
	id: string;
	clientId?: string;
	text: string;
	attachments?: QueuedPromptAttachment[];
	createdAt?: number;
}
