import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import { FooterBar } from "../../web/src/components/FooterBar.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { ChatState } from "../../web/src/use-chat.js";
import type { UiSlotEntry } from "../../web/src/ui-slots.js";

function makeChatState(): ChatState {
	return {
		status: "open",
		ready: true,
		state: {
			cwd: "/Volumes/P/project/pi-web-ui",
			sessionFile: null,
			conversationId: "conv-1",
			history: [],
			queue: { steering: [], followUp: [] },
			isStreaming: false,
			streamingMessage: null,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				contextUsage: { tokens: 0, contextWindow: 8000, percent: 0, estimated: false },
				cost: 0,
				totalMessages: 0,
			},
		} as unknown as ChatState["state"],
		activeConversationId: "conv-1",
		conversations: [],
		elsewhere: [],
		sessions: [],
		projects: [],
		terminals: [],
		bgServers: [],
		pathCompletions: [],
		notices: [],
		statuses: [],
	} as unknown as ChatState;
}

function entry(over: Partial<UiSlotEntry> & Pick<UiSlotEntry, "id">): UiSlotEntry {
	return {
		slot: "bottombar",
		source: "host",
		label: over.id,
		kind: "action",
		order: 10,
		align: "start",
		hidden: false,
		userOverrides: [],
		arrangedBy: [],
		...over,
	};
}

const BAR_ITEMS: UiSlotEntry[] = [
	entry({ id: "host:cwd" }),
	entry({ id: "host:search", label: "搜索", align: "center", icon: "search" }),
];

function measureStatusbar() {
	const box = (sel: string) => {
		const el = document.querySelector(sel);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		const style = getComputedStyle(el);
		return {
			top: r.top,
			bottom: r.bottom,
			left: r.left,
			right: r.right,
			width: r.width,
			height: r.height,
			cy: (r.top + r.bottom) / 2,
			color: style.color,
			display: style.display,
			alignItems: style.alignItems,
			flexShrink: style.flexShrink,
		};
	};
	const barEl = document.querySelector(".statusbar");
	return {
		bar: box(".statusbar"),
		barBorderTop: barEl ? parseFloat(getComputedStyle(barEl).borderTopWidth) : 0,
		center: box(".statusbar-center"),
		search: box('[data-bar-item="host:search"]'),
		icon: box('[data-bar-item="host:search"] .bar-item-icon'),
		label: box('[data-bar-item="host:search"] .bar-item-text'),
		cwd: box('[data-bar-item="host:cwd"]'),
	};
}

describe("状态栏中间组对齐（迁移自 statusbar-center-align）", () => {
	afterEach(() => {
		resetAppGlobals();
	});

	it("搜索的图标与文字和相邻状态项同一条水平线，窄屏下不被压扁或裁切", async () => {
		await page.viewport(1280, 300);
		setAppGlobals({ ready: true, status: "open" });

		await render(
			createElement(
				"div",
				{
					style: { position: "fixed", inset: 0, display: "flex", flexDirection: "column", justifyContent: "flex-end" },
				},
				createElement(
					LanguageProvider,
					null,
					createElement(FooterBar, { chat: makeChatState(), bottombarItems: BAR_ITEMS }),
				),
			),
		);

		await expect.element(page.getByText("搜索")).toBeVisible();

		const wide = measureStatusbar();
		expect(wide.center?.display).toBe("flex");
		expect(wide.center?.alignItems).toBe("center");
		expect(wide.center?.flexShrink).toBe("0");
		expect(Math.abs((wide.search?.top ?? 0) - (wide.cwd?.top ?? 0))).toBeLessThan(0.5);
		expect(Math.abs((wide.search?.bottom ?? 0) - (wide.cwd?.bottom ?? 0))).toBeLessThan(0.5);

		const barContentCenter = ((wide.bar?.top ?? 0) + wide.barBorderTop + (wide.bar?.bottom ?? 0)) / 2;
		expect(Math.abs((wide.search?.cy ?? 0) - barContentCenter)).toBeLessThan(0.5);
		expect(Math.abs((wide.icon?.cy ?? 0) - (wide.search?.cy ?? 0))).toBeLessThan(0.5);
		expect(Math.abs((wide.label?.cy ?? 0) - (wide.search?.cy ?? 0))).toBeLessThan(0.5);
		expect(wide.search?.color).toBe(wide.cwd?.color);

		await page.viewport(900, 300);
		const narrow = measureStatusbar();
		expect(narrow.search?.width).toBe(wide.search?.width);
		expect((narrow.search?.right ?? 0) <= (narrow.bar?.right ?? 0) - 1).toBe(true);
		expect(Math.abs((narrow.search?.cy ?? 0) - (narrow.cwd?.cy ?? 0))).toBeLessThan(0.5);
	});
});
