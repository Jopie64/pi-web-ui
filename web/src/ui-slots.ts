import type {
	UiAlign,
	UiArrangeOp,
	UiSlotCardinality,
	UiSlotSpec,
	UiContribution,
	UiItemKind,
	UiLayoutPrefs,
	UiPluginInfo,
	UiSelectOption,
	UiSlotId,
} from "./types";
import { LP_SECTION_ENTRY_ID } from "./left-sections";
import { excludeBuiltinModules } from "../../shared/builtin-modules";
import { isZhLocale } from "./pick-locale";

export type {
	UiAlign,
	UiArrangeOp,
	UiSlotCardinality,
	UiSlotSpec,
	UiContribution,
	UiItemKind,
	UiLayoutPrefs,
	UiPluginInfo,
	UiSelectOption,
	UiSlotId,
};

export interface UiDiagnostic {
	level: UiDiagnosticLevel;
	pluginId?: string;
	entryId?: string;
	slot?: UiSlotId;
	message: string;
}

type UiDiagnosticLevel = "info" | "warn" | "error";

const UI_ITEM_KINDS: ReadonlySet<string> = new Set([
	"view",
	"action",
	"badge",
	"menu",
	"page",
	"organizer",
	"divider",
	"toggle",
	"input",
	"progress",
	"select",
]);

const KNOWN_WHEN_VALUES: ReadonlySet<string> = new Set([
	"disabled",
	"always",
	"never",
	"file.isDir",
	"file.isFile",
	"session.isRunning",
	"message.hasSelection",
	"search.isSession",
	"search.isProject",
	"search.isFile",
	"search.isFolder",
	"search.isPlugin",
]);

export type { UiSlotEntry } from "./ui-slot-entries.js";
export { createHostSlotEntry, isPluginViewItem, pluginViewItemId } from "./ui-slot-entries.js";
export { withPluginViewItems } from "./ui-slot-layout.js";
export {
	groupByAlign,
	restoreAllUi,
	restoreUiItem,
	setPluginViewOrder,
	setPluginViewPinned,
	splitOverflow,
} from "./ui-slot-layout.js";

export const REQUIRED_TOPBAR_ITEM_IDS: ReadonlySet<string> = new Set(["host:settings", "host:history", "host:files"]);

export const HIDDEN_FROM_LAYOUT_ITEM_IDS: ReadonlySet<string> = new Set([
	"host:history",
	"host:files",
	// 左栏「运行的对话 / 历史」两个分区自左栏改版后已并入「最近项目」树（LeftPanel 的 sectionNodes
	// 里 convs / sessions 恒为 null），布局页再给它们开关只会让用户以为能控制，故不再展示。
	"host:lp-running",
	"host:lp-history",
]);

import {
	isSlotId,
	sortEntries,
	toWorkingEntry,
	SLOT_IDS,
	type RankMap,
	type UiSlotEntry,
	type WorkingEntry,
} from "./ui-slot-entries.js";
import {
	applyArrange,
	migrateBrandLayout,
	migrateScreenshotOrder,
	placeTopbarPluginViews,
	toSlotEntry,
} from "./ui-slot-layout.js";

import {
	applyUiSlotCardinality,
	BUILTIN_UI_ITEMS,
	uiSlotCardinality,
	UI_SLOT_SPECS,
	type BuiltinUiItem,
} from "./ui-slot-catalog.js";
export { BUILTIN_UI_ITEMS, UI_SLOT_SPECS } from "./ui-slot-catalog.js";
export type { BuiltinUiItem } from "./ui-slot-catalog.js";

export function buildUiSlots(
	plugins: UiPluginInfo[],
	opts: {
		locale: string;
		t: (key: string) => string;
		disabledPlugins?: string[];
		layout?: UiLayoutPrefs;
		diagnostics?: UiDiagnostic[];
	},
): Record<UiSlotId, UiSlotEntry[]> {
	const zh = isZhLocale(opts.locale);
	const disabled = new Set(opts.disabledPlugins ?? []);
	const layout = migrateScreenshotOrder(migrateBrandLayout(opts.layout ?? {}));
	const diag = (d: Omit<UiDiagnostic, "level"> & { level?: UiDiagnosticLevel }): void => {
		opts.diagnostics?.push({ level: d.level ?? "warn", ...d });
	};

	const byId = new Map<string, WorkingEntry>();
	let seq = 0;

	for (const item of BUILTIN_UI_ITEMS) {
		byId.set(item.id, {
			id: item.id,
			slot: item.slot,
			source: "host",
			label: opts.t(item.labelKey),
			labelKey: item.labelKey,
			...(item.icon ? { icon: item.icon } : {}),
			kind: item.kind,
			...(item.view ? { view: item.view } : {}),
			...(item.group ? { group: item.group } : {}),
			order: item.order ?? 100,
			align: item.align ?? "start",
			hidden: item.hidden ?? false,
			userOverrides: [],
			arrangedBy: [],
			seq: seq++,
		});
	}

	for (const plugin of plugins) {
		if (disabled.has(plugin.id)) {
			const itemCount = plugin.ui?.items?.length ?? 0;
			const arrangeCount = plugin.ui?.arrange?.length ?? 0;
			if (itemCount > 0 || arrangeCount > 0) {
				diag({
					level: "info",
					pluginId: plugin.id,
					message: `plugin "${plugin.id}" is disabled by the user — its ${itemCount} UI item(s) are not rendered`,
				});
			}
			continue;
		}
		if (plugin.error) {
			diag({
				level: "error",
				pluginId: plugin.id,
				message: `plugin "${plugin.id}" failed to activate (${plugin.error}) — its UI items are not rendered`,
			});
			continue;
		}
		const source = `plugin:${plugin.id}` as const;
		for (const item of plugin.ui?.items ?? []) {
			if (!isSlotId(item.slot)) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					message: `item "${plugin.id}:${item.id}" declares unknown slot "${String(item.slot)}" — dropped (valid slots: see docs/archive/architecture-plugins.md)`,
				});
				continue;
			}
			if (item.slot === "leftpanel.sections" && item.kind !== "view") {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item "${plugin.id}:${item.id}" targets leftpanel.sections: only kind="view" (a plugin section) is accepted — dropped`,
				});
				continue;
			}
			if (item.kind && !UI_ITEM_KINDS.has(item.kind)) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item "${plugin.id}:${item.id}" declares unknown kind "${item.kind}" — the render layer falls back to a plain button`,
				});
			}
			if (Array.isArray(item.when)) {
				for (const w of item.when) {
					if (!KNOWN_WHEN_VALUES.has(w))
						diag({
							pluginId: plugin.id,
							entryId: item.id,
							slot: item.slot,
							message: `item "${plugin.id}:${item.id}" declares when:"${w}" which the host does not know — it is ignored (the item still renders)`,
						});
				}
			} else if (item.when !== undefined) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item "${plugin.id}:${item.id}" has a non-array "when" — ignored`,
				});
			}
			const id = `${plugin.id}:${item.id}`;
			const prev = byId.get(id);
			if (prev) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item id "${item.id}" is declared more than once — the later declaration wins (order/visibility are inherited from the first)`,
				});
			}
			byId.set(id, toWorkingEntry(id, item.slot, source, item, zh, prev?.seq ?? seq++));
		}
	}

	for (const plugin of plugins) {
		if (plugin.error || disabled.has(plugin.id)) continue;
		for (const op of plugin.ui?.arrange ?? []) {
			const before = byId.get(op.id);
			applyArrange(byId, op, plugin.id);
			if (!before)
				diag({
					pluginId: plugin.id,
					entryId: op.id,
					message: `arrange target "${op.id}" does not exist — op ignored (is the providing plugin installed / not disabled?)`,
				});
		}
	}

	const overrides = new Map<string, string[]>();
	const mark = (id: string, field: string) => {
		const list = overrides.get(id) ?? [];
		if (!list.includes(field)) list.push(field);
		overrides.set(id, list);
	};
	for (const id of layout.hidden ?? []) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.hidden = true;
		mark(id, "hidden");
	}
	for (const id of layout.shown ?? []) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.hidden = false;
		mark(id, "hidden");
	}
	for (const [id, group] of Object.entries(layout.groups ?? {})) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.group = group;
		mark(id, "group");
	}
	for (const [id, align] of Object.entries(layout.align ?? {})) {
		const entry = byId.get(id);
		if (!entry || (align !== "start" && align !== "center" && align !== "end")) continue;
		entry.align = align;
		mark(id, "align");
	}
	for (const [id, label] of Object.entries(layout.labels ?? {})) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.label = label;
		entry.labelExplicit = true;
		mark(id, "label");
	}
	for (const [id, targetSlot] of Object.entries(layout.slots ?? {})) {
		const entry = byId.get(id);
		if (!entry || !isSlotId(targetSlot)) continue;
		if (entry.slot !== targetSlot) {
			entry.movedFrom = entry.movedFrom ?? entry.slot;
			entry.slot = targetSlot;
			mark(id, "slot");
		}
	}
	for (const id of REQUIRED_TOPBAR_ITEM_IDS) {
		const entry = byId.get(id);
		if (entry) {
			if (!layout.slots?.[id]) {
				entry.slot = "topbar.primary";
			}
			entry.hidden = false;
		}
	}
	const rank: RankMap = new Map();
	(layout.order ?? []).forEach((id, index) => {
		if (!byId.has(id)) return;
		if (!rank.has(id)) rank.set(id, index);
		mark(id, "order");
	});

	for (const id of Object.values(LP_SECTION_ENTRY_ID)) {
		const entry = byId.get(id);
		if (entry && entry.slot !== "leftpanel.sections") {
			diag({ entryId: id, slot: entry.slot, message: `"${id}" must stay in leftpanel.sections — the move is ignored` });
			entry.slot = "leftpanel.sections";
			delete entry.movedFrom;
		}
	}
	const buckets = new Map<UiSlotId, WorkingEntry[]>();
	for (const id of SLOT_IDS) buckets.set(id, []);
	for (const entry of byId.values()) buckets.get(entry.slot)?.push(entry);
	const out = {} as Record<UiSlotId, UiSlotEntry[]>;
	for (const id of SLOT_IDS) {
		const sorted = sortEntries(buckets.get(id) ?? [], rank);
		const placed = id === "topbar.primary" ? placeTopbarPluginViews(sorted, rank) : sorted;
		const resolved = applyUiSlotCardinality(placed, uiSlotCardinality(id));
		if (resolved.winner && resolved.conflicts.length > 0) {
			for (const conflict of resolved.conflicts) {
				diag({
					level: "error",
					pluginId: conflict.source.startsWith("plugin:") ? conflict.source.slice("plugin:".length) : undefined,
					entryId: conflict.id,
					slot: id,
					message: `slot "${id}" is single-cardinality; "${resolved.winner.id}" won and "${conflict.id}" was hidden`,
				});
			}
		}
		out[id] = resolved.entries.map((entry) => toSlotEntry(entry, overrides.get(entry.id) ?? []));
	}
	return out;
}
