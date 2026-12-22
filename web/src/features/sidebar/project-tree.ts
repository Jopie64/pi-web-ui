import { buildConversationRows, groupConversations, type ConvRowItem } from "../../conv-groups";
import { conversationOrder, conversationOrderScope } from "../../conversation-order";
import { nativeCliRowState } from "../../native-cli";
import { SessionIdentityIndex, sessionIdentityKeys, sessionLookupKeys } from "../../session-identity";
import type { ConversationSummary, ElsewhereRunning, ProjectSummary, SessionSummary } from "../../types";
import { isSessionMatchingProject, normalizeSessionPathKey } from "../../use-chat";
import { conversationRowKind } from "../../../../shared/conversation-rows";
import { SESSION_ROWS_DEFAULT } from "./model";

export type RowConv = ConversationSummary & {
	elsewhere?: boolean;
	owner?: string;
	convId?: string;
	hasQuestion?: boolean;
	pseudo?: boolean;
	independent?: boolean;
	ownerOffline?: boolean;
};

export interface HistoryRunningInfo {
	conv: RowConv;
	isStreaming: boolean;
	/** 排队 / 收尾中：有人在干活，但没有可显示的输出（角标是「运行」，不是「输出」）。 */
	completionPending: boolean;
	hasQuestion: boolean;
	hasError: boolean;
	error?: string;
}

export type ProjectBlockDraft =
	| { kind: "conversation"; target: ConversationSummary; rows: ConvRowItem[] }
	| { kind: "session"; target: SessionSummary };

/** 已排好序、带稳定 key 的块（`key` 来自排序单源，React 列表与动画都认它）。 */
export type ProjectTreeBlock = ProjectBlockDraft & { key: number };

/** 左栏内部会话行：附带 `attachHistorySubagentCounts` 算出的家谱后代总数（不给服务端 / 协议）。 */
export type SidebarSessionSummary = SessionSummary & { subagentTotalCount?: number };

export interface ProjectTreeEntry {
	serverHasMore: boolean;
	p: ProjectSummary;
	pNorm: string;
	active: boolean;
	isCollapsed: boolean;
	isLoadingSessions: boolean;
	pRunningRows: ConvRowItem[];
	idleSessions: SidebarSessionSummary[];
	orderedBlocks: ProjectTreeBlock[];
	maxVisible: number;
	hasMore: boolean;
	actuallyRunningCount: number;
	unreadCount: number;
}

type UnreadProbe = { id?: string; sessionId?: string; sessionFile?: string; path?: string };
type CheckUnread = (keys: UnreadProbe) => boolean;

function isSubagentInScope(
	byId: Map<string, ConversationSummary>,
	c: ConversationSummary,
	scopeId: string,
	includeSelf: boolean,
): boolean {
	if (c.id === scopeId) return includeSelf && (byId.get(scopeId)?.isSubagent ?? false);
	let cur: ConversationSummary | undefined = c;
	const seen = new Set<string>();
	while (cur?.parentId) {
		if (cur.parentId === scopeId) return true;
		if (seen.has(cur.parentId)) return false;
		seen.add(cur.parentId);
		cur = byId.get(cur.parentId);
		if (!cur) return false;
	}
	return false;
}

export function finishedSubagentCountFor(
	list: ConversationSummary[],
	activeConversationId: string,
	scopeId?: string,
): number {
	if (!scopeId) return list.filter((c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId).length;
	const byId = new Map(list.map((c) => [c.id, c]));
	return list.filter(
		(c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId && isSubagentInScope(byId, c, scopeId, true),
	).length;
}

export function countScopeSubagents(list: ConversationSummary[], scopeId?: string): number {
	if (!scopeId) return list.filter((c) => c.isSubagent).length;
	const byId = new Map(list.map((c) => [c.id, c]));
	return list.filter((c) => c.isSubagent && isSubagentInScope(byId, c, scopeId, true)).length;
}

export function countRunningSubagentDescendants(list: ConversationSummary[], scopeId?: string): number {
	if (!scopeId) return 0;
	const byId = new Map(list.map((c) => [c.id, c]));
	return list.filter((c) => c.isSubagent && c.isStreaming && isSubagentInScope(byId, c, scopeId, false)).length;
}

export function buildRunningAll(conversations: ConversationSummary[], elsewhere: ElsewhereRunning[]): RowConv[] {
	// 跨端去重只认**跨端也成立**的键（`file:` / 从规范文件名推导的 `sid:`）：`conv:` 是持有方
	// 内部编号，不同客户端会撞号，拿它去重会误吞别人的行。归一化走 `session-identity` 单源：
	// 以前用原始字符串比 `sessionFile`，大小写/反斜杠不同就重复一行。
	const localIdentities = new Set<string>();
	const localCwdTitles = new Set<string>();
	for (const c of conversations) {
		for (const key of sessionIdentityKeys(c)) {
			if (key.startsWith("file:") || key.startsWith("sid:")) localIdentities.add(key);
		}
		localCwdTitles.add(`${normalizeSessionPathKey(c.cwd)}\0${c.title}`);
	}

	const filteredElsewhere: RowConv[] = [];
	const seenKeys = new Set<string>();

	for (const w of elsewhere) {
		if (!w.convId && w.independent !== false) {
			// 没有 `convId` 的旧客户端 / 守护进程行：只能靠转录身份，其次才是「同项目同名」的兜底。
			const identity = w.sessionFile ? sessionIdentityKeys({ sessionFile: w.sessionFile }) : [];
			if (identity.some((key) => localIdentities.has(key))) continue;
			if (localCwdTitles.has(`${normalizeSessionPathKey(w.cwd)}\0${w.title}`)) continue;
		}

		const key = w.convId
			? `conv:${w.owner}:${w.convId}`
			: w.sessionFile
				? `file:${normalizeSessionPathKey(w.sessionFile)}`
				: `title:${normalizeSessionPathKey(w.cwd)}\0${w.title}`;
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);

		const fileKey = w.sessionFile ? normalizeSessionPathKey(w.sessionFile) : undefined;
		const cwdKey = normalizeSessionPathKey(w.cwd);
		const rowId =
			w.convId && w.owner
				? `elsewhere:${w.owner}:${w.convId}`
				: fileKey
					? `elsewhere:${w.owner}:${cwdKey}:${fileKey}`
					: `elsewhere:${cwdKey}:${w.title}${w.owner ? `:${w.owner}` : ""}`;
		const parentRowId = w.isSubagent && w.owner && w.parentId ? `elsewhere:${w.owner}:${w.parentId}` : undefined;

		filteredElsewhere.push({
			id: rowId,
			...(w.engine ? { engine: w.engine } : {}),
			...(w.channel ? { channel: w.channel } : {}),
			title: w.title,
			cwd: w.cwd,
			messageCount: 0,
			isStreaming: w.isStreaming,
			isSubagent: Boolean(w.isSubagent),
			...(parentRowId ? { parentId: parentRowId } : {}),
			elsewhere: true as const,
			pseudo: Boolean(w.pseudo),
			independent: w.independent,
			...(w.forked ? { forked: true as const } : {}),
			ownerOffline: Boolean(w.ownerOffline),
			sessionFile: w.sessionFile,
			...(w.owner && w.convId ? { owner: w.owner, convId: w.convId } : {}),
			...(w.hasQuestion ? { hasQuestion: true as const } : {}),
		});
	}

	const presentRowIds = new Set<string>(conversations.map((c) => c.id));
	for (const c of filteredElsewhere) presentRowIds.add(c.id);
	const keptElsewhere = filteredElsewhere.filter(
		(c) => !c.isSubagent || Boolean(c.parentId && presentRowIds.has(c.parentId)),
	);

	return [...conversations, ...keptElsewhere];
}

export function buildRunningInfoBySession(runningAll: RowConv[]): SessionIdentityIndex<HistoryRunningInfo> {
	const byId = new Map<string, RowConv>();
	const kids = new Map<string, RowConv[]>();
	for (const c of runningAll) {
		byId.set(c.id, c);
	}
	for (const c of runningAll) {
		if (c.parentId && byId.has(c.parentId)) {
			const arr = kids.get(c.parentId) ?? [];
			arr.push(c);
			kids.set(c.parentId, arr);
		}
	}

	const getDescendants = (id: string): RowConv[] => {
		const res: RowConv[] = [];
		const queue = [...(kids.get(id) ?? [])];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const item = queue.shift()!;
			if (visited.has(item.id)) continue;
			visited.add(item.id);
			res.push(item);
			const sub = kids.get(item.id);
			if (sub) queue.push(...sub);
		}
		return res;
	};

	const index = new SessionIdentityIndex<HistoryRunningInfo>();

	for (const c of runningAll) {
		const descendants = getDescendants(c.id);
		// 输出与「排队/收尾」是两种事实，必须分开给：折进 `isStreaming` 后，同一份会话在
		// 运行行（`running`）与历史行（`streaming`）会显示不同的角标（行状态判定单源见 `row-status.ts`）。
		const hasStreaming = descendants.some((d) => d.isStreaming);
		const hasPending = descendants.some((d) => d.completionPending);
		const hasQuestion = descendants.some((d) => Boolean(d.hasQuestion));
		const hasError = descendants.some((d) => Boolean(d.error));

		const isStreaming = Boolean(c.isStreaming || hasStreaming);
		const completionPending = Boolean(c.completionPending || hasPending);
		const question = Boolean(c.hasQuestion || hasQuestion);
		const err = Boolean(c.error || hasError);

		const info: HistoryRunningInfo = {
			conv: c,
			isStreaming,
			completionPending,
			hasQuestion: question,
			hasError: err,
			error: c.errorInfo?.summary ?? c.error,
		};

		index.add(c, info, sessionLookupKeys(c));
	}

	return index;
}

export interface ProjectRowSource {
	p: ProjectSummary;
	pNorm: string;
	/** 本项目从 `conversations` 通道拿到的那一批（已按 cwd 分组）。 */
	pConvsAll: RowConv[];
	/** 本项目的历史会话：`projectSessions[pNorm]`，活动项目可回落到全局 `sessions`。 */
	pRawSessions: SidebarSessionSummary[];
	orderScope: string;
	/** 磁盘上真的有这条历史行（旧服务端的 `hasHistoryRow` 事实来源）。 */
	hasDiskRow: (c: RowConv) => boolean;
	/** 有子行的父身份：父行必须留着（否则子代理行成孤儿）。 */
	isSubagentParent: (id: string) => boolean;
	/** 跨项目共享的「已被某一行代表」索引：只防服务端把同一份转录放进两个项目。 */
	claimed: SessionIdentityIndex<true>;
	collapsedSubagents: Set<string>;
}

export interface ProjectRowSets {
	openRowConvs: RowConv[];
	pRunningRows: ConvRowItem[];
	idleSessions: SessionSummary[];
}

/**
 * 行归属：有引擎的 `rowKind` 就听它的（它知道「真发过哪些历史行」）；
 * 旧服务端没有这个字段时，用**同一个** `conversationRowKind` 规则自己算，唯一需要
 * 客户端补的事实是「这份转录已经由历史行代表」——取「手上有没有这条历史行」。
 * 两条路都只决定 `hasHistoryRow` 这一个输入，归属仍然只有一个函数裁定，并且都 fail-open
 * （宁可多一行，也不让对话凭空消失——历史帧没到 / 失败时不能把行藏起来）。
 * 删除条件：移动端/桌面端与服务器最低支持版本都发过带 `rowKind` 的版本。
 */
function ownsOpenRow(source: ProjectRowSource, c: RowConv): boolean {
	if (c.elsewhere) return true;
	if (c.rowKind !== undefined) return c.rowKind !== "history";
	return (
		conversationRowKind({
			isStreaming: c.isStreaming,
			completionPending: c.completionPending,
			hasQuestion: Boolean(c.hasQuestion),
			isSubagent: c.isSubagent,
			subagentChild: c.subagentChild,
			pinned: c.pinned,
			isEphemeral: c.isEphemeral,
			nativeCli: c.nativeCli,
			hasHistoryRow: source.hasDiskRow(c),
			forceOpen: source.isSubagentParent(c.id),
		}) !== "history"
	);
}

/** 路径 / id 归一化键：家谱匹配同时认大小写不敏感的路径与两种 id 叫法。 */
function subagentKeyPath(value: unknown): string {
	return typeof value === "string" ? value.toLowerCase().replace(/\\/g, "/").trim() : "";
}

type SessionLookupShape = { path?: string; sessionId?: string; id?: string };

function sessionLinkKeysOf(s: SessionLookupShape | undefined): string[] {
	const keys: string[] = [];
	if (!s) return keys;
	if (s.path) {
		keys.push(`f:${subagentKeyPath(s.path)}`);
		// 历史行可能只有转录路径（没有 sessionId/id 字段）：从 `<ts>_<uuid>.jsonl` 里取出 uuid 参与匹配，
		// 跨引擎子对话的 parentId 指向父会话 uuid，才能计入父行徽标。
		const m = String(s.path).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
		if (m?.[1]) keys.push(`id:${m[1].toLowerCase()}`);
	}
	if (s.sessionId) keys.push(`id:${s.sessionId}`);
	if (s.id) keys.push(`id:${s.id}`);
	return keys;
}

/**
 * 历史行带家谱计数：
 * - 挂在父会话/父对话下的持久子会话（`subagentParentSessionFile/Id`）→ 父会话行的“有孩子”徽标与折叠；
 * - 跨引擎子对话行（运行行里的 child，`parentId` 指向历史会话）→ 也计入父历史行徽标。
 * 还负责给每个父会话行写 `__subN` 等价的 `subagentTotalCount`（历史子会话 + 跨引擎子对话）。
 */
export function attachHistorySubagentCounts(
	rows: ConvRowItem[],
	sessions: SidebarSessionSummary[],
	collapsedSubagents: Set<string>,
): SidebarSessionSummary[] {
	const byKey = new Map<string, number[]>();
	for (let i = 0; i < sessions.length; i++) {
		const s = sessions[i];
		if (!s) continue;
		const keys: string[] = [];
		if (s.subagentParentSessionFile) keys.push(`f:${subagentKeyPath(s.subagentParentSessionFile)}`);
		if (s.subagentParentSessionId) keys.push(`id:${s.subagentParentSessionId}`);
		for (const k of keys) {
			const list = byKey.get(k);
			if (list) list.push(i);
			else byKey.set(k, [i]);
		}
	}
	const collectDescendants = (keys: string[]): Set<number> => {
		const seen = new Set<number>();
		const stack: number[] = [];
		for (const k of keys) {
			const list = byKey.get(k);
			if (list) for (const j of list) stack.push(j);
		}
		while (stack.length > 0) {
			const j = stack.pop()!;
			if (seen.has(j)) continue;
			seen.add(j);
			for (const k of sessionLinkKeysOf(sessions[j])) {
				const list = byKey.get(k);
				if (list) for (const j2 of list) stack.push(j2);
			}
		}
		return seen;
	};
	for (const row of rows) {
		const c = row?.c;
		if (!c) continue;
		const keys: string[] = [];
		if (c.id) keys.push(`id:${c.id}`);
		if (c.sessionId) keys.push(`id:${c.sessionId}`);
		if (c.sessionFile) keys.push(`f:${subagentKeyPath(c.sessionFile)}`);
		const seen = collectDescendants(keys);
		if (seen.size > 0) {
			row.hasKids = true;
			row.descendantCount = (row.descendantCount || 0) + seen.size;
			if (collapsedSubagents?.has?.(c.id)) row.isCollapsed = true;
		}
	}
	const convKid = new Map<string, number>();
	for (const row of rows) {
		const c = row?.c;
		if (!c || !c.parentId || (row.depth || 0) > 0) continue;
		convKid.set(c.parentId, (convKid.get(c.parentId) || 0) + 1);
	}
	for (const session of sessions) {
		if (!session) continue;
		const seen = collectDescendants(sessionLinkKeysOf(session));
		let ck = convKid.get(session.sessionId || "") || convKid.get((session as SessionLookupShape).id || "") || 0;
		if (!ck) {
			for (const k of sessionLinkKeysOf(session)) {
				if (!k.startsWith("id:")) continue;
				const v = convKid.get(k.slice(3));
				if (v) {
					ck = v;
					break;
				}
			}
		}
		if (seen.size > 0 || (session.subagentChildCount || 0) > 0 || ck > 0) {
			session.subagentTotalCount = Math.max(seen.size, session.subagentChildCount || 0) + ck;
		}
	}
	return sessions;
}

/** 顶层历史行的可见集合：只数一级会话（子代理行跟着父块走，不占分页名额）。 */
export function visibleHistoryBlocks(
	blocks: ProjectTreeBlock[],
	topVisible: ReadonlySet<SessionSummary>,
): ProjectTreeBlock[] {
	const out = new Set<ProjectTreeBlock>();
	let attached = true;
	for (const block of blocks) {
		if (block.kind === "conversation") {
			out.add(block);
			attached = true;
			continue;
		}
		const t = block.target;
		if (t.subagentParentSessionId || t.subagentParentSessionFile) {
			if (attached) out.add(block);
			continue;
		}
		if (topVisible.has(t)) {
			out.add(block);
			attached = true;
		} else {
			attached = false;
		}
	}
	return blocks.filter((block) => out.has(block));
}

/**
 * 家谱嵌套：历史子会话块 / 跨引擎子对话块 挂到父块后面（父块若在折叠集合里则整组隐藏）。
 * 侧栏是扁平块列表，嵌套关系靠顺序 + 行缩进深度表达；父块保留时整族一起出现。
 */
function nestSubagentBlocks(blocks: ProjectTreeBlock[], collapsed?: Set<string>): ProjectTreeBlock[] {
	const index = new Map<string, number[]>();
	const add = (key: string, idx: number) => {
		const list = index.get(key);
		if (list) list.push(idx);
		else index.set(key, [idx]);
	};
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		const keys = new Set<string>();
		if (b.kind === "conversation") {
			for (const row of b.rows || []) {
				const c = row?.c;
				if (!c) continue;
				if (c.id) keys.add(`id:${c.id}`);
				if (c.sessionId) keys.add(`id:${c.sessionId}`);
				if (c.sessionFile) keys.add(`f:${subagentKeyPath(c.sessionFile)}`);
			}
		} else {
			const t = b.target as SidebarSessionSummary & { id?: string };
			if (t.path) keys.add(`f:${subagentKeyPath(t.path)}`);
			if (t.sessionId) keys.add(`id:${t.sessionId}`);
			if (t.id) keys.add(`id:${t.id}`);
			// 历史行只有 path：从 <ts>_<uuid>.jsonl 里取出会话 uuid，跨引擎子对话的 parentId 才认得上。
			const pm = t.path
				? String(t.path).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
				: null;
			if (pm) keys.add(`id:${pm[1].toLowerCase()}`);
		}
		for (const k of keys) add(k, i);
	}
	const parent = new Array<number>(blocks.length).fill(-1);
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		if (b.kind !== "session") {
			if (b.kind !== "conversation") continue;
			const row = (b.rows || [])[0];
			if (!row) continue;
			const c = row.c as ConversationSummary & { subagentParentSessionId?: string };
			const pid = c.parentId || c.subagentParentSessionId;
			if (!pid) continue;
			const candidates = index.get(`id:${pid}`);
			if (!candidates) continue;
			const p = candidates.find((j) => j !== i && blocks[j] && blocks[j].kind === "session");
			if (p !== undefined) {
				parent[i] = p;
				if (!row.depth) row.depth = 1 + ((blocks[p].target as SidebarSessionSummary).subagentDepth || 0);
			}
			continue;
		}
		const t = b.target;
		const keys: string[] = [];
		if (t.subagentParentSessionFile) keys.push(`f:${subagentKeyPath(t.subagentParentSessionFile)}`);
		if (t.subagentParentSessionId) keys.push(`id:${t.subagentParentSessionId}`);
		for (const k of keys) {
			const list = index.get(k);
			if (!list) continue;
			const p = list.find((j) => j !== i);
			if (p !== undefined) {
				parent[i] = p;
				break;
			}
		}
	}
	// 断开环：父链绕回自己就把这条的父边丢掉。
	for (let i = 0; i < blocks.length; i++) {
		let p = parent[i];
		let steps = 0;
		while (p >= 0 && steps < blocks.length) {
			if (p === i) {
				parent[i] = -1;
				break;
			}
			p = parent[p];
			steps++;
		}
	}
	const children = new Map<number, number[]>();
	for (let i = 0; i < blocks.length; i++) {
		const p = parent[i];
		if (p >= 0) {
			const list = children.get(p);
			if (list) list.push(i);
			else children.set(p, [i]);
		}
	}
	const out: ProjectTreeBlock[] = [];
	const seen = new Set<number>();
	const blocked = new Set<number>();
	const mark = (i: number) => {
		if (blocked.has(i)) return;
		blocked.add(i);
		for (const child of children.get(i) ?? []) mark(child);
	};
	const emit = (i: number) => {
		if (seen.has(i) || blocked.has(i)) return;
		seen.add(i);
		const b = blocks[i];
		out.push(b);
		const kids = children.get(i);
		if (!kids) return;
		const isCollapsed = collapsed?.has?.(
			b.kind === "conversation"
				? ((b.target as ConversationSummary & { id?: string })?.id ?? "")
				: ((b.target as SessionSummary & { path?: string })?.path ?? ""),
		);
		if (isCollapsed) for (const child of kids) mark(child);
		else for (const child of kids) emit(child);
	};
	for (let i = 0; i < blocks.length; i++) if (parent[i] < 0) emit(i);
	for (let i = 0; i < blocks.length; i++) if (!seen.has(i) && !blocked.has(i)) emit(i);
	return out;
}

/**
 * 一个项目的行集合：谁出运行行、谁出历史行、各自按什么顺序。
 * 只读传入的事实 + 排序单源；唯一写的是 `source.claimed`（跨项目去重账）。
 */
export function resolveProjectRows(source: ProjectRowSource): ProjectRowSets {
	// 排序账本由调用方在「已知这是本项目的权威列表」时 observe（预热/缓存帧不算），这里只排。
	const orderedConvs = conversationOrder.sort(source.orderScope, source.pConvsAll, (c) => c, false);
	const openRowConvs = orderedConvs.filter((c) => ownsOpenRow(source, c));
	const pRunningRows = buildConversationRows(openRowConvs, source.collapsedSubagents);

	// 一次建索引（O(m)）：行渲染只查表，不再逐行对 `sessions` 做 `find()`（那是 O(n·m)，
	// 而且会另写一套身份比较）。口径与左栏去重同一份（`session-identity`）。
	const sessionByIdentity = new SessionIdentityIndex<SessionSummary>();
	for (const session of source.pRawSessions) sessionByIdentity.add(session, session);
	for (const row of pRunningRows) {
		const matched = sessionByIdentity.get(row.c);
		if (!matched) continue;
		row.matchedModified = matched.modified;
		if (matched.parentSessionPath) row.parentSessionPath = matched.parentSessionPath;
	}

	for (const c of openRowConvs) source.claimed.add(c, true);

	const idleSessions = conversationOrder.sort(
		source.orderScope,
		source.pRawSessions.filter((s) => {
			if (!isSessionMatchingProject(s, source.p.path)) return false;
			if (source.claimed.has(s)) return false;
			source.claimed.add(s, true);
			return true;
		}),
		(session) => session,
		false,
	);

	attachHistorySubagentCounts(pRunningRows, idleSessions, source.collapsedSubagents);
	return { openRowConvs, pRunningRows, idleSessions };
}

/** 行 → 块：子代理行跟着父块（深度 > 0 且上一块是对话块），随后按时间单源排序并取稳定 key。 */
export function buildProjectBlocks(
	rows: ConvRowItem[],
	idleSessions: SessionSummary[],
	orderScope: string,
	collapsedSubagents?: Set<string>,
): ProjectTreeBlock[] {
	const drafts: ProjectBlockDraft[] = [];
	for (const row of rows) {
		const previous = drafts.at(-1);
		if (row.depth > 0 && previous?.kind === "conversation") previous.rows.push(row);
		else drafts.push({ kind: "conversation", target: row.c, rows: [row] });
	}
	for (const session of idleSessions) drafts.push({ kind: "session", target: session });
	return nestSubagentBlocks(
		conversationOrder
			.sort(orderScope, drafts, (block) => block.target, false)
			.map((block) => ({ ...block, key: conversationOrder.key(orderScope, block.target) })),
		collapsedSubagents,
	);
}

/** 项目头部的两个计数：真的在跑的有几条、未读有几条（未读与「在跑」互斥）。 */
export function countProjectActivity(input: {
	rows: ConvRowItem[];
	pConvsAll: RowConv[];
	openRowConvs: RowConv[];
	idleSessions: SessionSummary[];
	checkUnread: CheckUnread;
}): { actuallyRunning: number; unread: number } {
	// 运行态对话可能统一归在历史行里（`rowKind: "history"`），因此「在跑」计数直接看项目内全部运行态会话。
	const isConvRunning = (c: RowConv) =>
		c.isStreaming ||
		c.hasQuestion ||
		c.completionPending ||
		Boolean(c.nativeCli && nativeCliRowState(c.nativeCli, c.error) === "busy");
	const actuallyRunning = input.pConvsAll.filter(isConvRunning).length;
	const activeRunningKeys = new SessionIdentityIndex<true>();
	for (const c of input.pConvsAll) {
		if (c.isStreaming || c.completionPending) activeRunningKeys.add(c, true);
	}
	const unreadRunning = input.openRowConvs.filter(
		(c) =>
			!c.isStreaming &&
			!c.completionPending &&
			input.checkUnread({ id: c.id, sessionId: c.sessionId, sessionFile: c.sessionFile }),
	).length;
	const unreadHistory = input.idleSessions.filter(
		(s) =>
			!activeRunningKeys.has(s) && input.checkUnread({ sessionId: s.sessionId, sessionFile: s.path, path: s.path }),
	).length;
	return { actuallyRunning, unread: unreadRunning + unreadHistory };
}

/**
 * 左栏项目树的组装：分组 → 每项目行集合 → 块 → 计数 → 分页。
 * 具体规则都在上面三个单源里；这里只负责把「一个项目的输入」串起来，不做任何判定。
 */
export function buildProjectTreeModel({
	effectiveProjects,
	currentCwd,
	runningAll,
	expandedProjects,
	projectSessions,
	sessions,
	loadingProjects,
	activeConversationId,
	collapsedSubagents,
	checkUnread,
	projectVisibleCounts,
	projectSessionsHasMore,
	ready,
}: {
	effectiveProjects: ProjectSummary[];
	currentCwd: string;
	runningAll: RowConv[];
	expandedProjects: Set<string>;
	projectSessions?: Record<string, SessionSummary[]>;
	sessions: SessionSummary[];
	loadingProjects: ReadonlySet<string>;
	activeConversationId: string;
	collapsedSubagents: Set<string>;
	checkUnread: CheckUnread;
	projectVisibleCounts: Record<string, number>;
	projectSessionsHasMore?: Record<string, boolean>;
	ready: boolean;
}): ProjectTreeEntry[] {
	const curNorm = normalizeSessionPathKey(currentCwd);
	const convsByProject = new Map<string, RowConv[]>();
	const parentIds = new Set<string>();
	for (const group of groupConversations(runningAll, currentCwd, activeConversationId)) {
		const key = normalizeSessionPathKey(group.cwd);
		const prev = convsByProject.get(key);
		convsByProject.set(key, prev ? [...prev, ...group.convs] : group.convs);
	}
	for (const c of runningAll) if (c.parentId) parentIds.add(c.parentId);
	const claimed = new SessionIdentityIndex<true>();

	return effectiveProjects.map((p) => {
		const pNorm = normalizeSessionPathKey(p.path);
		const active = pNorm === curNorm;
		const isCollapsed = !expandedProjects.has(pNorm);
		const pStateSessions = projectSessions?.[pNorm];
		// 归属只认「本项目的那一份」。以前这里还有一个 `isSessionMatchingProject(sessions[0], p.path)`
		// 的启发式：拿全局 `sessions` 的**首元素**代表整份列表，而该判据对「cwd 缺失 / 裸 token 路径」
		// 是 fail-open（无法判定就先留着）——它当成员判据用就是「每个项目都认领同一批会话」，
		// 再叠上跨项目共享的 `claimed`（遍历顺序即胜者），行就串项目。
		const pRawSessions = pStateSessions ?? (active ? sessions : []);
		// 磁盘索引**惰性**建：新引擎的每一行都带 `rowKind`，根本读不到这个事实，
		// 而它是一次 O(m) 的身份键计算（大项目上千条）——每次渲染都建，热路径就白白多一轮。
		let diskIndex: SessionIdentityIndex<true> | null = null;
		const hasDiskRow = (c: RowConv): boolean => {
			if (!diskIndex) {
				diskIndex = new SessionIdentityIndex<true>();
				for (const s of pRawSessions) diskIndex.add(s, true);
			}
			return diskIndex.has(c);
		};
		const source: ProjectRowSource = {
			p,
			pNorm,
			pConvsAll: convsByProject.get(pNorm) ?? [],
			pRawSessions,
			orderScope: conversationOrderScope("all", p.path),
			hasDiskRow,
			isSubagentParent: (id) => parentIds.has(id),
			claimed,
			collapsedSubagents,
		};
		// 初始化时机：拿到「本项目的权威列表」之后（`projectSessions` 还没有这一项，说明这一帧是预热/缓存）。
		conversationOrder.observe(
			source.orderScope,
			[...source.pConvsAll, ...pRawSessions],
			Boolean(ready && (!projectSessions || pNorm in projectSessions)),
		);

		const { openRowConvs, pRunningRows, idleSessions } = resolveProjectRows(source);
		const { actuallyRunning, unread } = countProjectActivity({
			rows: pRunningRows,
			pConvsAll: source.pConvsAll,
			openRowConvs,
			idleSessions,
			checkUnread,
		});
		const serverHasMore = Boolean(projectSessionsHasMore?.[pNorm]);
		const maxVisible = projectVisibleCounts[pNorm] ?? SESSION_ROWS_DEFAULT;

		return {
			serverHasMore,
			p,
			pNorm,
			active,
			isCollapsed,
			isLoadingSessions: pStateSessions === undefined && loadingProjects.has(pNorm) && pRawSessions.length === 0,
			pRunningRows,
			idleSessions,
			orderedBlocks: buildProjectBlocks(pRunningRows, idleSessions, source.orderScope, collapsedSubagents),
			maxVisible,
			hasMore:
				!isCollapsed &&
				(idleSessions.filter((s) => !s.subagentParentSessionId && !s.subagentParentSessionFile).length > maxVisible ||
					serverHasMore),
			actuallyRunningCount: actuallyRunning,
			unreadCount: unread,
		};
	});
}

export interface ProjectTreeFilterInput {
	projectTreeModel: ProjectTreeEntry[];
	envFilter: "all" | "local" | "remote";
	filterText: string;
	parseProjectEnv: (path: string, name: string) => { isRemote: boolean; label: string };
	projectDisplayName: (p: ProjectSummary) => string;
	renameOverrides: Record<string, string>;
	displayName: (s: SessionSummary) => string;
}

/** 根据环境与关键字过滤项目树并应用一级历史分页配额（纯函数，与组件渲染解耦）。 */
export function filterProjectTreeViews({
	projectTreeModel,
	envFilter,
	filterText,
	parseProjectEnv,
	projectDisplayName,
	renameOverrides,
	displayName,
}: ProjectTreeFilterInput): (ProjectTreeEntry | null)[] {
	const q = filterText.trim().toLowerCase();
	return projectTreeModel.map((m) => {
		const rawName = projectDisplayName(m.p);
		const envInfo = parseProjectEnv(m.p.path, rawName);
		if (envFilter === "local" && envInfo.isRemote) return null;
		if (envFilter === "remote" && !envInfo.isRemote) return null;
		const visibleIdle = new Set<SessionSummary>([
			...m.idleSessions
				.filter((s) => !s.subagentParentSessionId && !s.subagentParentSessionFile)
				.slice(0, m.maxVisible),
			...m.idleSessions.filter((s) => s.pinned),
		]);
		const visibleModel: ProjectTreeEntry = {
			...m,
			// 分页名额只数一级会话：父块保留时，挂它名下的子代理块整族一起显示。
			orderedBlocks: visibleHistoryBlocks(m.orderedBlocks, visibleIdle),
		};
		if (!q) return visibleModel;
		const name = rawName.toLowerCase();
		if (name.includes(q) || envInfo.label.toLowerCase().includes(q) || m.p.path.toLowerCase().includes(q)) {
			return visibleModel;
		}
		const runRows = m.pRunningRows.filter((r) => (r.c.title ?? "").toLowerCase().includes(q));
		const idle = m.idleSessions.filter((s) => (renameOverrides[s.path] ?? displayName(s)).toLowerCase().includes(q));
		if (runRows.length === 0 && idle.length === 0) return null;
		const matchingIds = new Set(runRows.map((row) => row.c.id));
		const matchingIdle = new Set(idle.slice(0, 50));
		const orderedBlocks = m.orderedBlocks
			.map((block) => {
				if (block.kind === "session") return matchingIdle.has(block.target) ? block : null;
				const rows = block.rows.filter((row) => matchingIds.has(row.c.id));
				return rows.length > 0 ? { ...block, rows } : null;
			})
			.filter((block) => block !== null);
		return {
			...m,
			isCollapsed: false,
			pRunningRows: runRows,
			idleSessions: idle,
			orderedBlocks,
			maxVisible: 50,
			hasMore: false,
		};
	});
}
