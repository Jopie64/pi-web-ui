/**
 * 会话树的纯模型：原始条目 → 视图森林（过滤 / 折叠计数 / 活动路径 / 预览 / 标签）。
 *
 * 职责：`buildSessionTree()` 是树结构的唯一实现；域（`tree.ts`）与单测都只调它。
 * 边界：无 IO、无副作用、不认识引擎；输入是 `TurnEntry[]`（`MessageEditSession.allEntries()` 的产出）。
 *       消息解析（预览 / 角色 / 是否回填编辑器）只在这里做一次，界面不重算。
 */
import type { SessionTreeEntry, SessionTreeEntryKind, SessionTreeFilter } from "../../../../../shared/protocol.js";
import type { TurnEntry } from "../../contracts/turns.js";

export interface SessionTreeModelInput {
	entries: readonly TurnEntry[];
	leafId: string | null;
	filter: SessionTreeFilter;
}

/** 预览上限：超过就截断（单行、压空白）。 */
const PREVIEW_MAX = 120;

function kindOf(entry: TurnEntry): SessionTreeEntryKind {
	switch (entry.type) {
		case "message":
			return "message";
		case "compaction":
			return "compaction";
		case "branch_summary":
			return "branch_summary";
		case "custom":
		case "custom_message":
			return "custom";
		default:
			return "other";
	}
}

/** 消息 / 自定义消息的正文取第一段文本：string 直接用，块数组只取 text 块。 */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "string") parts.push(block);
		else if (block && typeof block === "object") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text) parts.push(text);
		}
	}
	return parts.join(" ");
}

/** 只调工具没正文的消息：把工具名抓出来（去重、最多 3 个），否则树里全是「（无文本）」。 */
function toolNamesOf(entry: TurnEntry): string[] {
	if (entry.type !== "message") return [];
	const content = entry.message?.content;
	if (!Array.isArray(content)) return [];
	const names: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const tool = block as { type?: unknown; name?: unknown };
		if (tool.type !== "toolCall" || typeof tool.name !== "string" || !tool.name) continue;
		if (names.includes(tool.name)) continue;
		names.push(tool.name);
		if (names.length >= 3) break;
	}
	return names;
}

function clampPreview(raw: string): string {
	const flat = raw.replace(/\s+/g, " ").trim();
	if (flat.length <= PREVIEW_MAX) return flat;
	return `${flat.slice(0, PREVIEW_MAX - 1)}…`;
}

function previewOf(entry: TurnEntry, kind: SessionTreeEntryKind): string {
	if (kind === "message") return clampPreview(textOf(entry.message?.content));
	if (kind === "compaction" || kind === "branch_summary") return clampPreview(entry.summary ?? "");
	if (kind === "custom") {
		const body = entry.type === "custom_message" ? textOf(entry.content) : (entry.customType ?? "");
		return clampPreview(body);
	}
	return clampPreview(entry.type);
}

/** 与 SDK `resolveTreeNavigationTarget()` 同口径：选中它会把文本回填编辑器。 */
function fillsEditorOf(entry: TurnEntry): boolean {
	if (entry.type === "custom_message") return true;
	return entry.type === "message" && entry.message?.role === "user";
}

/** 选中它之后的叶指针位置：user / 自定义消息移到父节点（文本回填），其余就是条目自身。 */
function newLeafOf(entry: TurnEntry): string | null {
	if (fillsEditorOf(entry)) return entry.parentId ?? null;
	return entry.id;
}

function isVisible(entry: TurnEntry, kind: SessionTreeEntryKind, filter: SessionTreeFilter): boolean {
	if (entry.type === "label") return false; // 标签是元数据：值贴到目标节点上，自己不成节点
	if (filter === "all") return true;
	if (filter === "user") return kind === "message" && entry.message?.role === "user";
	if (kind === "compaction" || kind === "branch_summary") return true;
	if (kind === "custom") return entry.display === true;
	return kind === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant");
}

/** 标签解析：按文件顺序逐条应用，后来的覆盖先前的；没有文本的 label 条目 = 清除。 */
function resolveLabels(entries: readonly TurnEntry[]): Map<string, string> {
	const labels = new Map<string, string>();
	for (const entry of entries) {
		if (entry.type !== "label" || !entry.targetId) continue;
		if (entry.label) labels.set(entry.targetId, entry.label);
		else labels.delete(entry.targetId);
	}
	return labels;
}

/**
 * 树的「当前节点」：叶指针可能停在 label 这类元数据条目上（`appendLabelChange` 会推进叶），
 * 往上找到第一个真节点；没有就返回 `null`。
 */
export function effectiveLeafId(entries: readonly TurnEntry[], leafId: string | null): string | null {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	let cursor = leafId;
	while (cursor) {
		const entry = byId.get(cursor);
		if (!entry) return null;
		if (entry.type !== "label") return cursor;
		cursor = entry.parentId ?? null;
	}
	return null;
}

/** 叶链（root → leaf）的 id 集合：活动路径判据。 */
function activeIds(entries: readonly TurnEntry[], leafId: string | null): Set<string> {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const active = new Set<string>();
	let cursor = leafId;
	while (cursor && !active.has(cursor)) {
		active.add(cursor);
		cursor = byId.get(cursor)?.parentId ?? null;
	}
	return active;
}

/** 根 → 该条目的链（找不到就是空链）；叶链长度 = 当前所在层数。 */
export function entryChain(byId: ReadonlyMap<string, TurnEntry>, id: string | null): string[] {
	const chain: string[] = [];
	const seen = new Set<string>();
	let cursor = id;
	while (cursor && !seen.has(cursor)) {
		seen.add(cursor);
		chain.push(cursor);
		cursor = byId.get(cursor)?.parentId ?? null;
	}
	return chain.reverse();
}

/**
 * 原始条目 → 视图森林。
 *
 * 过滤后保留的节点挂到**最近的保留祖先**（被折叠掉的中间节点不丢它们的可见后代），
 * 被丢掉的节点数累计到 `hidden`（界面显示「+N 条被折叠」）。
 */
export function buildSessionTree(input: SessionTreeModelInput): SessionTreeEntry[] {
	const { entries, filter } = input;
	const labels = resolveLabels(entries);
	const leafId = effectiveLeafId(entries, input.leafId);
	const active = activeIds(entries, leafId);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	// 旧叶链（root → leaf）算一次：每条节点的「会弃掉多少条」只看它与目标的公共祖先。
	const leafChain = entryChain(byId, leafId);
	const abandonsFor = (newLeafId: string | null): number => {
		const targetChain = entryChain(byId, newLeafId);
		let common = 0;
		while (common < leafChain.length && common < targetChain.length && leafChain[common] === targetChain[common]) {
			common += 1;
		}
		return leafChain.length - common;
	};
	const childrenOf = new Map<string, TurnEntry[]>();
	const topLevel: TurnEntry[] = [];
	for (const entry of entries) {
		if (entry.type === "label") continue;
		const parentId = entry.parentId ?? null;
		if (parentId && byId.has(parentId)) {
			const list = childrenOf.get(parentId);
			if (list) list.push(entry);
			else childrenOf.set(parentId, [entry]);
		} else {
			topLevel.push(entry);
		}
	}

	const build = (entry: TurnEntry): SessionTreeEntry => {
		const kind = kindOf(entry);
		const tools = toolNamesOf(entry);
		const node: SessionTreeEntry = {
			id: entry.id,
			kind,
			...(entry.message?.role ? { role: entry.message.role } : {}),
			preview: previewOf(entry, kind),
			...(tools.length ? { tools } : {}),
			...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
			...(labels.has(entry.id) ? { label: labels.get(entry.id) } : {}),
			active: active.has(entry.id),
			hidden: 0,
			fillsEditor: fillsEditorOf(entry),
			abandons: abandonsFor(newLeafOf(entry)),
			children: [],
		};
		// 挂载一个原始子节点：可见就成子节点，不可见就计数并把它的可见后代提上来。
		const attach = (raw: TurnEntry): void => {
			const rawKind = kindOf(raw);
			if (isVisible(raw, rawKind, filter)) {
				node.children.push(build(raw));
				return;
			}
			node.hidden += 1;
			for (const grandChild of childrenOf.get(raw.id) ?? []) attach(grandChild);
		};
		for (const child of childrenOf.get(entry.id) ?? []) attach(child);
		return node;
	};

	const roots: SessionTreeEntry[] = [];
	const attachRoot = (raw: TurnEntry): void => {
		if (isVisible(raw, kindOf(raw), filter)) {
			roots.push(build(raw));
			return;
		}
		for (const child of childrenOf.get(raw.id) ?? []) attachRoot(child);
	};
	for (const entry of topLevel) attachRoot(entry);
	return roots;
}
