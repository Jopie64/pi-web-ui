import { excludeBuiltinModules } from "../../shared/builtin-modules";
/**
 * 插件 UI 布局的纯函数：钉选 / 排序、旧布局迁移、arrange 操作、分组与溢出、恢复默认。
 * 从 ui-slots.ts 拆出（纯函数，无运行态）。
 */
import type {
	UiAlign,
	UiArrangeOp,
	UiContribution,
	UiLayoutPrefs,
	UiPluginInfo,
	UiSlotId,
} from "../../shared/protocol.js";
import {
	isPluginViewItem,
	isSlotId,
	PLUGIN_VIEW_ITEM_ID,
	pluginViewItemId,
	type RankMap,
	type UiSlotEntry,
	type WorkingEntry,
} from "./ui-slot-entries.js";

export function setPluginViewPinned(
	layout: UiLayoutPrefs | undefined,
	pluginId: string,
	pinned: boolean,
): UiLayoutPrefs {
	const id = pluginViewItemId(pluginId);
	const hidden = (layout?.hidden ?? []).filter((x) => x !== id);
	const shown = (layout?.shown ?? []).filter((x) => x !== id);
	if (pinned) shown.push(id);
	else hidden.push(id);
	return { ...layout, hidden, shown };
}

export function setPluginViewOrder(layout: UiLayoutPrefs | undefined, pluginIds: readonly string[]): UiLayoutPrefs {
	const pluginItemIds = pluginIds.map(pluginViewItemId);
	const pluginSet = new Set(pluginItemIds);
	const order = (layout?.order ?? []).filter((id) => !pluginSet.has(id));
	return { ...layout, order: [...order, ...pluginItemIds] };
}

const SCREENSHOT_ITEM_ID = "host:composer-screenshot";

/**
 * 早期布局快照里没有截图按钮，未登记进 `order` 的条目会排在所有已排序条目之后。
 * 把截图按钮锚定在模板（无模板时锚定附件）之后，老用户也能直接拿到左侧第三个位。
 */
export function migrateScreenshotOrder<T extends UiLayoutPrefs>(src: T): T {
	const order = src.order ?? [];
	if (order.length === 0 || order.includes(SCREENSHOT_ITEM_ID)) return src;
	const anchor = ["host:composer-templates", "host:composer-upload"]
		.map((id) => order.indexOf(id))
		.find((index) => index >= 0);
	if (anchor === undefined) return src;
	const next = [...order];
	next.splice(anchor + 1, 0, SCREENSHOT_ITEM_ID);
	return { ...src, order: next };
}

const BRAND_ITEM_ID = "host:brand";
const BRAND_OLD_IDS: readonly string[] = ["host:brand-logo", "host:brand-name"];

export function migrateBrandLayout<T extends UiLayoutPrefs>(src: T): T {
	const hasOld =
		(src.hidden ?? []).some((id) => BRAND_OLD_IDS.includes(id)) ||
		(src.shown ?? []).some((id) => BRAND_OLD_IDS.includes(id)) ||
		(src.order ?? []).some((id) => BRAND_OLD_IDS.includes(id)) ||
		BRAND_OLD_IDS.some((id) => src.align?.[id] !== undefined) ||
		BRAND_OLD_IDS.some((id) => src.groups?.[id] !== undefined) ||
		BRAND_OLD_IDS.some((id) => src.labels?.[id] !== undefined) ||
		BRAND_OLD_IDS.some((id) => src.slots?.[id] !== undefined);
	if (!hasOld) return src;
	const mapList = (list: string[] | undefined): string[] | undefined => {
		if (!list) return undefined;
		const out: string[] = [];
		for (const id of list) {
			const mapped = BRAND_OLD_IDS.includes(id) ? BRAND_ITEM_ID : id;
			if (!out.includes(mapped)) out.push(mapped);
		}
		return out;
	};
	const foldDict = (
		dict: Record<string, string> | undefined,
		logoFirst: boolean,
	): Record<string, string> | undefined => {
		if (!dict) return undefined;
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(dict)) {
			if (BRAND_OLD_IDS.includes(k)) continue;
			out[k] = v;
		}
		if (out[BRAND_ITEM_ID] === undefined) {
			const picked = logoFirst
				? (dict[BRAND_OLD_IDS[0]!] ?? dict[BRAND_OLD_IDS[1]!])
				: (dict[BRAND_OLD_IDS[1]!] ?? dict[BRAND_OLD_IDS[0]!]);
			if (picked !== undefined) out[BRAND_ITEM_ID] = picked;
		}
		return out;
	};
	const foldAlign = (dict: Record<string, UiAlign> | undefined): Record<string, UiAlign> | undefined => {
		if (!dict) return undefined;
		const out: Record<string, UiAlign> = {};
		for (const [k, v] of Object.entries(dict)) {
			if (BRAND_OLD_IDS.includes(k)) continue;
			out[k] = v;
		}
		if (out[BRAND_ITEM_ID] === undefined) {
			const picked = dict[BRAND_OLD_IDS[0]!] ?? dict[BRAND_OLD_IDS[1]!];
			if (picked !== undefined) out[BRAND_ITEM_ID] = picked;
		}
		return out;
	};
	const foldSlots = (dict: Record<string, UiSlotId> | undefined): Record<string, UiSlotId> | undefined => {
		if (!dict) return undefined;
		const out: Record<string, UiSlotId> = {};
		for (const [k, v] of Object.entries(dict)) {
			if (BRAND_OLD_IDS.includes(k)) continue;
			out[k] = v;
		}
		if (out[BRAND_ITEM_ID] === undefined) {
			const picked = dict[BRAND_OLD_IDS[0]!] ?? dict[BRAND_OLD_IDS[1]!];
			if (picked !== undefined) out[BRAND_ITEM_ID] = picked;
		}
		return out;
	};
	return {
		...src,
		...(src.hidden ? { hidden: mapList(src.hidden) } : {}),
		...(src.shown ? { shown: mapList(src.shown) } : {}),
		...(src.order ? { order: mapList(src.order) } : {}),
		...(src.groups ? { groups: foldDict(src.groups, true) } : {}),
		...(src.labels ? { labels: foldDict(src.labels, false) } : {}),
		...(src.align ? { align: foldAlign(src.align) } : {}),
		...(src.slots ? { slots: foldSlots(src.slots) } : {}),
	};
}

export function toSlotEntry(entry: WorkingEntry, userOverrides: string[]): UiSlotEntry {
	const out: UiSlotEntry = { ...entry, userOverrides };
	delete (out as Partial<WorkingEntry>).seq;
	return out;
}

export function applyArrange(byId: Map<string, WorkingEntry>, op: UiArrangeOp, pluginId: string): void {
	const entry = byId.get(op.id);
	if (!entry) return;
	let applied = false;
	if (op.hide !== undefined) {
		entry.hidden = op.hide;
		applied = true;
	}
	if (op.group !== undefined) {
		entry.group = op.group;
		applied = true;
	}
	if (op.order !== undefined) {
		entry.order = op.order;
		applied = true;
	}
	if (op.align !== undefined) {
		entry.align = op.align;
		applied = true;
	}
	if (op.label !== undefined) {
		entry.label = op.label;
		entry.labelExplicit = true;
		applied = true;
	}
	if (op.hint !== undefined) {
		entry.hint = op.hint;
		applied = true;
	}
	if (op.icon !== undefined) {
		entry.icon = op.icon;
		applied = true;
	}
	if (op.iconSvg !== undefined) {
		entry.iconSvg = op.iconSvg || undefined;
		applied = true;
	}
	if (op.slot !== undefined && isSlotId(op.slot) && op.slot !== entry.slot) {
		entry.movedFrom = entry.movedFrom ?? entry.slot;
		entry.slot = op.slot;
		applied = true;
	}
	if (applied && entry.source !== `plugin:${pluginId}` && !entry.arrangedBy.includes(pluginId)) {
		entry.arrangedBy.push(pluginId);
	}
}

export function groupByAlign(entries: UiSlotEntry[]): {
	start: UiSlotEntry[];
	center: UiSlotEntry[];
	end: UiSlotEntry[];
} {
	const start: UiSlotEntry[] = [];
	const center: UiSlotEntry[] = [];
	const end: UiSlotEntry[] = [];
	for (const e of entries) {
		if (e.align === "end") end.push(e);
		else if (e.align === "center") center.push(e);
		else start.push(e);
	}
	return { start, center, end };
}

export function splitOverflow(entries: UiSlotEntry[], max: number): { inline: UiSlotEntry[]; overflow: UiSlotEntry[] } {
	const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
	if (limit >= entries.length) return { inline: [...entries], overflow: [] };
	return { inline: entries.slice(0, limit), overflow: entries.slice(limit) };
}

export function restoreUiItem(layout: UiLayoutPrefs | undefined, id: string): UiLayoutPrefs {
	const src = layout ?? {};
	const next: UiLayoutPrefs = {};
	const dropIds = id === BRAND_ITEM_ID ? [id, ...BRAND_OLD_IDS] : [id];
	const hidden = (src.hidden ?? []).filter((x) => !dropIds.includes(x));
	const shown = (src.shown ?? []).filter((x) => !dropIds.includes(x));
	const order = (src.order ?? []).filter((x) => !dropIds.includes(x));
	if (hidden.length > 0) next.hidden = hidden;
	if (shown.length > 0) next.shown = shown;
	if (order.length > 0) next.order = order;
	let groups = omitKey(src.groups, id);
	let labels = omitKey(src.labels, id);
	let align = omitKey(src.align, id);
	let slots = omitKey(src.slots, id);
	if (id === BRAND_ITEM_ID) {
		for (const old of BRAND_OLD_IDS) {
			groups = omitKey(groups, old);
			labels = omitKey(labels, old);
			align = omitKey(align, old);
			slots = omitKey(slots, old);
		}
	}
	if (groups) next.groups = groups;
	if (labels) next.labels = labels;
	if (align) next.align = align;
	if (slots) next.slots = slots;
	if (src.topbarText !== undefined) next.topbarText = src.topbarText;
	if (src.sideDockFloat !== undefined) next.sideDockFloat = src.sideDockFloat;
	return next;
}

export function restoreAllUi(): UiLayoutPrefs {
	return {};
}

export function omitKey<T>(rec: Record<string, T> | undefined, key: string): Record<string, T> | undefined {
	if (!rec) return undefined;
	const out: Record<string, T> = {};
	let kept = false;
	for (const [k, v] of Object.entries(rec)) {
		if (k === key) continue;
		out[k] = v;
		kept = true;
	}
	return kept ? out : undefined;
}

export function withPluginViewItems(plugins: UiPluginInfo[]): UiPluginInfo[] {
	return excludeBuiltinModules(plugins).map((p) => {
		if (p.view === false) return p;
		const items = p.ui?.items ?? [];
		if (items.some((it) => it.id === PLUGIN_VIEW_ITEM_ID)) return p;
		const viewItem: UiContribution = {
			id: PLUGIN_VIEW_ITEM_ID,
			slot: "topbar.primary",
			label: p.name,
			...(p.nameEn ? { labelEn: p.nameEn } : {}),
			...(p.icon ? { icon: p.icon } : {}),
			...(p.iconSvg ? { iconSvg: p.iconSvg } : {}),
			kind: "view",
			view: `plugin:${p.id}`,
			order: 23,
			align: "end",
			hidden: true,
		};
		return {
			...p,
			ui: { items: [...items, viewItem], arrange: p.ui?.arrange ?? [] },
		};
	});
}

export function placeTopbarPluginViews(entries: WorkingEntry[], rank: RankMap): WorkingEntry[] {
	const unrankedViews = entries.filter((entry) => isPluginViewItem(entry) && !rank.has(entry.id));
	if (unrankedViews.length === 0) return entries;
	const rest = entries.filter((entry) => !isPluginViewItem(entry) || rank.has(entry.id));
	const anchor =
		["host:git", "host:terminal", "host:chat"]
			.map((id) => rest.findIndex((entry) => entry.id === id))
			.find((index) => index >= 0) ?? -1;
	const panel = rest.findIndex((entry) => entry.id === "host:plugins");
	let insertAt = anchor + 1;
	if (panel >= insertAt) insertAt = panel;
	insertAt = Math.max(0, Math.min(insertAt, rest.length));
	return [...rest.slice(0, insertAt), ...unrankedViews, ...rest.slice(insertAt)];
}
