/**
 * 会话树的一行（扁平渲染）：左侧泳道圆点由面板的 SVG 轨道画，这里只画行内容与右侧元信息。
 *
 * 职责：头像/类型图标、分支名芯片、工具调用胶囊、预览、标签、+N、时间、当前徽标与折叠箭头。
 * 边界：只读布局行与服务端字段，不持有状态、不发消息；活动路径、能否回填等语义全来自服务端。
 */
import type { CSSProperties, KeyboardEvent } from "react";
import { HostIcon } from "../../host-icon";
import { useT } from "../../i18n";
import type { SessionTreeEntry } from "../../types";
import {
	isToolOnlyMessage,
	treeBranchColor,
	type SessionTreeBranch,
	type SessionTreeLayoutRow,
} from "./session-tree-layout";

export interface SessionTreeRowProps {
	row: SessionTreeLayoutRow;
	branch: SessionTreeBranch;
	selected: boolean;
	leafId: string | null;
	/** 分支聚焦时，其它分支的行压暗。 */
	dimmed: boolean;
	onSelect(id: string): void;
	onToggle(id: string): void;
	onShowAll(): void;
}

type IconNode = Pick<SessionTreeEntry, "kind" | "role" | "preview" | "tools">;

/** 节点图标：消息按角色分（user / assistant / 工具调用），其余按种类。 */
export function sessionTreeIconName(node: IconNode): string {
	if (isToolOnlyMessage(node)) return "wrench";
	if (node.kind === "message") {
		if (node.role === "user") return "users";
		if (node.role === "assistant") return "bot";
		return "message";
	}
	if (node.kind === "compaction") return "minimize";
	if (node.kind === "branch_summary") return "book";
	if (node.kind === "custom") return "wrench";
	return "dot";
}

function formatTime(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "";
	const date = new Date(ms);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function SessionTreeRow({
	row,
	branch,
	selected,
	leafId,
	dimmed,
	onSelect,
	onToggle,
	onShowAll,
}: SessionTreeRowProps) {
	const t = useT();
	const { node } = row;
	const hasChildren = row.hasChildren;
	const isCollapsed = row.collapsed;
	const isCurrent = node.id === leafId;
	const time = formatTime(node.timestamp);
	const color = treeBranchColor(branch.colorIndex);
	const toolOnly = isToolOnlyMessage(node);
	const isToolResult = node.kind === "message" && node.role === "toolResult";
	const compact = toolOnly || isToolResult || node.kind === "custom" || node.kind === "other";
	const isMessage = node.kind === "message";
	/** 侧支根的芯片：有自定义标签就用标签，否则用通用的「分支」标记（不重复节点正文）。 */
	const branchChip = row.isBranchRoot ? node.label?.trim() || t("sessionTree.branch") : null;
	const fallback = isMessage
		? t("sessionTree.preview.empty")
		: node.kind === "compaction"
			? t("sessionTree.preview.compaction")
			: node.kind === "branch_summary"
				? t("sessionTree.preview.branch_summary")
				: node.tools?.length
					? t("sessionTree.preview.tools", { names: node.tools.join(", ") })
					: t("sessionTree.preview.empty");
	const preview = node.preview || fallback;

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			onSelect(node.id);
		} else if (event.key === "ArrowRight" && hasChildren && isCollapsed) {
			event.preventDefault();
			onToggle(node.id);
		} else if (event.key === "ArrowLeft" && hasChildren && !isCollapsed) {
			event.preventDefault();
			onToggle(node.id);
		}
	};

	return (
		<div
			className="session-tree-row"
			role="treeitem"
			aria-level={row.level}
			aria-selected={selected}
			aria-current={isCurrent ? "true" : undefined}
			aria-expanded={hasChildren ? !isCollapsed : undefined}
			data-st-row={row.rowIndex}
			data-kind={node.kind}
			data-role={node.role ?? ""}
			data-active={node.active}
			data-current={isCurrent ? "true" : undefined}
			data-selected={selected ? "true" : undefined}
			data-collapsed={isCollapsed ? "true" : undefined}
			data-compact={compact ? "true" : undefined}
			data-tool-call={toolOnly ? "true" : undefined}
			data-dimmed={dimmed ? "true" : undefined}
			tabIndex={0}
			style={{ "--st-bc": color } as CSSProperties}
			onClick={() => onSelect(node.id)}
			onKeyDown={onKeyDown}
		>
			<button
				type="button"
				className="session-tree-twisty"
				tabIndex={-1}
				data-leaf={hasChildren && node.children.length > 1 ? "false" : "true"}
				aria-label={isCollapsed ? t("sessionTree.expand") : t("sessionTree.collapse")}
				onClick={(event) => {
					event.stopPropagation();
					if (hasChildren) onToggle(node.id);
				}}
			>
				{hasChildren && <HostIcon name="chevron-down" />}
			</button>

			{node.kind === "message" && node.role === "user" ? (
				<span className="session-tree-avatar" aria-hidden>
					<HostIcon name="users" />
				</span>
			) : (
				<span className="session-tree-kind" data-kind={node.kind} data-role={node.role ?? ""}>
					<HostIcon name={sessionTreeIconName(node)} />
				</span>
			)}

			{branchChip && (
				<span className="session-tree-branch-chip" title={node.label?.trim() || t("sessionTree.branch")}>
					<HostIcon name="fork" />
					{branchChip}
				</span>
			)}

			{toolOnly ? (
				<>
					<span className="session-tree-tool-label">{t("sessionTree.toolCall")}</span>
					{node.tools?.map((name) => (
						<span className="session-tree-tool-chip" key={name}>
							{name}
						</span>
					))}
					<span className="session-tree-spacer" />
				</>
			) : (
				<>
					{node.kind === "compaction" && (
						<span className="session-tree-tag" data-tone="amber">
							{t("sessionTree.kind.compaction")}
						</span>
					)}
					{node.kind === "branch_summary" && (
						<span className="session-tree-tag" data-tone="sky">
							{t("sessionTree.kind.branch_summary")}
						</span>
					)}
					{node.kind === "custom" && (
						<span className="session-tree-tag" data-tone="faint">
							{t("sessionTree.kind.custom")}
						</span>
					)}
					{isToolResult && (
						<span className="session-tree-tag" data-tone="faint">
							{t("sessionTree.kind.toolResult")}
						</span>
					)}
					<span className="session-tree-text" data-mono={isToolResult || undefined}>
						{preview}
					</span>
				</>
			)}

			{node.label && !branchChip && <span className="session-tree-label">{node.label}</span>}
			{node.hidden > 0 && (
				<button
					type="button"
					className="session-tree-more-chip"
					tabIndex={-1}
					title={t("sessionTree.moreTip", { count: node.hidden })}
					aria-label={t("sessionTree.moreTip", { count: node.hidden })}
					onClick={(event) => {
						event.stopPropagation();
						onShowAll();
					}}
				>
					+{node.hidden}
				</button>
			)}
			{time && <span className="session-tree-time">{time}</span>}
			{isCurrent && <span className="session-tree-here">{t("sessionTree.here")}</span>}
		</div>
	);
}
