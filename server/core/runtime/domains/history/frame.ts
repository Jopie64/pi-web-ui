import type { SessionListScanState } from "../../session-list-scan.js";
import type {
	ConversationSummary,
	ElsewhereRunning,
	ServerMessage,
	SessionSummary,
} from "../../../../../shared/protocol.js";
import type { ConversationKind } from "../../kernel/conversation/index.js";
import type { NativeCliConversation } from "../../../../../shared/protocol.js";
import { conversationRowKind } from "../../../../../shared/conversation-rows.js";
import { DEFAULT_CONV_TITLE } from "../../agent-formatters.js";
import type { TransportPort } from "../../contracts/ports.js";
import { scanHistory, type HistoryEntry } from "./list.js";

export interface SessionsFrameInput {
	/** 这一帧属于哪个项目目录（客户端据此丢弃过期的帧）。 */
	cwd: string;
	entries: readonly HistoryEntry[];
	/** 还有没返回的会话（被 `limit` 截过）：帧里带 `hasMore: true`，客户端继续拿下一页。 */
	hasMore?: boolean;
	/** 钉子查询（按会话归属的 cwd + 转录路径）：给了才写 `pinned`，不给就不编造。 */
	isPinned?(cwd: string, sessionFile: string): boolean;
}

export interface RefreshSessionsInput {
	/** 扫哪个目录（`HistoryRoots.resolveFor().root`）。 */
	root: string;
	/** 扁平根时按 cwd 归属过滤（`HistoryRoots.resolveFor().matchCwd`）；缺省 = 这个目录只属于这个项目。 */
	matchCwd?: string;
	cwd: string;
	transport: TransportPort;
	/** 上一轮的续扫状态：给了就只读各文件新增部分。 */
	state?: ReadonlyMap<string, SessionListScanState>;
	limit?: number;
	/** 按 mtime 看前 N 条之外多看几条（前 N 条里 cwd 对不上的条目才不会被当成「就是这些了」）。 */
	scanOverscan?: number;
	/** 钉子查询（`client-state` 按会话归属 cwd 记账）；缺省 = 帧里不带 `pinned`。 */
	isPinned?(cwd: string, sessionFile: string): boolean;
	/**
	 * 出帧前最后一次裁决（缺省 = 总是发）：同一项目并发扫盘时，新扫描已经把答案发出去，
	 * 旧扫描后到的帧就不能再覆盖（否则行集合/标题/条数会跟着后到的早晚抖）。
	 */
	isCurrent?(): boolean;
}

export interface RefreshSessionsResult {
	entries: HistoryEntry[];
	/** 本轮的状态，下轮原样传回即可增量续扫。 */
	states: ReadonlyMap<string, SessionListScanState>;
	/**
	 * 这一轮**没读到**目录（权限 / 挂载抖动 / 目录被删 / 解析出的根不对）：`entries` 是「未知」，
	 * 不是「这个项目没有历史」。空帧是**权威答案**（客户端收到会整片清掉已渲染的行），所以这种轮次
	 * 一个字都不能发 —— 那条判断只能由这里做，别让每个调用点自己记得（`list.ts` 的 `skipped` 单源）。
	 */
	skipped: boolean;
	/** 真把帧发出去了（调用方据此决定要不要记账 / 哪些结果还算数）。 */
	sent: boolean;
}

/**
 * `HistoryEntry` → 协议里的 `SessionSummary`：列表行只需要标题 / 条数 / 时间 / 路径。
 * `sessionId` / `source` / `pinned` 这类控件字段不在这里编造，缺了就不写（协议里都是可选的）。
 * 全局检索结果（`session_search_results`）用的是同一份形状：一份历史条目只有一种摘要写法。
 */
export function sessionSummaryOf(
	entry: HistoryEntry,
	isPinned?: (cwd: string, sessionFile: string) => boolean,
): SessionSummary {
	return {
		path: entry.sessionFile,
		name: entry.title,
		displayName: entry.title,
		firstMessage: entry.title,
		messageCount: entry.messageCount,
		modified: entry.updatedAt,
		// 左栏顺序专用：`modified` 是「最近活动」，引擎输出会把它推高，不能拿来排序。
		...(entry.editedAt ? { editedAt: entry.editedAt } : {}),
		cwd: entry.cwd,
		// CLI 转录要带引擎配置：左栏靠它把这一行当 CLI 行（reconnect / stop / 相位都得先认出它是 CLI）。
		...(entry.nativeCli ? { nativeCli: entry.nativeCli } : {}),
		...(entry.channel ? { channel: entry.channel } : {}),
		// 子代理家谱（子会话转录里的 `keel/subagent-link`）：历史行也带父子边，重启后能认亲。
		...(entry.subagentParentSessionFile ? { subagentParentSessionFile: entry.subagentParentSessionFile } : {}),
		...(entry.subagentParentSessionId ? { subagentParentSessionId: entry.subagentParentSessionId } : {}),
		...(typeof entry.subagentDepth === "number" ? { subagentDepth: entry.subagentDepth } : {}),
		...(typeof entry.subagentChildCount === "number" && entry.subagentChildCount > 0
			? { subagentChildCount: entry.subagentChildCount }
			: {}),
		...(isPinned?.(entry.cwd, entry.sessionFile) ? { pinned: true } : {}),
	};
}

export function buildSessionsFrame(input: SessionsFrameInput): ServerMessage {
	return {
		type: "sessions",
		sessions: input.entries.map((entry) => sessionSummaryOf(entry, input.isPinned)),
		cwd: input.cwd,
		...(input.hasMore ? { hasMore: true } : {}),
	};
}

/** 扫一遍项目会话目录就推一帧 `sessions`：通道已关时不发，但照样把状态交回去。 */
export async function refreshSessions(input: RefreshSessionsInput): Promise<RefreshSessionsResult> {
	const scanned = await scanHistory({
		root: input.root,
		state: input.state,
		limit: input.limit,
		...(input.scanOverscan !== undefined ? { scanOverscan: input.scanOverscan } : {}),
		...(input.matchCwd ? { matchCwd: input.matchCwd } : {}),
	});
	// 读不到 ≠ 没有：`skipped` 轮次不发帧，让客户端按「超时 / 重试」处理（未知状态必须能重来）。
	// `isCurrent`：并发扫盘的旧帧不能覆盖新帧（缺省总是发）。
	const sent = !scanned.skipped && !input.transport.isClosed() && (input.isCurrent?.() ?? true);
	if (sent) {
		// `hasMore` 只能用「过滤后、截断前」的总数：`states` 也含不属于本项目的条目。
		const hasMore = scanned.entries.length < scanned.total;
		input.transport.send(
			buildSessionsFrame({
				cwd: input.cwd,
				entries: scanned.entries,
				hasMore,
				...(input.isPinned ? { isPinned: input.isPinned } : {}),
			}),
		);
	}
	return { entries: scanned.entries, states: scanned.states, skipped: scanned.skipped, sent };
}

/** 本进程一个对话的行事实（`ConversationMeta` + 已开会的会话统计）：帧只读这些，不碰 SDK。 */
export interface ConversationFrameFact {
	id: string;
	title: string;
	cwd: string;
	kind: ConversationKind;
	parentId?: string;
	sessionId?: string;
	sessionFile?: string;
	messageCount: number;
	isStreaming: boolean;
	completionPending?: boolean;
	hasQuestion?: boolean;
	thinkingLevel?: string;
	updatedAt?: number;
	/** 已有历史行代表它（`conversationRowKind` 的判据）：缺省 `false` = 宁可多一行，不让对话凭空消失。 */
	hasHistoryRow?: boolean;
	/** 临时对话（不落盘）：一直占「运行的对话」一行，转正后才交给历史行。 */
	isEphemeral?: boolean;
	/** 带家谱的持久子会话（`kind: "child"` + `parentId`）：固定占一行（见 `conversationRowKind`）。 */
	subagentChild?: boolean;
	/** 挂着跨引擎子代理的父对话：固定占一行（子行在别的引擎的会话表里，父行不能被历史行顶掉）。 */
	externalSubagentParent?: boolean;
	/**
	 * CLI 对话的实时投影（配置 / 终端 id / 状态）：左栏靠它把运行中的 CLI 行画成在跑 / 等你回话。
	 * 不是 CLI 对话就不给（不编默认相位）。
	 */
	nativeCli?: NativeCliConversation;
	channel?: string;
	botId?: string;
	botName?: string;
}

/** 运行列表的内存态（老树 `conv.pinned`）：由 `domains/sessions/pins` 合流后交进来。 */
export interface ConversationFrameState {
	pinned: boolean;
}

export interface ConversationsFrameInput {
	/** 本进程的对话（注册表序，帧里按这个顺序出）。 */
	conversations: readonly ConversationFrameFact[];
	/** 当前活动对话（老树 `activeId`，无活动对话时是空串）。 */
	activeId: string;
	/** 运行列表内存态：缺省 = 未钉住、未列入。 */
	stateOf?(conversationId: string): ConversationFrameState | undefined;
	/** 其它设备 / 客户端上正在跑的对话（宿主知道）：不给就不出这个键。 */
	elsewhere?: readonly ElsewhereRunning[];
}

/**
 * 运行列表的入选判定：仅保留需要向客户端传递实时状态或尚未落盘的对话，
 * 不再维护「打开列表（listed）」语义。
 */
function inRunningList(fact: ConversationFrameFact, _state: ConversationFrameState, activeId: string): boolean {
	// 临时对话是用户显式开的「草稿对话」：切走之后也继续占一行，直到转正（有转录）或被关掉。
	if (fact.isEphemeral) return true;
	if (fact.isStreaming || fact.completionPending || fact.hasQuestion) return true;
	if (fact.nativeCli) return true;
	// 一次性子代理固定占一行（它不会有历史行）；`parentId` 是树边，不靠它出行。
	if (fact.kind === "subagent") return true;
	// 带家谱的持久子会话（`child` + `parentId`）也固定占一行：落盘了但仍挂在父对话下面，
	// 若让它走历史行，父子关系在左栏就丢了（`rowKind` 见 `conversationRowKind`）。
	if (fact.subagentChild === true) return true;
	// 挂着跨引擎子代理的父对话：也固定占一行（子行在别的引擎的会话表里，父行不能被历史行顶掉）。
	if (fact.externalSubagentParent === true) return true;
	if (fact.id !== activeId) return false;
	// 新开的空白对话（尚未落盘）在当前激活时暂占一行
	if (!fact.sessionFile) return true;
	if (fact.botId) return true;
	if (fact.title !== DEFAULT_CONV_TITLE) return true;
	return fact.messageCount > 0;
}

/** 一条对话 → `ConversationSummary`：控件字段缺了就不写（协议里都是可选的），不编造。 */
function summaryOfConversation(
	fact: ConversationFrameFact,
	state: ConversationFrameState,
	forceOpen: boolean,
): ConversationSummary {
	const isSubagent = fact.kind === "subagent";
	return {
		id: fact.id,
		title: fact.title,
		cwd: fact.cwd,
		messageCount: fact.messageCount,
		isStreaming: fact.isStreaming,
		isSubagent,
		independent: true,
		...(fact.nativeCli ? { nativeCli: fact.nativeCli } : {}),
		...(fact.channel ? { channel: fact.channel } : {}),
		// 行归属单源：客户端不要再按 sessionFile / pinned 猜（猜错就是重复行）。
		rowKind: conversationRowKind({
			isStreaming: fact.isStreaming,
			completionPending: fact.completionPending,
			hasQuestion: fact.hasQuestion,
			isSubagent,
			subagentChild: fact.subagentChild === true,
			pinned: state.pinned,
			isEphemeral: fact.isEphemeral === true,
			hasHistoryRow: fact.hasHistoryRow === true,
			forceOpen,
		}),
		...(fact.isEphemeral ? { isEphemeral: true as const } : {}),
		...(fact.parentId ? { parentId: fact.parentId } : {}),
		// 持久子会话标记（客户端拿它把子会话的 × 换成「删除会话」）。
		...(fact.subagentChild === true ? { subagentChild: true as const } : {}),
		...(fact.completionPending ? { completionPending: true as const } : {}),
		...(fact.hasQuestion ? { hasQuestion: true as const } : {}),
		...(fact.sessionId ? { sessionId: fact.sessionId } : {}),
		...(fact.sessionFile ? { sessionFile: fact.sessionFile } : {}),
		...(fact.botId ? { botId: fact.botId } : {}),
		...(fact.botName ? { botName: fact.botName } : {}),
		...(fact.thinkingLevel ? { thinkingLevel: fact.thinkingLevel } : {}),
		// 先出现的位置是「用户创作时间」：两个行族（运行行 / 历史行）排序只看它，见 `conversation-order.ts`。
		...(fact.updatedAt ? { modified: fact.updatedAt, editedAt: fact.updatedAt } : {}),
		...(state.pinned ? { pinned: true as const } : {}),
	};
}

/**
 * `conversations` 帧（左侧「运行的对话」）：在原有 `sessions` 帧边上补**钉住 / listed** 语义，
 * 不另开一份列表形状——行归属仍由 `conversationRowKind` 裁定，`pinned` 来自运行列表内存态。
 *
 * 入选集合 = 老 `shownInRunningList` ∪「已入选对话的父行」（子代理要挂到父行下面，父行即使
 * 没内容也得占一行，那一行用 `forceOpen` 强制 `open`）。
 */
export function buildConversationsFrame(input: ConversationsFrameInput): ServerMessage {
	const stateOf = (id: string): ConversationFrameState => input.stateOf?.(id) ?? { pinned: false };
	const visible = new Set<string>();
	const parents = new Set<string>();
	for (const fact of input.conversations) {
		if (!inRunningList(fact, stateOf(fact.id), input.activeId)) continue;
		visible.add(fact.id);
		if (fact.parentId) parents.add(fact.parentId);
	}
	const conversations: ConversationSummary[] = [];
	for (const fact of input.conversations) {
		const forced = parents.has(fact.id) || fact.externalSubagentParent === true;
		if (!forced && !visible.has(fact.id)) continue;
		conversations.push(summaryOfConversation(fact, stateOf(fact.id), forced));
	}
	const elsewhere = input.elsewhere ?? [];
	return {
		type: "conversations",
		conversations,
		activeId: input.activeId,
		...(elsewhere.length > 0 ? { elsewhere: [...elsewhere] } : {}),
	};
}

/** 推一帧 `conversations`：通道已关时只算不发送（状态照样返回给调用方）。 */
export function pushConversations(input: ConversationsFrameInput & { transport: TransportPort }): ServerMessage {
	const frame = buildConversationsFrame(input);
	if (!input.transport.isClosed()) input.transport.send(frame);
	return frame;
}
