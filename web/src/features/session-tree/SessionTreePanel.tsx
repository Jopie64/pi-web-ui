/**
 * 会话树（`/tree`）面板：右侧抽屉（窄屏退化为底部 sheet）。
 *
 * 职责：渲染 `session_tree` 帧给的视图（过滤 / 树行 / 底部动作），把用户选择翻译成 store 调用。
 * 边界：不自己算语义（活动路径、能否回填、能弃多少条都读服务端字段）；不进 `ChatState`；
 *       切换对话 / 引擎时清空 store（陈旧的树不该被操作）。
 */
import {
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { HostIcon } from "../../host-icon";
import { useT } from "../../i18n";
import { useOverlayZIndex } from "../../overlay-stack";
import { useEscapeKey } from "../../shortcut-stack";
import type { SessionTreeEntry, SessionTreeFilter } from "../../types";
import { SessionTreeRow, sessionTreeIconName } from "./SessionTreeRow";
import {
	buildSessionTreeLayout,
	clampTreeWidth,
	isToolOnlyMessage,
	readTreeWidth,
	saveTreeWidth,
	shortBranchLabel,
	TREE_DEFAULT_WIDTH,
	TREE_LANE_STEP,
	TREE_LANE_X,
	TREE_MAX_WIDTH,
	TREE_MIN_WIDTH,
	treeBranchColor,
	treeGutterWidth,
	type SessionTreeBranch,
} from "./session-tree-layout";
import {
	closeSessionTree,
	jumpSessionTree,
	resetSessionTree,
	selectSessionTreeNode,
	setSessionTreeFilter,
	setSessionTreeInstructions,
	setSessionTreeLabel,
	setSessionTreeSummarize,
	toggleSessionTreeNode,
	useSessionTreeState,
} from "./session-tree-store";

const FILTERS: readonly SessionTreeFilter[] = ["default", "all", "user"];
const FILTER_LABEL: Record<
	SessionTreeFilter,
	"sessionTree.filter.default" | "sessionTree.filter.all" | "sessionTree.filter.user"
> = {
	default: "sessionTree.filter.default",
	all: "sessionTree.filter.all",
	user: "sessionTree.filter.user",
};

function indexNodes(nodes: readonly SessionTreeEntry[], into = new Map<string, SessionTreeEntry>()) {
	for (const node of nodes) {
		into.set(node.id, node);
		indexNodes(node.children, into);
	}
	return into;
}

function countNodes(nodes: readonly SessionTreeEntry[]): number {
	let total = 0;
	for (const node of nodes) total += 1 + countNodes(node.children);
	return total;
}

/** 行内的「+N 条被折叠」：切到「全部」看它们（稳定的模块级回调，不让行 props 每渲染都换）。 */
function showAllNodes(): void {
	setSessionTreeFilter("all");
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** 轨道圆点半径：用户消息最大，工具调用 / 状态条目最小（快照与时间轴一致）。 */
function railDotRadius(node: SessionTreeEntry): number {
	if (node.kind === "message") {
		if (node.role === "user") return 4.4;
		if (isToolOnlyMessage(node)) return 2.7;
		if (node.role === "toolResult") return 2;
		return 3.2;
	}
	if (node.kind === "custom" || node.kind === "other") return 2.4;
	return 3.2;
}

export function SessionTreePanel({ conversationId, engine }: { conversationId?: string; engine?: string }) {
	const t = useT();
	const state = useSessionTreeState();
	const zIndex = useOverlayZIndex(state.open);
	useEscapeKey(closeSessionTree, state.open);
	// 切对话 / 切引擎：陈旧的树不该被操作（面板开着也直接收起）。
	useEffect(() => {
		resetSessionTree();
		setFocusBranch(null);
	}, [conversationId, engine]);

	const view = state.view;
	const nodes = useMemo(() => indexNodes(view?.roots ?? []), [view]);
	const layout = useMemo(() => buildSessionTreeLayout(view?.roots ?? [], state.collapsed), [view, state.collapsed]);
	const branchMap = useMemo(() => new Map(layout.branches.map((branch) => [branch.id, branch])), [layout]);
	const [focusBranch, setFocusBranch] = useState<string | null>(null);
	// 过滤后分支可能没了：陈旧的 focus 不生效（不额外 setState，渲染里直接回落）。
	const activeFocus = focusBranch && branchMap.has(focusBranch) ? focusBranch : null;
	const bodyRef = useRef<HTMLDivElement>(null);
	const rowsRef = useRef<HTMLDivElement>(null);
	const railRef = useRef<SVGSVGElement>(null);
	const [width, setWidth] = useState(readTreeWidth);

	// 长对话：打开面板 / 换选中时把当前节点滚进视野（只挪到看得见，不居中也跳顶）。
	useEffect(() => {
		if (!state.open) return;
		const body = bodyRef.current;
		const row = body?.querySelector<HTMLElement>('.session-tree-row[data-selected="true"]');
		if (!body || !row) return;
		const box = body.getBoundingClientRect();
		const target = row.getBoundingClientRect();
		if (box.height === 0) return;
		if (target.top < box.top) body.scrollTop -= box.top - target.top + 8;
		else if (target.bottom > box.bottom) body.scrollTop += target.bottom - box.bottom + 8;
	}, [state.open, view, state.selected]);

	// 轨道（泳道连线 + 节点圆点）：行高固定，但折叠 / 过滤 / 换宽会改变行数与位置，量完 DOM 再画 SVG。
	useLayoutEffect(() => {
		if (!state.open || !view) return;
		const rowsEl = rowsRef.current;
		const svg = railRef.current;
		if (!rowsEl || !svg) return;
		const draw = () => {
			const gutter = treeGutterWidth(layout.maxLane);
			const height = rowsEl.offsetHeight;
			svg.setAttribute("width", String(gutter));
			svg.setAttribute("height", String(height));
			svg.style.width = `${gutter}px`;
			svg.style.height = `${height}px`;
			const centers = new Map<number, number>();
			rowsEl.querySelectorAll<HTMLElement>("[data-st-row]").forEach((el) => {
				centers.set(Number(el.dataset.stRow), el.offsetTop + el.offsetHeight / 2);
			});
			svg.replaceChildren();
			const add = (tag: string, attrs: Record<string, string | number>): SVGElement => {
				const el = document.createElementNS(SVG_NS, tag);
				for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
				svg.appendChild(el);
				return el;
			};
			const xOf = (lane: number) => TREE_LANE_X + lane * TREE_LANE_STEP;
			for (const edge of layout.edges) {
				const y0 = centers.get(edge.from);
				const y1 = centers.get(edge.to);
				const from = layout.rows[edge.from];
				const to = layout.rows[edge.to];
				if (y0 === undefined || y1 === undefined || !from || !to) continue;
				const branch = branchMap.get(edge.branchId);
				const dim = activeFocus !== null && edge.branchId !== activeFocus && from.branchId !== activeFocus;
				const opacity = dim ? 0.1 : edge.active ? 0.95 : 0.5;
				const x0 = xOf(from.lane);
				const x1 = xOf(to.lane);
				let d: string;
				if (x0 === x1) d = `M${x0} ${y0}L${x0} ${y1}`;
				else {
					const dy = Math.max(22, y1 - y0);
					d = `M${x0} ${y0}C${x0} ${y0 + dy * 0.42} ${x1} ${y0 + dy * 0.58} ${x1} ${y1}`;
				}
				add("path", {
					d,
					fill: "none",
					stroke: treeBranchColor(branch?.colorIndex ?? 0),
					"stroke-width": 2,
					"stroke-linecap": "round",
					opacity,
				});
			}
			for (const row of layout.rows) {
				const y = centers.get(row.rowIndex);
				if (y === undefined) continue;
				const color = treeBranchColor(branchMap.get(row.branchId)?.colorIndex ?? 0);
				const dim = activeFocus !== null && row.branchId !== activeFocus;
				const x = xOf(row.lane);
				const r = railDotRadius(row.node);
				if (row.node.id === view.leafId) {
					add("circle", { cx: x, cy: y, r: 10, fill: color, opacity: dim ? 0.05 : 0.16 });
					add("circle", { cx: x, cy: y, r: r + 1.4, fill: color, opacity: dim ? 0.2 : 1 }).classList.add(
						"session-tree-rail-dot",
						"session-tree-rail-current",
					);
				} else if (row.node.active) {
					add("circle", { cx: x, cy: y, r, fill: color, opacity: dim ? 0.2 : 1 }).classList.add(
						"session-tree-rail-dot",
					);
				} else {
					add("circle", {
						cx: x,
						cy: y,
						r,
						stroke: color,
						"stroke-width": 1.6,
						opacity: dim ? 0.22 : 0.85,
					}).classList.add("session-tree-rail-dot", "session-tree-rail-hollow");
				}
			}
		};
		draw();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(draw);
		observer.observe(rowsEl);
		return () => observer.disconnect();
	}, [state.open, view, layout, branchMap, activeFocus]);

	const resizeBy = (next: number) => {
		const clamped = clampTreeWidth(next, window.innerWidth || TREE_MAX_WIDTH);
		setWidth(clamped);
		saveTreeWidth(clamped);
	};

	/** 左缘拖拽调宽：抽屉在右边，往左拖是变宽（与终端抽屉同一套 pointer capture 口径）。 */
	const onResizeDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		const handle = event.currentTarget;
		const startX = event.clientX;
		const startWidth = width;
		let last = startWidth;
		handle.setPointerCapture(event.pointerId);
		document.body.classList.add("session-tree-resizing");
		const move = (ev: PointerEvent) => {
			last = clampTreeWidth(startWidth - (ev.clientX - startX), window.innerWidth || TREE_MAX_WIDTH);
			setWidth(last);
		};
		const up = () => {
			handle.removeEventListener("pointermove", move);
			handle.removeEventListener("pointerup", up);
			handle.removeEventListener("pointercancel", up);
			document.body.classList.remove("session-tree-resizing");
			saveTreeWidth(last);
		};
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", up);
		handle.addEventListener("pointercancel", up);
	};

	if (!state.open) return null;

	const supported = view?.supported === true;
	const selected = state.selected ? nodes.get(state.selected) : undefined;
	const isCurrent = Boolean(selected && selected.id === view?.leafId);
	const isRootJump = Boolean(selected && selected.fillsEditor && view && selected.abandons === view.depth);
	const canSummarize = Boolean(
		!isCurrent && supported && view?.canSummarize && selected && selected.abandons > 0 && !state.busy,
	);
	const summarizeOn = state.summarize && canSummarize;
	const jumpLabel = state.busy
		? t("sessionTree.jumping")
		: isCurrent
			? t("sessionTree.hereButton")
			: selected?.fillsEditor
				? t("sessionTree.jumpEdit")
				: t("sessionTree.jump");
	const hint = isCurrent
		? t("sessionTree.hint.current")
		: isRootJump
			? t("sessionTree.hint.root")
			: selected?.fillsEditor
				? t("sessionTree.hint.edit")
				: t("sessionTree.hint.continue");
	const summarizeSub =
		!selected || selected.abandons === 0
			? t("sessionTree.summarizeEmpty")
			: view?.canSummarize
				? t("sessionTree.summarizeHint")
				: t("sessionTree.summarizeNoModel");
	const kindLabelOf = (node: Pick<SessionTreeEntry, "kind" | "role">): string => {
		if (node.kind === "message") {
			if (node.role === "user") return t("sessionTree.kind.user");
			if (node.role === "assistant") return t("sessionTree.kind.assistant");
			return t("sessionTree.kind.other");
		}
		if (node.kind === "compaction") return t("sessionTree.kind.compaction");
		if (node.kind === "branch_summary") return t("sessionTree.kind.branch_summary");
		if (node.kind === "custom") return t("sessionTree.kind.custom");
		return t("sessionTree.kind.other");
	};
	/** 分支显示名：活动根树叫「主线」，其它根树 / 侧支取 label > 预览 > 工具名 > 类型名。 */
	const branchLabelOf = (branch: SessionTreeBranch): string => {
		const root = branch.root;
		if (branch.isRootTree) {
			if (branch.active) return t("sessionTree.mainline");
			return shortBranchLabel(root.preview) || t("sessionTree.otherTree");
		}
		const raw = root.label?.trim() || root.preview || (isToolOnlyMessage(root) ? (root.tools ?? []).join(" ") : "");
		return shortBranchLabel(raw) || kindLabelOf(root);
	};
	const gutter = treeGutterWidth(layout.maxLane);

	return createPortal(
		<div className="session-tree-backdrop" style={{ zIndex }} onMouseDown={closeSessionTree}>
			<aside
				className="session-tree-drawer"
				role="dialog"
				aria-modal="true"
				aria-label={t("sessionTree.title")}
				style={{ "--st-width": `${width}px` } as CSSProperties}
				onMouseDown={(event) => event.stopPropagation()}
			>
				{/* 左缘拖拽调宽（窄屏底部 sheet 下隐藏）；双击还原默认宽，键盘 ←/→ 也能调。 */}
				<div
					className="session-tree-resizer"
					role="separator"
					aria-orientation="vertical"
					aria-label={t("sessionTree.resize")}
					aria-valuenow={Math.round(width)}
					aria-valuemin={TREE_MIN_WIDTH}
					aria-valuemax={TREE_MAX_WIDTH}
					title={t("sessionTree.resize")}
					tabIndex={0}
					onPointerDown={onResizeDown}
					onDoubleClick={() => resizeBy(TREE_DEFAULT_WIDTH)}
					onKeyDown={(event) => {
						if (event.key === "ArrowLeft") {
							event.preventDefault();
							resizeBy(width + 24);
						} else if (event.key === "ArrowRight") {
							event.preventDefault();
							resizeBy(width - 24);
						}
					}}
				/>
				<header className="session-tree-head">
					<HostIcon name="fork" className="session-tree-head-icon" />
					<span className="session-tree-title">{t("sessionTree.title")}</span>
					{view && supported && (
						<span className="session-tree-meta">{t("sessionTree.meta", { total: view.total })}</span>
					)}
					<button type="button" className="session-tree-icon-btn" aria-label={t("close")} onClick={closeSessionTree}>
						<HostIcon name="x" />
					</button>
				</header>

				{supported && (
					<div className="session-tree-filters">
						<div className="session-tree-seg" role="group" aria-label={t("sessionTree.title")}>
							{FILTERS.map((filter) => (
								<button
									key={filter}
									type="button"
									aria-pressed={state.filter === filter}
									onClick={() => setSessionTreeFilter(filter)}
								>
									{t(FILTER_LABEL[filter])}
								</button>
							))}
						</div>
						{view && (
							<span className="session-tree-count">
								{t("sessionTree.count", { shown: countNodes(view.roots), total: view.total })}
							</span>
						)}
					</div>
				)}

				{supported && layout.branches.length > 0 && (
					<div className="session-tree-legend" role="group" aria-label={t("sessionTree.legend")}>
						{layout.branches.map((branch) => {
							const active = activeFocus === branch.id;
							return (
								<button
									key={branch.id}
									type="button"
									className="session-tree-legend-chip"
									aria-pressed={active}
									style={{ "--st-bc": treeBranchColor(branch.colorIndex) } as CSSProperties}
									title={`${branchLabelOf(branch)} · ${t("sessionTree.focusBranch")}`}
									onClick={() => setFocusBranch(active ? null : branch.id)}
								>
									<i aria-hidden />
									<span className="session-tree-legend-name">{branchLabelOf(branch)}</span>
									<span className="session-tree-legend-count">{branch.count}</span>
								</button>
							);
						})}
					</div>
				)}

				<div className="session-tree-body" role="tree" ref={bodyRef}>
					{!view && state.loading && <div className="session-tree-empty">{t("sessionTree.loading")}</div>}
					{view && !supported && (
						<div className="session-tree-empty">
							<HostIcon name="fork" />
							<b>{t("sessionTree.unsupported.title")}</b>
							{t("sessionTree.unsupported.desc")}
						</div>
					)}
					{view && supported && view.roots.length === 0 && (
						<div className="session-tree-empty">
							<HostIcon name="fork" />
							<b>{t("sessionTree.empty.title")}</b>
							{t("sessionTree.empty.desc")}
						</div>
					)}
					{view && supported && view.roots.length > 0 && (
						<div className="session-tree-rows" ref={rowsRef} style={{ "--st-gutter": `${gutter}px` } as CSSProperties}>
							<svg className="session-tree-rail" ref={railRef} aria-hidden="true" />
							{layout.items.map((item) => {
								if (item.type === "divider") {
									const branch = branchMap.get(item.branchId);
									return (
										<div className="session-tree-sep" key={`sep-${item.treeIndex}`} role="separator">
											<span className="session-tree-sep-tag">
												<i style={{ background: treeBranchColor(branch?.colorIndex ?? 0) }} />
												{t("sessionTree.otherTree")}
												{branch ? ` · ${branchLabelOf(branch)}` : ""}
											</span>
											<span className="session-tree-sep-line" />
											<span className="session-tree-sep-meta">
												{item.active
													? t("sessionTree.meta", { total: item.count })
													: t("sessionTree.otherTreeMeta", { count: item.count })}
											</span>
										</div>
									);
								}
								const branch = branchMap.get(item.row.branchId);
								if (!branch) return null;
								return (
									<SessionTreeRow
										key={item.row.node.id}
										row={item.row}
										branch={branch}
										selected={state.selected === item.row.node.id}
										leafId={view.leafId}
										dimmed={activeFocus !== null && item.row.branchId !== activeFocus}
										onSelect={selectSessionTreeNode}
										onToggle={toggleSessionTreeNode}
										onShowAll={showAllNodes}
									/>
								);
							})}
						</div>
					)}
				</div>

				{supported && (
					<footer className="session-tree-foot">
						{selected ? (
							<>
								<div className="session-tree-sel">
									<span className="session-tree-kind" data-kind={selected.kind} data-role={selected.role ?? ""}>
										<HostIcon name={sessionTreeIconName(selected)} />
									</span>
									<span className="session-tree-sel-text">
										{kindLabelOf(selected)} · {selected.preview}
									</span>
									<span className="session-tree-sel-hint">{hint}</span>
								</div>
								<label className="session-tree-opt" data-disabled={!canSummarize}>
									<input
										type="checkbox"
										checked={summarizeOn}
										disabled={!canSummarize}
										onChange={(event) => setSessionTreeSummarize(event.target.checked)}
									/>
									<span className="session-tree-opt-body">
										<span className="session-tree-opt-main">
											{selected.abandons > 0
												? t("sessionTree.summarize", { count: selected.abandons })
												: t("sessionTree.summarizeNone")}
										</span>
										<span className="session-tree-opt-sub">{summarizeSub}</span>
									</span>
								</label>
								{summarizeOn && (
									<input
										className="session-tree-label-input session-tree-instructions-input"
										value={state.instructions}
										disabled={state.busy}
										aria-label={t("sessionTree.instructionsPlaceholder")}
										placeholder={t("sessionTree.instructionsPlaceholder")}
										onChange={(event) => setSessionTreeInstructions(event.target.value)}
									/>
								)}
								<input
									className="session-tree-label-input"
									value={state.label}
									disabled={isCurrent || state.busy}
									placeholder={t("sessionTree.labelPlaceholder")}
									onChange={(event) => setSessionTreeLabel(event.target.value)}
								/>
							</>
						) : (
							<div className="session-tree-sel">
								<span className="session-tree-sel-hint">{t("sessionTree.foot.pick")}</span>
							</div>
						)}
						<div className="session-tree-actions">
							<button type="button" className="session-tree-btn" onClick={closeSessionTree}>
								{t("cancel")}
							</button>
							<button
								type="button"
								className="session-tree-btn primary"
								disabled={!selected || isCurrent || state.busy}
								onClick={jumpSessionTree}
							>
								{state.busy && <span className="session-tree-spinner" aria-hidden />}
								{jumpLabel}
							</button>
						</div>
					</footer>
				)}
			</aside>
		</div>,
		document.body,
	);
}
