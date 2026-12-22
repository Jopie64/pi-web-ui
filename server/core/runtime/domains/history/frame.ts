import type { SessionListScanState } from "../../session-list-scan.js";
import type { SessionSummary } from "../../../../../shared/protocol.js";
import type { ConversationKind } from "../../kernel/conversation/index.js";
import type { NativeCliConversation } from "../../../../../shared/protocol.js";
import type { TransportPort } from "../../contracts/ports.js";
import { scanHistory, type HistoryEntry } from "./list.js";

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
	/**
	 * 通过前最后一次裁决（缺省 = 总是通过）：同一项目并发扫盘时，新扫描已经把答案交出去，
	 * 旧扫描后到的结果就不能再覆盖（否则行集合/标题/条数会跟着后到的早晚抖）。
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
	/**
	 * 本轮扫描结果有效且可交付（未 skipped、通道未关、被 `isCurrent` 放行）。
	 * 旧 `sessions` 帧已停发；调用方据此决定要不要发 `session_rows` 与代次记账。
	 */
	sent: boolean;
	/** 还有没交出来的行（被 `limit` 截过；`session_rows` 的 `hasMore` 与之一脉相承）。 */
	hasMore: boolean;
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
		...(isPinned?.(entry.cwd, entry.sessionFile) ? { pinned: true } : {}),
	};
}

/**
 * 扫一遍项目会话目录并交回本轮结果：旧 `sessions` 帧已停发，调用方据 `sent` / `entries` /
 * `hasMore` 发 `session_rows`；通道已关 / 被更新扫描顶掉 / 读不到目录时 `sent=false`，状态照样交回。
 */
export async function refreshSessions(input: RefreshSessionsInput): Promise<RefreshSessionsResult> {
	const scanned = await scanHistory({
		root: input.root,
		state: input.state,
		limit: input.limit,
		...(input.scanOverscan !== undefined ? { scanOverscan: input.scanOverscan } : {}),
		...(input.matchCwd ? { matchCwd: input.matchCwd } : {}),
	});
	// 读不到 ≠ 没有：`skipped` 轮次不可交付（`entries` 是「未知」不是空历史），
	// 让调用方按「超时 / 重试」处理（未知状态必须能重来）。
	// `isCurrent`：并发扫盘的旧结果不能覆盖新结果（缺省总是通过）。
	const sent = !scanned.skipped && !input.transport.isClosed() && (input.isCurrent?.() ?? true);
	// `hasMore` 只能用「过滤后、截断前」的总数：`states` 也含不属于本项目的条目。
	const hasMore = scanned.entries.length < scanned.total;
	return { entries: scanned.entries, states: scanned.states, skipped: scanned.skipped, sent, hasMore };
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
