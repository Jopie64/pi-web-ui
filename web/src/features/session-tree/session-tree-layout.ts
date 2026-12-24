/**
 * 会话树的展示布局（纯函数 + 抽屉宽度读写）：把服务端过滤后的森林摊成渲染顺序、泳道与分支元数据。
 *
 * 职责：`buildSessionTreeLayout` 决定行的渲染顺序（侧分支**就地**贴在分叉点旁展开，不落到列表末尾）、
 *       泳道分配（主干沿父泳道，侧支取最靠左的空闲泳道）、分支配色/计数；`clampTreeWidth` 只管抽屉宽度。
 * 边界：不碰树语义（活动路径 / 隐藏计数 / 能否回填都读服务端字段）；不测量 DOM，不持有状态。
 */
import type { SessionTreeEntry } from "../../types";

export const TREE_MIN_WIDTH = 340;
export const TREE_MAX_WIDTH = 900;
export const TREE_DEFAULT_WIDTH = 440;

/** 分支配色：根树与每个侧支按出现顺序取色（超过一轮循环）。 */
export const TREE_BRANCH_COLORS = [
	"#a78bfa",
	"#38bdf8",
	"#f472b6",
	"#2dd4bf",
	"#fb923c",
	"#facc15",
	"#c084fc",
	"#4ade80",
] as const;

/** 泳道原点与间距（px）：SVG 轨道落点与 CSS 的 gutter 用同一组数。 */
export const TREE_LANE_X = 16;
export const TREE_LANE_STEP = 14;

export function treeBranchColor(colorIndex: number): string {
	const count = TREE_BRANCH_COLORS.length;
	return TREE_BRANCH_COLORS[((colorIndex % count) + count) % count];
}

/** 轨道列宽度：最右一条泳道再留 18px 收尾；最小 46px 容下主干圆点与选中底色的左缘。 */
export function treeGutterWidth(maxLane: number): number {
	return Math.max(46, TREE_LANE_X + Math.max(0, maxLane) * TREE_LANE_STEP + 18);
}

/** 分支上的短标签（图例 / 分支芯片用）：压成单行并截断；空串表示没有可用文本。 */
export function shortBranchLabel(raw: string, max = 10): string {
	const flat = raw.replace(/\s+/g, " ").trim();
	if (!flat) return "";
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 只调工具没正文的助手消息：行里显示工具名胶囊，不铺一整段回退文案。 */
export function isToolOnlyMessage(node: Pick<SessionTreeEntry, "kind" | "role" | "preview" | "tools">): boolean {
	return (
		node.kind === "message" &&
		node.role === "assistant" &&
		!node.preview &&
		Array.isArray(node.tools) &&
		node.tools.length > 0
	);
}

/** 同分支的内联子项（工具结果 / 状态类条目）：不做泳道分叉，紧跟父节点平铺。 */
function isInlineChild(node: SessionTreeEntry): boolean {
	if (node.kind === "message") return node.role === "toolResult" || node.role === "tool";
	if (node.kind === "other") return true;
	return node.kind === "custom" && !node.fillsEditor;
}

export interface SessionTreeBranch {
	id: string;
	/** 分支根条目：根树 = 树根，侧支 = 分叉出去的第一个子节点。 */
	root: SessionTreeEntry;
	isRootTree: boolean;
	/** 所属根树序号（1 起）。 */
	treeIndex: number;
	colorIndex: number;
	/** 当前可见行数（折叠会减少）。 */
	count: number;
	/** 分支里是否有活动路径上的节点。 */
	active: boolean;
}

export interface SessionTreeLayoutRow {
	node: SessionTreeEntry;
	/** 渲染顺序里的行号（0 起，不含 divider）。 */
	rowIndex: number;
	/** 真实结构深度（1 起，aria-level 用）。 */
	level: number;
	/** 所在泳道：0 = 主干，1+ = 侧支。 */
	lane: number;
	branchId: string;
	treeIndex: number;
	/** 侧支的分支根：行内渲染分支名芯片。 */
	isBranchRoot: boolean;
	hasChildren: boolean;
	collapsed: boolean;
}

export interface SessionTreeLayoutDivider {
	type: "divider";
	treeIndex: number;
	/** 这棵根树的分支 id（取色与取名）。 */
	branchId: string;
	count: number;
	active: boolean;
}

export interface SessionTreeLayoutRowItem {
	type: "row";
	row: SessionTreeLayoutRow;
}

export type SessionTreeLayoutItem = SessionTreeLayoutDivider | SessionTreeLayoutRowItem;

export interface SessionTreeLayoutEdge {
	from: number;
	to: number;
	/** 子节点所在分支（决定连线颜色）。 */
	branchId: string;
	/** 两端都在当前路径上 → 主路径实线。 */
	active: boolean;
}

export interface SessionTreeLayout {
	items: SessionTreeLayoutItem[];
	rows: SessionTreeLayoutRow[];
	edges: SessionTreeLayoutEdge[];
	branches: SessionTreeBranch[];
	maxLane: number;
	/** 可见行数（不含 divider）；头部 `{shown} / {total}` 用它。 */
	shown: number;
}

interface DraftRow {
	node: SessionTreeEntry;
	level: number;
	branchId: string;
	isBranchRoot: boolean;
	inline: DraftRow[];
	side: DraftRow[];
	trunk: DraftRow | null;
	rowIndex: number;
	lane: number;
	endRow: number;
	hasChildren: boolean;
	collapsed: boolean;
}

interface RootLayout {
	items: SessionTreeLayoutItem[];
	rows: SessionTreeLayoutRow[];
	edges: SessionTreeLayoutEdge[];
	branches: SessionTreeBranch[];
	maxLane: number;
}

function layoutRoot(
	root: SessionTreeEntry,
	treeIndex: number,
	collapsed: ReadonlySet<string>,
	takeColor: () => number,
): RootLayout {
	const draftRows: DraftRow[] = [];
	const branches: SessionTreeBranch[] = [];
	const branchById = new Map<string, SessionTreeBranch>();
	const register = (branch: SessionTreeBranch): void => {
		branches.push(branch);
		branchById.set(branch.id, branch);
	};

	const rootBranchId = `tree:${root.id}`;
	register({ id: rootBranchId, root, isRootTree: true, treeIndex, colorIndex: takeColor(), count: 0, active: false });

	const buildNode = (node: SessionTreeEntry, level: number, branchId: string, isBranchRoot: boolean): DraftRow => {
		const row: DraftRow = {
			node,
			level,
			branchId,
			isBranchRoot,
			inline: [],
			side: [],
			trunk: null,
			rowIndex: draftRows.length,
			lane: 0,
			endRow: 0,
			hasChildren: node.children.length > 0,
			collapsed: collapsed.has(node.id),
		};
		draftRows.push(row);
		const branch = branchById.get(branchId);
		if (branch) {
			branch.count += 1;
			if (node.active) branch.active = true;
		}

		if (row.hasChildren && !row.collapsed) {
			const kids = node.children;
			const activeKid = kids.find((kid) => kid.active);
			const plainKid = kids.find((kid) => !isInlineChild(kid));
			const trunk = activeKid ?? plainKid ?? null;
			for (const kid of kids) {
				if (kid === trunk) continue;
				if (isInlineChild(kid)) {
					row.inline.push(buildNode(kid, level + 1, branchId, false));
					continue;
				}
				const sideId = `branch:${kid.id}`;
				if (!branchById.has(sideId)) {
					register({
						id: sideId,
						root: kid,
						isRootTree: false,
						treeIndex,
						colorIndex: takeColor(),
						count: 0,
						active: false,
					});
				}
				row.side.push(buildNode(kid, level + 1, sideId, true));
			}
			if (trunk) row.trunk = buildNode(trunk, level + 1, branchId, false);
		}
		row.endRow = draftRows.length - 1;
		return row;
	};
	const rootRow = buildNode(root, 1, rootBranchId, false);

	// 泳道分配：按行区间占用，侧支取最靠左的空闲泳道（折叠后区间跟着缩）。
	const occupied: Array<Array<[number, number]>> = [];
	const allocLane = (start: number, end: number): number => {
		let lane = 1;
		for (;;) {
			const list = occupied[lane] ?? (occupied[lane] = []);
			if (!list.some(([a, b]) => start <= b && end >= a)) {
				list.push([start, end]);
				return lane;
			}
			lane += 1;
		}
	};
	let maxLane = 0;
	const assignLane = (row: DraftRow, lane: number): void => {
		row.lane = lane;
		if (lane > maxLane) maxLane = lane;
		for (const k of row.inline) assignLane(k, lane);
		for (const s of row.side) assignLane(s, allocLane(row.rowIndex, s.endRow));
		if (row.trunk) assignLane(row.trunk, lane);
	};
	assignLane(rootRow, 0);

	const edges: SessionTreeLayoutEdge[] = [];
	const walkEdges = (row: DraftRow): void => {
		for (const k of row.inline) {
			edges.push({
				from: row.rowIndex,
				to: k.rowIndex,
				branchId: k.branchId,
				active: row.node.active && k.node.active,
			});
			walkEdges(k);
		}
		for (const s of row.side) {
			edges.push({
				from: row.rowIndex,
				to: s.rowIndex,
				branchId: s.branchId,
				active: row.node.active && s.node.active,
			});
			walkEdges(s);
		}
		if (row.trunk) {
			edges.push({
				from: row.rowIndex,
				to: row.trunk.rowIndex,
				branchId: row.trunk.branchId,
				active: row.node.active && row.trunk.node.active,
			});
			walkEdges(row.trunk);
		}
	};
	walkEdges(rootRow);

	const rows: SessionTreeLayoutRow[] = draftRows.map((r) => ({
		node: r.node,
		rowIndex: r.rowIndex,
		level: r.level,
		lane: r.lane,
		branchId: r.branchId,
		treeIndex,
		isBranchRoot: r.isBranchRoot,
		hasChildren: r.hasChildren,
		collapsed: r.collapsed,
	}));
	const items: SessionTreeLayoutItem[] = rows.map((row) => ({ type: "row", row }));
	return { items, rows, edges, branches, maxLane };
}

/**
 * 整片森林 → 布局。根树之间插 `divider`（第二棵起），分支按出现顺序拿颜色与计数。
 * 渲染顺序：节点 → 内联子项（工具结果/状态）→ 侧分支（各带颜色与泳道）→ 主干继续。
 */
export function buildSessionTreeLayout(
	roots: readonly SessionTreeEntry[],
	collapsed: ReadonlySet<string> = new Set(),
): SessionTreeLayout {
	let colorCursor = 0;
	const takeColor = (): number => colorCursor++;
	const items: SessionTreeLayoutItem[] = [];
	const rows: SessionTreeLayoutRow[] = [];
	const edges: SessionTreeLayoutEdge[] = [];
	const branches: SessionTreeBranch[] = [];
	let maxLane = 0;

	roots.forEach((root, index) => {
		const treeIndex = index + 1;
		const rootLayout = layoutRoot(root, treeIndex, collapsed, takeColor);
		const rootBranch = rootLayout.branches[0];
		if (index > 0 && rootBranch) {
			items.push({
				type: "divider",
				treeIndex,
				branchId: rootBranch.id,
				count: rootBranch.count,
				active: rootBranch.active,
			});
		}
		const offset = rows.length;
		for (const row of rootLayout.rows) {
			row.rowIndex += offset;
			rows.push(row);
		}
		for (const edge of rootLayout.edges) {
			edge.from += offset;
			edge.to += offset;
			edges.push(edge);
		}
		for (const item of rootLayout.items) items.push(item);
		branches.push(...rootLayout.branches);
		if (rootLayout.maxLane > maxLane) maxLane = rootLayout.maxLane;
	});

	return { items, rows, edges, branches, maxLane, shown: rows.length };
}

/** 抽屉宽度夹取：不小于最小值，也不超过视口（左侧要留出能点遮罩关掉的区域）。 */
export function clampTreeWidth(width: number, viewport: number): number {
	const ceiling = Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, Math.round(viewport - 96)));
	return Math.min(ceiling, Math.max(TREE_MIN_WIDTH, Math.round(width)));
}

const WIDTH_KEY = "pi-web-ui:session-tree:width";

export function readTreeWidth(): number {
	try {
		const raw = Number(localStorage.getItem(WIDTH_KEY));
		if (Number.isFinite(raw) && raw > 0) return clampTreeWidth(raw, window.innerWidth || TREE_MAX_WIDTH);
	} catch {}
	return TREE_DEFAULT_WIDTH;
}

export function saveTreeWidth(width: number): void {
	try {
		localStorage.setItem(WIDTH_KEY, String(Math.round(width)));
	} catch {}
}
