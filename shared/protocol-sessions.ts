import type { NativeCliConfig } from "./protocol-native-cli.js";
import type { EngineId } from "./protocol.js";

export interface SessionSummary {
	engine?: EngineId;
	nativeCli?: NativeCliConfig;
	path: string;
	sessionId?: string;
	cwd?: string;
	name?: string;
	displayName?: string;
	firstMessage: string;
	messageCount: number;
	/** 最近活动时间（引擎输出、工具结果也算）：只用于展示「多久没动静」。 */
	modified: number;
	/**
	 * 用户创作时间：最后一条**用户消息**（或带时间的改名）的时刻，引擎自己的输出不算。
	 * 左栏的顺序只认它（`web/src/conversation-order.ts`）；缺省回落 `modified`。
	 */
	editedAt?: number;
	source?: "web" | "tui";
	pinned?: boolean;
	unread?: boolean;
	parentSessionPath?: string;
	/** 子代理家谱（`keel/subagent-link`）：历史行也带父子边。 */
	subagentParentSessionFile?: string;
	subagentParentSessionId?: string;
	subagentDepth?: number;
	/** 父会话自己的子代理登记数（`keel/subagent-child`）。 */
	subagentChildCount?: number;
	/** 渠道插件 ID（`keel/channel` 转录标记）：左栏行据此显示 QQ / 微信等渠道标签。 */
	channel?: string;
}

export interface MessageAnchor {
	role: string;
	timestamp: number;
}

export interface SessionSearchResult extends SessionSummary {
	anchors: MessageAnchor[];
}

export interface SandboxInfo {
	id: string;
	name: string;
	path: string;
	sourcePath?: string;
	ephemeral: boolean;
	createdAt: number;
}

export interface SandboxDiffView {
	requestId?: string;
	expectedRevision?: string;
	sandboxId: string;
	path: string;
	sourcePath?: string;
	added: string[];
	modified: string[];
	deleted: string[];
	unchangedCount: number;
	error?: string;
}

export interface LinkedWorktreeEntry {
	path: string;
	branch?: string;
	isCurrent?: boolean;
	isMain?: boolean;
	isDirty?: boolean;
	uncommittedCount?: number;
	aheadCount?: number;
}

export interface WorktreeInfo {
	isLinkedWorktree: boolean;
	currentPath: string;
	branch?: string;
	mainPath: string;
	mainBranch?: string;
	linkedWorktrees: LinkedWorktreeEntry[];
}

export interface ProjectSummary {
	path: string;
	lastUsed: number;
	name?: string;
	sandbox?: SandboxInfo;
}
