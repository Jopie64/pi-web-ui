import { normalizeSessionPathKey } from "./path-key";
import type { SessionRow } from "./types";
import { rowId, rowLookupByIds, rowParentId } from "./features/sidebar/session-row-view";

interface ConvGroup {
	cwd: string;
	isCurrent: boolean;
	convs: SessionRow[];
}

export function groupConversations(list: SessionRow[], currentCwd: string, activeConversationId: string): ConvGroup[] {
	const byId = rowLookupByIds(list);
	const resolvedCwds = new Map<string, string>();
	const groupCwdOf = (c: SessionRow): string => {
		const path: SessionRow[] = [];
		const positions = new Map<string, number>();
		let current = c;
		let groupCwd: string;
		for (;;) {
			const cached = resolvedCwds.get(rowId(current));
			if (cached !== undefined) {
				groupCwd = cached;
				break;
			}
			const cycleStart = positions.get(rowId(current));
			if (cycleStart !== undefined) {
				const cycle = path.slice(cycleStart);
				const anchor = cycle.reduce((a, b) => (rowId(a) < rowId(b) ? a : b));
				groupCwd = anchor.project;
				break;
			}
			positions.set(rowId(current), path.length);
			path.push(current);
			const parentId = rowParentId(current);
			const parent = parentId ? byId.get(parentId) : undefined;
			if (!parent) {
				groupCwd = current.project;
				break;
			}
			current = parent;
		}
		for (const ancestor of path) resolvedCwds.set(rowId(ancestor), groupCwd);
		return groupCwd;
	};
	const activeConv = list.find((c) => rowId(c) === activeConversationId);
	const effectiveCwd = activeConv ? groupCwdOf(activeConv) : currentCwd;
	const effectiveKey = normalizeSessionPathKey(effectiveCwd);

	const byCwd = new Map<string, { cwd: string; convs: SessionRow[] }>();
	for (const c of list) {
		const groupCwd = groupCwdOf(c);
		const key = normalizeSessionPathKey(groupCwd) || groupCwd;
		const existing = byCwd.get(key);
		if (existing) {
			existing.convs.push(c);
		} else {
			byCwd.set(key, { cwd: groupCwd, convs: [c] });
		}
	}
	const groups: ConvGroup[] = [...byCwd.entries()].map(([key, { cwd, convs }]) => ({
		cwd,
		isCurrent: effectiveKey ? key === effectiveKey : cwd === effectiveCwd,
		convs,
	}));
	groups.sort((a, b) => (a.isCurrent ? -1 : b.isCurrent ? 1 : a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0));
	return groups;
}

export interface ConvRowItem {
	c: SessionRow;
	depth: number;
	/**
	 * 同一份转录的历史行带来的两个事实（`buildProjectTreeModel` 用项目身份索引一次性填好）：
	 * `matchedModified` 让行时间取运行/历史两边最新，`parentSessionPath` 是「从哪条会话分叉出来」。
	 * 放在这里而不是让行自己去 `sessions` 里 `find()`：那是 O(n·m)，而且会另写一套身份比较。
	 */
	matchedModified?: number;
	parentSessionPath?: string;
	hasKids: boolean;
	isCollapsed: boolean;
	descendantCount: number;
	hasStreaming: boolean;
	hasError: boolean;
	hasQuestion: boolean;
}

export function buildConversationRows(convs: SessionRow[], collapsedParentIds: Set<string> = new Set()): ConvRowItem[] {
	const byId = rowLookupByIds(convs);
	const kids = new Map<string, SessionRow[]>();
	const roots: SessionRow[] = [];

	for (const x of convs) {
		const pid = rowParentId(x);
		const parent = pid ? byId.get(pid) : undefined;
		if (parent && rowId(parent) !== rowId(x)) {
			const pk = rowId(parent);
			const arr = kids.get(pk) ?? [];
			arr.push(x);
			kids.set(pk, arr);
		} else {
			roots.push(x);
		}
	}

	const getDescendants = (id: string): SessionRow[] => {
		const res: SessionRow[] = [];
		const queue = [...(kids.get(id) ?? [])];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const item = queue.shift()!;
			if (visited.has(rowId(item))) continue;
			visited.add(rowId(item));
			res.push(item);
			const sub = kids.get(rowId(item));
			if (sub) queue.push(...sub);
		}
		return res;
	};

	const rows: ConvRowItem[] = [];
	const seen = new Set<string>();
	const hidden = new Set<string>();

	const append = (c: SessionRow, depth: number) => {
		const id = rowId(c);
		if (seen.has(id) || hidden.has(id)) return;
		seen.add(id);

		const myKids = kids.get(id) ?? [];
		// 子行可能不在当前行集里（历史子行没驻留，或跨引擎子行），此时 `lineage.childCount` 是唯一事实。
		const lineageKids = c.lineage?.childCount ?? 0;
		const hasKids = myKids.length > 0 || lineageKids > 0;
		const isCollapsed = hasKids && collapsedParentIds.has(id);

		let descendantCount = 0;
		let hasStreaming = false;
		let hasError = false;
		let hasQuestion = false;

		if (hasKids) {
			const descendants = getDescendants(id);
			descendantCount = descendants.length;
			hasStreaming = descendants.some((d) => d.activity.streaming === true);
			hasError = descendants.some((d) => Boolean(d.badges?.error));
			hasQuestion = descendants.some((d) => d.activity.question !== undefined);

			if (isCollapsed) {
				for (const d of descendants) {
					hidden.add(rowId(d));
				}
			}
		}

		rows.push({
			c,
			depth,
			hasKids,
			isCollapsed,
			descendantCount: Math.max(descendantCount, lineageKids),
			hasStreaming,
			hasError,
			hasQuestion,
		});

		if (!isCollapsed) {
			for (const child of myKids) append(child, depth + 1);
		}
	};

	for (const root of roots) append(root, 0);
	for (const orphan of convs) append(orphan, 0);

	return rows;
}
