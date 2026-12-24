/**
 * 会话行协议（一条会话 = 一行 = 一个 `SessionRow`）。
 *
 * 设计稿：`design/2026-12-22-session-row-unification.md`。
 *
 * 与旧的双帧模型（`conversations` 行 + `sessions` 行，再靠 `rowKind` 裁定谁来画）的区别：
 * 「打开 / 历史」不是两种行，而是同一行的三个独立属性 —— `persisted`（盘上有转录）、
 * `resident`（内存里装着：有驱动 / 有租约）、`activity`（正在跑 / 排队 / 提问 / 未读）。
 * 因此这里**没有** `rowKind`，也**没有** `hasHistoryRow` / `forceOpen` / `loaded`。
 */
import type { EngineId } from "./protocol.js";
import type { NativeCliConfig, NativeCliConversation } from "./protocol-native-cli.js";

/** 会话的稳定身份：`engine` + 引擎内的稳定 id（pi = 转录 uuid；universal = 对话 id）。 */
export interface SessionKey {
	engine: EngineId;
	id: string;
}

/** 运行态叠加（都缺省 = 空闲）。「当前在看哪条」是客户端本地状态，不在这里。 */
export interface SessionActivity {
	streaming?: boolean;
	/** 排队 / 收尾中（`completionPending`）。 */
	pending?: boolean;
	/** 待回答的提问（原文首题；不知道原文时为空串）。 */
	question?: string;
	/** 待回答提问的 id（`questionId`；不知道就不带，客户端按它去重/忽略横幅）。 */
	questionId?: string;
	unread?: boolean;
	/** 这条会话被另一个客户端 / 席位持有（owner 标识）。 */
	elsewhere?: string;
	/** 持有方当前已离线（仅用于显示「离线」提示）。 */
	elsewhereOffline?: boolean;
}

/** 血缘：`parent` / `depth` 只在自己是子会话时才有；`childCount` 由服务端反查一次算好。 */
export interface SessionLineage {
	parent?: SessionKey;
	depth: number;
	childCount: number;
}

export interface SessionBadges {
	channel?: string;
	/** 原生 CLI 会话的启动配置（旧 `SessionSummary.nativeCli` 同一份）：行要按它画 CLI 相位 / 终端。 */
	nativeCli?: NativeCliConfig;
	/** 驻留 CLI 会话的**实时相位**（终端 id / 状态；旧 `ConversationSummary.nativeCli` 同一份）。 */
	nativeCliLive?: NativeCliConversation;
	readOnly?: boolean;
	/** 子代理的预设名（旧 `ConversationSummary.agentPreset`；通用引擎 = `subagentType`）。 */
	agentPreset?: string;
	/** 子代理失败原因（旧 `ConversationSummary.error`）。 */
	error?: string;
	/** 私聊会话绑定的 Bot（旧 `ConversationSummary.botId/botName`）。 */
	botId?: string;
	botName?: string;
	/** 子代理完成证据的裁决（旧 `ConversationSummary.subagentVerdict`；`pass` 不占位）。 */
	subagentVerdict?: "pass" | "partial" | "unverified" | "blocked";
	forkFrom?: SessionKey;
	handoffFrom?: SessionKey;
}

/** 侧栏要画的一行。 */
export interface SessionRow {
	key: SessionKey;
	/** 归属项目（cwd）：行自带项目，不再靠旁表反查。 */
	project: string;
	title: string;
	displayName: string;
	firstMessage: string;
	messageCount: number;
	/** 最近活动时间：只用于展示「多久没动静」。 */
	modified: number;
	/** 用户创作时间：排序唯一键（`web/src/conversation-order.ts`）；缺省回落 `modified`。 */
	editedAt?: number;
	pinned: boolean;
	/**
	 * 驻留会话在引擎里的**句柄 id**（pi = 对话 id `c-N`）：只在 `resident` 时有意义。
	 * 过渡字段：旧客户端命令（`switch_conversation` / `dismiss_conversation`）与激活态
	 * （`activeConversationId`）还认它；P2 统一成 `session_command{key}` 后删除。
	 */
	handleId?: string;
	/**
	 * 会话在引擎存储里的地址：pi = 转录文件路径（`.jsonl`）；universal 的地址就是 `key.id`（省略）。
	 * 给「在文件夹中显示 / 复制路径 / 原生 CLI 终端绑定」这类要真地址的 UI 用；**不是**身份。
	 */
	address?: string;
	/** 盘上有转录；`false` = 纯内存草稿（空白对话 / 一次性子代理）。 */
	persisted: boolean;
	/** 用户显式创建的临时草稿（不落盘）；与 `persisted` 正交：普通新对话未落盘也不是临时对话。 */
	ephemeral?: boolean;
	/** 在内存里（有驱动 / 有租约）。服务端淘汰与租约用；不下发成「打开」徽标。 */
	resident: boolean;
	activity: SessionActivity;
	lineage?: SessionLineage;
	badges?: SessionBadges;
}

/** 会话命令（P2 统一切换；P0 先落协议类型）。 */
export type SessionCommandOp = "open" | "close" | "delete" | "rename" | "pin" | "unpin";

export interface SessionCommand {
	type: "session_command";
	key: SessionKey;
	op: SessionCommandOp;
	/** `rename` 用。 */
	name?: string;
	/** `pin` / `unpin` 可省略（缺省 = 按 op 决定）。 */
	pinned?: boolean;
}

/** 构造 `SessionKey`（id 只做 trim，不做大小写归一：展示要用原样）。 */
export function sessionKeyOf(engine: EngineId, id: string): SessionKey {
	return { engine, id: id.trim() };
}

/** Map / Set 用的稳定字符串键：engine + 小写 id（id 判等大小写不敏感，与既有身份口径一致）。 */
export function sessionKeyId(key: SessionKey): string {
	return `${key.engine}:${key.id.trim().toLowerCase()}`;
}

export function sameSessionKey(a: SessionKey | undefined, b: SessionKey | undefined): boolean {
	return Boolean(a && b && a.engine === b.engine && a.id.trim().toLowerCase() === b.id.trim().toLowerCase());
}

/**
 * 还没被命名过的默认标题（引擎按首条用户消息改写标题之前的样子）。
 * 单源：左栏「空白对话不出行」的判定（`app/conversation-content.ts`）、universal 席位的行判定都读它。
 */
export function isDefaultConversationTitle(title?: string): boolean {
	const t = (title ?? "").trim();
	return !t || t === "新对话" || t === "New chat" || t === "New Chat" || t === "对话" || t === "Chat";
}

/** 行是否有可展示内容（空白草稿 / 一次性子代理只在内存里，但仍是一行）。 */
export function isBlankSessionRow(row: Pick<SessionRow, "title" | "messageCount" | "persisted">): boolean {
	const t = row.title.trim();
	const defaultTitle = !t || t === "新对话" || t === "New chat" || t === "New Chat" || t === "对话" || t === "Chat";
	return defaultTitle && row.messageCount === 0 && !row.persisted;
}
