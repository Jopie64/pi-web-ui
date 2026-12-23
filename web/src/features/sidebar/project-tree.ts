import { isBlankSessionRow } from "../../../../shared/session";
import { buildConversationRows, groupConversations, type ConvRowItem } from "../../conv-groups";
import { conversationOrder, conversationOrderScope, type ConversationOrderTarget } from "../../conversation-order";
import { nativeCliRowState } from "../../native-cli";
import { SessionIdentityIndex, sessionIdentityKeys, sessionLookupKeys } from "../../session-identity";
import type { ElsewhereRunning, ProjectSummary, SessionRow } from "../../types";
import { normalizeSessionPathKey } from "../../use-chat";
import { SESSION_ROWS_DEFAULT } from "./model";
import { rowAddress, rowId, rowIsSubagent, rowParentId, rowProbeOf as rowProbe } from "./session-row-view";

export type RowConv = SessionRow & {
	elsewhere?: boolean;
	owner?: string;
	convId?: string;
	pseudo?: boolean;
	independent?: boolean;
	ownerOffline?: boolean;
};

/** 行属于哪个项目：直接比 `row.project`（行自带，不再靠旁表 / 首元素启发式）。 */
function sameProject(a: string, b: string): boolean {
	return normalizeSessionPathKey(a) === normalizeSessionPathKey(b);
}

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
	{ kind: "conversation"; target: SessionRow; rows: ConvRowItem[] } | { kind: "session"; target: SessionRow };

/** 已排好序、带稳定 key 的块（`key` 来自排序单源，React 列表与动画都认它）。 */
export type ProjectTreeBlock = ProjectBlockDraft & { key: number };

export interface ProjectTreeEntry {
	serverHasMore: boolean;
	p: ProjectSummary;
	pNorm: string;
	active: boolean;
	isCollapsed: boolean;
	isLoadingSessions: boolean;
	pRunningRows: ConvRowItem[];
	idleSessions: SessionRow[];
	orderedBlocks: ProjectTreeBlock[];
	maxVisible: number;
	idleQuota: number;
	hasMore: boolean;
	actuallyRunningCount: number;
	unreadCount: number;
}

type UnreadProbe = { id?: string; sessionId?: string; sessionFile?: string; path?: string };
type CheckUnread = (keys: UnreadProbe) => boolean;

function isSubagentInScope(
	byId: Map<string, SessionRow>,
	c: SessionRow,
	scopeId: string,
	includeSelf: boolean,
): boolean {
	const selfId = rowId(c);
	if (selfId === scopeId) return includeSelf && rowIsSubagent(byId.get(scopeId) ?? c);
	let cur: SessionRow | undefined = c;
	const seen = new Set<string>();
	for (;;) {
		const pid = rowParentId(cur);
		if (!pid) return false;
		if (pid === scopeId) return true;
		if (seen.has(pid)) return false;
		seen.add(pid);
		cur = byId.get(pid);
		if (!cur) return false;
	}
}

export function finishedSubagentCountFor(list: SessionRow[], activeConversationId: string, scopeId?: string): number {
	if (!scopeId) {
		return list.filter((c) => rowIsSubagent(c) && !c.activity.streaming && rowId(c) !== activeConversationId).length;
	}
	const byId = new Map(list.map((c) => [rowId(c), c]));
	return list.filter(
		(c) =>
			rowIsSubagent(c) &&
			!c.activity.streaming &&
			rowId(c) !== activeConversationId &&
			isSubagentInScope(byId, c, scopeId, true),
	).length;
}

export function countScopeSubagents(list: SessionRow[], scopeId?: string): number {
	if (!scopeId) return list.filter((c) => rowIsSubagent(c)).length;
	const byId = new Map(list.map((c) => [rowId(c), c]));
	return list.filter((c) => rowIsSubagent(c) && isSubagentInScope(byId, c, scopeId, true)).length;
}

export function countRunningSubagentDescendants(list: SessionRow[], scopeId?: string): number {
	if (!scopeId) return 0;
	const byId = new Map(list.map((c) => [rowId(c), c]));
	return list.filter(
		(c) => rowIsSubagent(c) && c.activity.streaming === true && isSubagentInScope(byId, c, scopeId, false),
	).length;
}

export function buildRunningAll(rows: SessionRow[], elsewhere: ElsewhereRunning[]): RowConv[] {
	// 跨端去重只认**跨端也成立**的键（`file:` / 从规范文件名推导的 `sid:`）：`conv:` 是持有方
	// 内部编号，不同客户端会撞号，拿它去重会误吞别人的行。归一化走 `session-identity` 单源。
	const localIdentities = new Set<string>();
	const localCwdTitles = new Set<string>();
	for (const c of rows) {
		for (const key of sessionIdentityKeys(rowProbe(c))) {
			if (key.startsWith("file:") || key.startsWith("sid:")) localIdentities.add(key);
		}
		localCwdTitles.add(`${normalizeSessionPathKey(c.project)}\0${c.title}`);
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
		const rowKey =
			w.convId && w.owner
				? `elsewhere:${w.owner}:${w.convId}`
				: fileKey
					? `elsewhere:${w.owner}:${cwdKey}:${fileKey}`
					: `elsewhere:${cwdKey}:${w.title}${w.owner ? `:${w.owner}` : ""}`;
		const parentRowKey = w.isSubagent && w.owner && w.parentId ? `elsewhere:${w.owner}:${w.parentId}` : undefined;
		const engine = w.engine ?? "pi";

		filteredElsewhere.push({
			key: { engine, id: rowKey },
			// 句柄 id = 合成行 id：`rowId()` 取它，父子边与去重都认这个键。
			handleId: rowKey,
			project: w.cwd,
			title: w.title,
			displayName: w.title,
			firstMessage: "",
			messageCount: 0,
			modified: 0,
			pinned: false,
			persisted: Boolean(w.sessionFile),
			resident: false,
			activity: {
				...(w.isStreaming ? { streaming: true } : {}),
				...(w.hasQuestion ? { question: w.questionTitle ?? "" } : {}),
				...(w.owner ? { elsewhere: w.owner } : {}),
			},
			...(w.sessionFile ? { address: w.sessionFile } : {}),
			...(w.channel ? { badges: { channel: w.channel } } : {}),
			...(parentRowKey ? { lineage: { parent: { engine, id: parentRowKey }, depth: 1, childCount: 0 } } : {}),
			elsewhere: true as const,
			pseudo: Boolean(w.pseudo),
			independent: w.independent,
			ownerOffline: Boolean(w.ownerOffline),
			...(w.owner && w.convId ? { owner: w.owner, convId: w.convId } : {}),
		});
	}

	const presentRowIds = new Set<string>(rows.map((c) => rowId(c)));
	for (const c of filteredElsewhere) presentRowIds.add(rowId(c));
	const keptElsewhere = filteredElsewhere.filter((c) => {
		if (!rowIsSubagent(c)) return true;
		const pid = rowParentId(c);
		return Boolean(pid && presentRowIds.has(pid));
	});

	return [...rows, ...keptElsewhere];
}

export function buildRunningInfoBySession(runningAll: RowConv[]): SessionIdentityIndex<HistoryRunningInfo> {
	const byId = new Map<string, RowConv>();
	const kids = new Map<string, RowConv[]>();
	for (const c of runningAll) byId.set(rowId(c), c);
	for (const c of runningAll) {
		const pid = rowParentId(c);
		if (pid && byId.has(pid)) {
			const arr = kids.get(pid) ?? [];
			arr.push(c);
			kids.set(pid, arr);
		}
	}

	const getDescendants = (id: string): RowConv[] => {
		const res: RowConv[] = [];
		const queue = [...(kids.get(id) ?? [])];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const item = queue.shift()!;
			const itemId = rowId(item);
			if (visited.has(itemId)) continue;
			visited.add(itemId);
			res.push(item);
			const sub = kids.get(itemId);
			if (sub) queue.push(...sub);
		}
		return res;
	};

	const index = new SessionIdentityIndex<HistoryRunningInfo>();

	for (const c of runningAll) {
		const descendants = getDescendants(rowId(c));
		// 输出与「排队/收尾」是两种事实，必须分开给（行状态判定单源见 `row-status.ts`）。
		const hasStreaming = descendants.some((d) => d.activity.streaming === true);
		const hasPending = descendants.some((d) => d.activity.pending === true);
		const hasQuestion = descendants.some((d) => d.activity.question !== undefined);
		const hasError = descendants.some((d) => Boolean(d.badges?.error));

		const isStreaming = Boolean(c.activity.streaming || hasStreaming);
		const completionPending = Boolean(c.activity.pending || hasPending);
		const question = Boolean(c.activity.question !== undefined || hasQuestion);
		const err = Boolean(c.badges?.error || hasError);

		const info: HistoryRunningInfo = {
			conv: c,
			isStreaming,
			completionPending,
			hasQuestion: question,
			hasError: err,
			error: c.badges?.error,
		};
		index.add(rowProbe(c), info, sessionLookupKeys(rowProbe(c)));
	}

	return index;
}

export interface ProjectRowSource {
	p: ProjectSummary;
	pNorm: string;
	/** 本项目从 `conversations` 通道拿到的那一批（已按 cwd 分组）。 */
	pConvsAll: RowConv[];
	/** 本项目的历史会话：`projectSessions[pNorm]`，活动项目可回落到全局 `sessions`。 */
	pRawSessions: SessionRow[];
	orderScope: string;
	collapsedSubagents: Set<string>;
}

export interface ProjectRowSets {
	openRowConvs: RowConv[];
	pRunningRows: ConvRowItem[];
	idleSessions: SessionRow[];
}

/** 顶层历史行的可见集合：只数一级会话（子代理行跟着父块走，不占分页名额）。 */
export function visibleHistoryBlocks(
	blocks: ProjectTreeBlock[],
	topVisible: ReadonlySet<SessionRow>,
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
		if (t.lineage?.parent) {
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
 *
 * 身份直接从 `SessionRow` 的 `key` / `address` / `lineage` 取：不再有 `f:` / `id:` 字符串键归一化。
 */
function nestSubagentBlocks(blocks: ProjectTreeBlock[], collapsed?: Set<string>): ProjectTreeBlock[] {
	const index = new Map<string, number[]>();
	const add = (key: string, idx: number) => {
		const list = index.get(key);
		if (list) list.push(idx);
		else index.set(key, [idx]);
	};
	const keysOf = (row: SessionRow): string[] => {
		const keys = [row.key.id, rowId(row)];
		if (row.address) keys.push(row.address);
		return keys;
	};
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		const keys = new Set<string>();
		if (b.kind === "conversation") {
			for (const row of b.rows || []) {
				if (!row) continue;
				for (const k of keysOf(row.c)) keys.add(k);
			}
		} else {
			for (const k of keysOf(b.target)) keys.add(k);
		}
		for (const k of keys) add(k, i);
	}
	const parent = new Array<number>(blocks.length).fill(-1);
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		const pid =
			b.kind === "conversation" ? (b.rows?.[0] ? rowParentId(b.rows[0].c) : undefined) : b.target.lineage?.parent?.id;
		if (!pid) continue;
		const candidates = index.get(pid);
		if (!candidates) continue;
		const p = candidates.find((j) => j !== i);
		if (p === undefined) continue;
		parent[i] = p;
		if (b.kind === "conversation" && b.rows[0] && !b.rows[0].depth) {
			b.rows[0].depth = 1 + (blocks[p].target.lineage?.depth ?? 0);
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
		const isCollapsed = collapsed?.has?.(b.kind === "conversation" ? rowId(b.target) : b.target.key.id);
		if (isCollapsed) for (const child of kids) mark(child);
		else for (const child of kids) emit(child);
	};
	for (let i = 0; i < blocks.length; i++) if (parent[i] < 0) emit(i);
	for (let i = 0; i < blocks.length; i++) if (!seen.has(i) && !blocked.has(i)) emit(i);
	return out;
}

/**
 * 一个项目的行集合：运行行与历史行各自按排序单源排。
 *
 * 行归属不在这里裁定：`session_rows` 桥接时已经决定过（`resident` → 打开行，其余 → 历史行），
 * 一条会话只落在一族里 —— 所以这里不再有 `ownsOpenRow` / `claimed`。
 */
/** 新空白根对话在排序单源里恒居最前（family=-1），避免因缺 editedAt / pinned 掉到列表末尾。 */
function orderTargetOfRow(row: SessionRow): ConversationOrderTarget {
	return isBlankSessionRow(row) && !row.lineage?.parent ? { ...row, family: -1 } : row;
}

export function resolveProjectRows(source: ProjectRowSource): ProjectRowSets {
	// 排序账本由调用方在「已知这是本项目的权威列表」时 observe（预热/缓存帧不算），这里只排。
	const orderedConvs = conversationOrder.sort(source.orderScope, source.pConvsAll, orderTargetOfRow, false);
	const openRowConvs = orderedConvs;
	const pRunningRows = buildConversationRows(openRowConvs, source.collapsedSubagents);

	// 一次建索引（O(m)）：行渲染只查表，不再逐行对 `sessions` 做 `find()`（那是 O(n·m)，
	// 而且会另写一套身份比较）。口径与左栏去重同一份（`session-identity`）。
	const sessionByIdentity = new SessionIdentityIndex<SessionRow>();
	for (const session of source.pRawSessions) sessionByIdentity.add(rowProbe(session), session);
	for (const row of pRunningRows) {
		const matched = sessionByIdentity.get(rowProbe(row.c));
		if (!matched) continue;
		row.matchedModified = matched.modified;
	}

	const idleSessions = conversationOrder.sort(
		source.orderScope,
		source.pRawSessions.filter((s) => sameProject(s.project, source.p.path)),
		(session) => session,
		false,
	);

	return { openRowConvs, pRunningRows, idleSessions };
}

/** 行 → 块：子代理行跟着父块（深度 > 0 且上一块是对话块），随后按时间单源排序并取稳定 key。 */
export function buildProjectBlocks(
	rows: ConvRowItem[],
	idleSessions: SessionRow[],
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
			.sort(orderScope, drafts, (block) => orderTargetOfRow(block.target), false)
			.map((block) => ({ ...block, key: conversationOrder.key(orderScope, block.target) })),
		collapsedSubagents,
	);
}

/** 项目头部的两个计数：真的在跑的有几条、未读有几条（未读与「在跑」互斥）。 */
export function countProjectActivity(input: {
	rows: ConvRowItem[];
	pConvsAll: RowConv[];
	openRowConvs: RowConv[];
	idleSessions: SessionRow[];
	checkUnread: CheckUnread;
}): { actuallyRunning: number; unread: number } {
	// 「在跑」= 运行态（streaming / 提问 / 排队 / CLI busy），直接读行的 `activity` 与徽标。
	const isConvRunning = (c: RowConv) =>
		c.activity.streaming === true ||
		c.activity.question !== undefined ||
		c.activity.pending === true ||
		Boolean(c.badges?.nativeCliLive && nativeCliRowState(c.badges.nativeCliLive, c.badges.error) === "busy");
	const actuallyRunning = input.pConvsAll.filter(isConvRunning).length;
	const activeRunningKeys = new SessionIdentityIndex<true>();
	for (const c of input.pConvsAll) {
		if (c.activity.streaming || c.activity.pending) activeRunningKeys.add(rowProbe(c), true);
	}
	const unreadRunning = input.openRowConvs.filter(
		(c) => !c.activity.streaming && !c.activity.pending && input.checkUnread(rowProbe(c)),
	).length;
	const unreadHistory = input.idleSessions.filter(
		(s) => !activeRunningKeys.has(rowProbe(s)) && input.checkUnread(rowProbe(s)),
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
	projectSessions?: Record<string, SessionRow[]>;
	sessions: SessionRow[];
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
	for (const group of groupConversations(runningAll, currentCwd, activeConversationId)) {
		const key = normalizeSessionPathKey(group.cwd);
		const prev = convsByProject.get(key);
		convsByProject.set(key, prev ? [...prev, ...group.convs] : group.convs);
	}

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
		const source: ProjectRowSource = {
			p,
			pNorm,
			pConvsAll: convsByProject.get(pNorm) ?? [],
			pRawSessions,
			orderScope: conversationOrderScope("all", p.path),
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
		const persistedRunningRoots = pRunningRows.filter((r) => r.depth === 0 && !isBlankSessionRow(r.c)).length;
		const idleQuota = Math.max(0, maxVisible - persistedRunningRoots);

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
			idleQuota,
			hasMore: !isCollapsed && (idleSessions.filter((s) => !s.lineage?.parent).length > idleQuota || serverHasMore),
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
	displayName: (s: SessionRow) => string;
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
		const visibleIdle = new Set<SessionRow>([
			...m.idleSessions.filter((s) => !s.lineage?.parent).slice(0, m.idleQuota),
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
		const idle = m.idleSessions.filter((s) =>
			(renameOverrides[rowAddress(s)] ?? displayName(s)).toLowerCase().includes(q),
		);
		if (runRows.length === 0 && idle.length === 0) return null;
		const matchingIds = new Set(runRows.map((row) => rowId(row.c)));
		const matchingIdle = new Set(idle.slice(0, 50));
		const orderedBlocks = m.orderedBlocks
			.map((block) => {
				if (block.kind === "session") return matchingIdle.has(block.target) ? block : null;
				const rows = block.rows.filter((row) => matchingIds.has(rowId(row.c)));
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
			idleQuota: 50,
			hasMore: false,
		};
	});
}
