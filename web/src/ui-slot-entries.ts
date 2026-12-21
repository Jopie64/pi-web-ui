import type { UiAlign, UiContribution, UiItemKind, UiSelectOption, UiSlotId } from "../../shared/protocol.js";
export interface UiSlotEntry {
	id: string;
	slot: UiSlotId;
	source: "host" | `plugin:${string}`;
	label: string;
	labelKey?: string;
	labelExplicit?: boolean;
	icon?: string;
	iconSvg?: string;
	hint?: string;
	kind: UiItemKind;
	action?: string;
	view?: string;
	group?: string;
	order: number;
	align: UiAlign;
	hidden: boolean;
	badge?: string;
	checked?: boolean;
	value?: string;
	progress?: number;
	options?: { value: string; label: string }[];
	/** `bare` = 宿主只出遮罩与叠层，弹窗外壳由插件自画。 */
	chrome?: "bare";
	/** 点击时改开这个 `modal.dialog` 条目（而非切视图）。 */
	opens?: string;
	when?: string[];
	children?: UiSlotEntry[];
	userOverrides: string[];
	arrangedBy: string[];
	movedFrom?: UiSlotId;
}

export function createHostSlotEntry(entry: {
	id: string;
	slot: UiSlotId;
	label: string;
	icon?: string;
	kind?: UiItemKind;
	order?: number;
	when?: string[];
}): UiSlotEntry {
	return {
		id: entry.id,
		slot: entry.slot,
		source: "host",
		label: entry.label,
		icon: entry.icon,
		kind: entry.kind ?? "action",
		order: entry.order ?? 100,
		align: "start",
		hidden: false,
		userOverrides: [],
		arrangedBy: [],
		when: entry.when,
	};
}

export interface WorkingEntry extends UiSlotEntry {
	seq: number;
}

export type RankMap = Map<string, number>;

export function isSlotId(v: unknown): v is UiSlotId {
	return typeof v === "string" && (SLOT_IDS as string[]).includes(v);
}

export function pluginLabel(item: UiContribution, zh: boolean): string {
	return zh ? item.label : (item.labelEn ?? item.label);
}

export function pluginHint(item: UiContribution, zh: boolean): string | undefined {
	return zh ? (item.hint ?? item.hintEn) : (item.hintEn ?? item.hint);
}

export function toChildEntry(
	parentId: string,
	slot: UiSlotId,
	source: `plugin:${string}`,
	item: UiContribution,
	zh: boolean,
): UiSlotEntry {
	const id = `${parentId}#${item.id}`;
	const children = childEntries(id, slot, source, item.children, zh);
	const hint = pluginHint(item, zh);
	const options = toSlotOptions(item.options, zh);
	const progress = clampProgress(item.progress);
	return {
		id,
		slot,
		source,
		label: pluginLabel(item, zh),
		labelExplicit: true,
		...(item.icon ? { icon: item.icon } : {}),
		...(item.iconSvg ? { iconSvg: item.iconSvg } : {}),
		...(hint ? { hint } : {}),
		kind: item.kind ?? "action",
		...(item.action ? { action: item.action } : {}),
		...(item.view ? { view: item.view } : {}),
		...(item.group ? { group: item.group } : {}),
		order: item.order ?? 100,
		align: "start",
		hidden: item.hidden ?? false,
		...(item.badge ? { badge: item.badge } : {}),
		...(typeof item.checked === "boolean" ? { checked: item.checked } : {}),
		...(typeof item.value === "string" ? { value: item.value } : {}),
		...(progress !== undefined ? { progress } : {}),
		...(item.when ? { when: item.when } : {}),
		...(options ? { options } : {}),
		...(item.chrome === "bare" ? { chrome: "bare" } : {}),
		...(item.opens ? { opens: item.opens } : {}),
		...(children.length > 0 ? { children } : {}),
		userOverrides: [],
		arrangedBy: [],
	};
}

export function childEntries(
	parentId: string,
	slot: UiSlotId,
	source: `plugin:${string}`,
	children: UiContribution[] | undefined,
	zh: boolean,
): UiSlotEntry[] {
	if (!children?.length) return [];
	return children
		.map((child, index) => ({ entry: toChildEntry(parentId, slot, source, child, zh), index }))
		.sort((a, b) => (a.entry.order === b.entry.order ? a.index - b.index : a.entry.order - b.entry.order))
		.map((x) => x.entry);
}

export function toSlotOptions(
	options: UiSelectOption[] | undefined,
	zh: boolean,
): { value: string; label: string }[] | undefined {
	if (!options?.length) return undefined;
	return options.slice(0, 32).map((o) => ({
		value: o.value,
		label: zh ? (o.label ?? o.labelEn ?? o.value) : (o.labelEn ?? o.label ?? o.value),
	}));
}
export function clampProgress(v: unknown): number | undefined {
	if (v === undefined) return undefined;
	const n = Number(v);
	if (!Number.isFinite(n)) return 0;
	return Math.min(100, Math.max(0, n));
}

export function toWorkingEntry(
	id: string,
	slot: UiSlotId,
	source: `plugin:${string}`,
	item: UiContribution,
	zh: boolean,
	seq: number,
): WorkingEntry {
	const children = childEntries(id, slot, source, item.children, zh);
	const hint = pluginHint(item, zh);
	const progress = clampProgress(item.progress);
	const options = toSlotOptions(item.options, zh);
	return {
		id,
		slot,
		source,
		label: pluginLabel(item, zh),
		labelExplicit: true,
		...(item.icon ? { icon: item.icon } : {}),
		...(item.iconSvg ? { iconSvg: item.iconSvg } : {}),
		...(hint ? { hint } : {}),
		kind: item.kind ?? (slot === "settings.pages" ? "page" : "action"),
		...(item.action ? { action: item.action } : {}),
		...(item.view ? { view: item.view } : {}),
		...(item.group ? { group: item.group } : {}),
		order: item.order ?? 100,
		align: item.align ?? "start",
		hidden: item.hidden ?? false,
		...(item.badge ? { badge: item.badge } : {}),
		...(typeof item.checked === "boolean" ? { checked: item.checked } : {}),
		...(typeof item.value === "string" ? { value: item.value } : {}),
		...(progress !== undefined ? { progress } : {}),
		...(options ? { options } : {}),
		...(item.chrome === "bare" ? { chrome: "bare" } : {}),
		...(item.opens ? { opens: item.opens } : {}),
		...(item.when ? { when: item.when } : {}),
		...(children.length > 0 ? { children } : {}),
		userOverrides: [],
		arrangedBy: [],
		seq,
	};
}

export function sortEntries(entries: WorkingEntry[], rank: RankMap): WorkingEntry[] {
	return [...entries].sort((a, b) => {
		const ra = rank.get(a.id);
		const rb = rank.get(b.id);
		if (ra !== undefined || rb !== undefined) {
			if (ra !== undefined && rb !== undefined) return ra - rb;
			return ra !== undefined ? -1 : 1;
		}
		if (a.order !== b.order) return a.order - b.order;
		return a.seq - b.seq;
	});
}

export const PLUGIN_VIEW_ITEM_ID = "__view";

export function pluginViewItemId(pluginId: string): string {
	return `${pluginId}:${PLUGIN_VIEW_ITEM_ID}`;
}

export function isPluginViewItem(entry: { id: string; source: string }): boolean {
	if (!entry.source.startsWith("plugin:")) return false;
	return entry.id === pluginViewItemId(entry.source.slice("plugin:".length));
}

export const SLOT_IDS: UiSlotId[] = [
	"topbar.primary",
	"topbar.overflow",
	"notice.actions",
	"leftpanel.sections",
	"leftpanel.projects.actions",
	"leftpanel.project",
	"leftpanel.running.actions",
	"leftpanel.running",
	"leftpanel.history.actions",
	"leftpanel.history",
	"leftpanel.sessions",
	"chat.header",
	"chat.empty",
	"message.actions",
	"goalbar.actions",
	"composer.leading",
	"composer.actions",
	"rightpanel.tabs",
	"bottomdock.tabs",
	"terminal.toolbar",
	"scm.toolbar",
	"bottombar",
	"file.preview.toolbar",
	"contextmenu.topbar",
	"contextmenu.message",
	"contextmenu.session",
	"contextmenu.project",
	"contextmenu.file",
	"contextmenu.search",
	"contextmenu.toolcall",
	"contextmenu.bot",
	"tool.card.footer",
	"settings.pages",
	"tasks.panel",
	"modal.dialog",
	"sidebar.left",
	"sidebar.right",
	"device.group.header",
	"device.group.actions",
	"device.group.workspace",
];
