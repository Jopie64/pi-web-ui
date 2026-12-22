/**
 * 侧栏行模型（新）：`SessionRow[]` → 嵌套后的行列表（P1a）。
 *
 * 设计稿 `design/2026-12-22-session-row-unification.md` §2.6：
 * - **一行 = 一个会话**，不再有「打开行 / 历史行」两种行，也不再需要 `rowKind` / `claimed` /
 *   身份归一化 / 并集计数 —— 血缘来自 `row.lineage.parent`，子代理计数来自 `row.lineage.childCount`；
 * - 排序只走 `conversation-order.ts` 单源：族优先级（`resident` 优先）是它的一等输入（`family`）。
 *
 * 纯函数：不读 store、不碰 React；UI 切换（P1b）时 `ProjectsSection` 直接吃这里的输出。
 */
import { conversationOrder } from "../../conversation-order";
import type { ConversationOrderTarget } from "../../conversation-order";
import type { SessionRow } from "../../types";
import { sessionKeyId } from "../../../../shared/session";

export interface SessionRowItem {
	row: SessionRow;
	/** 0 = 根会话；>0 = 子会话（父行就在它上面）。 */
	depth: number;
	/** 排序族：0 = 打开行（驻留中），1 = 历史行。 */
	family: number;
	/** `conversation-order` 的稳定 key（渲染 key 用）。 */
	orderKey: number;
	/** 直接子会话数（= `row.lineage.childCount`，服务端反查好的那一份）。 */
	childCount: number;
}

export interface SessionRowsModelOptions {
	/** 已折叠的父会话（`sessionKeyId` 集合）：折叠后不展开子行。 */
	collapsed?: ReadonlySet<string>;
	/** 族优先级（缺省：驻留中 0，其余 1）。 */
	familyOf?: (row: SessionRow) => number;
}

/** 族优先级单源：驻留中（打开过 / 有租约）在上，其余在下。 */
export function sessionRowFamily(row: SessionRow): number {
	return row.resident ? 0 : 1;
}

function targetOf(row: SessionRow, familyOf: (row: SessionRow) => number): ConversationOrderTarget {
	return {
		id: sessionKeyId(row.key),
		editedAt: row.editedAt ?? row.modified,
		modified: row.modified,
		pinned: row.pinned,
		family: familyOf(row),
	};
}

/**
 * 把一批会话行按血缘嵌套、按排序单源排序，输出渲染用的扁平行列表（深度优先）。
 *
 * - 父行不在这一批里（父在别的项目 / 被过滤掉）→ 当根行，不丢行；
 * - 折叠只影响展开，不影响行是否出现在列表里（子行仍由父行的 `childCount` 提示）。
 */
export function buildSessionRowItems(
	rows: readonly SessionRow[],
	orderScope: string,
	options: SessionRowsModelOptions = {},
): SessionRowItem[] {
	const familyOf = options.familyOf ?? sessionRowFamily;
	const collapsed = options.collapsed;
	// 一条会话一行：同 key 的重复输入只留最后一条（服务端 `SessionIndex` 已按 key 唯一，这里守住模型自己的不变量）。
	const byId = new Map<string, SessionRow>();
	for (const row of rows) byId.set(sessionKeyId(row.key), row);
	const unique = Array.from(byId.values());

	const childrenOf = new Map<string, SessionRow[]>();
	const roots: SessionRow[] = [];
	for (const row of unique) {
		const parent = row.lineage?.parent;
		const parentId = parent ? sessionKeyId(parent) : undefined;
		if (parentId && byId.has(parentId)) {
			const list = childrenOf.get(parentId) ?? [];
			list.push(row);
			childrenOf.set(parentId, list);
		} else {
			roots.push(row);
		}
	}

	const sortRows = (list: SessionRow[]): SessionRow[] =>
		conversationOrder.sort(orderScope, list, (row) => targetOf(row, familyOf), false);

	const items: SessionRowItem[] = [];
	const visit = (row: SessionRow, depth: number): void => {
		const id = sessionKeyId(row.key);
		const childCount = row.lineage?.childCount ?? 0;
		items.push({
			row,
			depth,
			family: familyOf(row),
			orderKey: conversationOrder.key(orderScope, targetOf(row, familyOf)),
			childCount,
		});
		if (collapsed?.has(id)) return;
		const kids = childrenOf.get(id);
		if (!kids || kids.length === 0) return;
		for (const child of sortRows(kids)) visit(child, depth + 1);
	};

	for (const root of sortRows(roots)) visit(root, 0);
	return items;
}
