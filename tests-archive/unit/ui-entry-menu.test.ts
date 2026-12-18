// @vitest-environment jsdom
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent as ReactMouseEvent } from "react";
import { appSend } from "../../web/src/app-globals.js";
import { getContextMenu, resetContextMenu } from "../../web/src/context-menu-state.js";
import { zh } from "../../web/src/i18n.js";
import type { Translate } from "../../web/src/i18n.js";
import type { UiLayoutPrefs } from "../../web/src/types.js";
import type { UiSlotEntry } from "../../web/src/ui-slots.js";
import {
	hasUiEntryOverrides,
	hideUiEntry,
	isHideableUiEntry,
	moveUiEntryToBar,
	openUiEntryMenu,
} from "../../web/src/ui-entry-menu.js";

vi.mock("../../web/src/app-globals", () => ({ appSend: vi.fn() }));

const t = ((key: string) => (zh as Record<string, string>)[key] ?? key) as Translate;

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

afterEach(() => {
	resetContextMenu();
	vi.clearAllMocks();
});

function entry(id: string, extra: Partial<UiSlotEntry> = {}): UiSlotEntry {
	return {
		id,
		slot: "composer.actions",
		source: "host",
		label: id,
		kind: "action",
		order: 100,
		align: "start",
		hidden: false,
		userOverrides: [],
		arrangedBy: [],
		...extra,
	};
}

function fakeEvent(): ReactMouseEvent {
	return {
		clientX: 12,
		clientY: 34,
		preventDefault: () => {},
		stopPropagation: () => {},
	} as unknown as ReactMouseEvent;
}

function menuIds(): string[] {
	return (getContextMenu()?.entries ?? []).map((e) => e.id);
}

describe("isHideableUiEntry（右键隐藏的准入）", () => {
	it("必需项与布局页不列出的分区不给隐藏（否则用户没有地方能恢复）", () => {
		expect(isHideableUiEntry("host:settings")).toBe(false);
		expect(isHideableUiEntry("host:history")).toBe(false);
		expect(isHideableUiEntry("host:files")).toBe(false);
		expect(isHideableUiEntry("host:lp-history")).toBe(false);
		expect(isHideableUiEntry("host:lp-running")).toBe(false);
	});

	it("设置页能隐藏的条目都能右键隐藏（截图按钮 / 群组 / 智能体 / 底栏徽标）", () => {
		expect(isHideableUiEntry("host:composer-screenshot")).toBe(true);
		expect(isHideableUiEntry("host:lp-groups")).toBe(true);
		expect(isHideableUiEntry("host:lp-agents")).toBe(true);
		expect(isHideableUiEntry("host:ctx")).toBe(true);
	});
});

describe("layout 写入（与布局页同一份实现）", () => {
	it("隐藏：进 hidden、出 shown，其它字段原样保留", () => {
		const layout: UiLayoutPrefs = { hidden: ["x"], shown: ["host:composer-screenshot", "y"], order: ["z"] };
		const next = hideUiEntry(layout, "host:composer-screenshot");
		expect(next.hidden).toEqual(["x", "host:composer-screenshot"]);
		expect(next.shown).toEqual(["y"]);
		expect(next.order).toEqual(["z"]);
	});

	it("换栏位：竖向栏位补居中，其它对齐不被覆盖", () => {
		const next = moveUiEntryToBar({ align: { a: "end" } }, "host:ctx", "left");
		expect(next.slots?.["host:ctx"]).toBe("sidebar.left");
		expect(next.align?.["host:ctx"]).toBe("center");
		expect(next.align?.a).toBe("end");
		const bottom = moveUiEntryToBar(undefined, "host:ctx", "bottom");
		expect(bottom.slots?.["host:ctx"]).toBe("bottombar");
		expect(bottom.align).toBeUndefined();
	});

	it("有用户覆盖才给「恢复」", () => {
		expect(hasUiEntryOverrides(undefined, entry("host:chat"))).toBe(false);
		expect(hasUiEntryOverrides(undefined, entry("host:chat", { userOverrides: ["hidden"] }))).toBe(true);
		expect(hasUiEntryOverrides({ order: ["host:chat"] }, entry("host:chat"))).toBe(true);
	});
});

describe("openUiEntryMenu（菜单内容与动作）", () => {
	it("栏位条目：给「换到另外三条栏」，不给当前栏；有「隐藏」", () => {
		openUiEntryMenu({ event: fakeEvent(), entry: entry("host:chat"), t, bar: "top" });
		const ids = menuIds();
		expect(ids).toContain("host:move-bottom");
		expect(ids).toContain("host:move-left");
		expect(ids).toContain("host:move-right");
		expect(ids).not.toContain("host:move-top");
		expect(ids).toContain("host:hide-item");
		expect(ids).not.toContain("host:restore-item");
	});

	it("非栏位条目（输入框 / 左栏分区）：只给「隐藏」，不提供换栏位", () => {
		openUiEntryMenu({ event: fakeEvent(), entry: entry("host:composer-screenshot"), t });
		expect(menuIds()).toEqual(["host:hide-item"]);
	});

	it("必需项没有「隐藏」（设置/历史/文件面板）", () => {
		openUiEntryMenu({ event: fakeEvent(), entry: entry("host:settings"), t });
		expect(menuIds()).not.toContain("host:hide-item");
	});

	it("菜单文案走中文文案表，且插件扩展项追加在最后", () => {
		openUiEntryMenu({
			event: fakeEvent(),
			entry: entry("host:ctx"),
			t,
			bar: "bottom",
			layout: { order: ["host:ctx"] },
			uiContextEntries: [entry("plugin-x:act")],
		});
		const menu = getContextMenu();
		const hide = menu?.entries.find((e) => e.id === "host:hide-item");
		expect(hide?.label).toBe(zh.uiLayoutHide);
		expect(menu?.entries.some((e) => e.id === "host:restore-item")).toBe(true);
		expect(menu?.entries.at(-1)?.id).toBe("plugin-x:act");
	});

	it("执行「隐藏」只写 uiLayout.hidden（不另立客户端状态）", () => {
		const layout: UiLayoutPrefs = { shown: ["host:composer-screenshot"] };
		openUiEntryMenu({ event: fakeEvent(), entry: entry("host:composer-screenshot"), t, layout });
		const hide = getContextMenu()?.entries.find((e) => e.id === "host:hide-item");
		getContextMenu()?.onHostAction?.(hide!, getContextMenu()!.target);
		expect(appSend).toHaveBeenCalledTimes(1);
		const msg = vi.mocked(appSend).mock.calls[0]?.[0] as { type: string; uiLayout?: UiLayoutPrefs };
		expect(msg.type).toBe("set_settings");
		expect(msg.uiLayout?.hidden).toEqual(["host:composer-screenshot"]);
		expect(msg.uiLayout?.shown).toEqual([]);
	});

	it("执行「移到左侧悬浮」写 slots + 竖向居中", () => {
		openUiEntryMenu({ event: fakeEvent(), entry: entry("host:ctx"), t, bar: "bottom" });
		const move = getContextMenu()?.entries.find((e) => e.id === "host:move-left");
		getContextMenu()?.onHostAction?.(move!, getContextMenu()!.target);
		const msg = vi.mocked(appSend).mock.calls[0]?.[0] as { uiLayout?: UiLayoutPrefs };
		expect(msg.uiLayout?.slots?.["host:ctx"]).toBe("sidebar.left");
		expect(msg.uiLayout?.align?.["host:ctx"]).toBe("center");
	});
});

describe("单源守卫：右键隐藏只有一处实现", () => {
	function walk(dir: string): string[] {
		const out: string[] = [];
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			if (statSync(full).isDirectory()) out.push(...walk(full));
			else out.push(full);
		}
		return out;
	}

	it("旧的两份实现已删除（栏位与顶栏各写过一遍）", () => {
		expect(existsSync(join(root, "web/src/features/bar/bar-context-menu.ts"))).toBe(false);
		expect(existsSync(join(root, "web/src/features/topbar/use-topbar-item-menu.ts"))).toBe(false);
	});

	it("菜单项 id 与「右键打开菜单」只出现在 web/src/ui-entry-menu.tsx", () => {
		const files = walk(join(root, "web/src")).filter((f) => /\.(ts|tsx)$/.test(f));
		const offenders = files
			.filter((f) => /host:hide-item|host:restore-item/.test(readFileSync(f, "utf8")))
			.map((f) => relative(root, f).split("\\").join("/"));
		expect(offenders).toEqual(["web/src/ui-entry-menu.tsx"]);
	});
});
