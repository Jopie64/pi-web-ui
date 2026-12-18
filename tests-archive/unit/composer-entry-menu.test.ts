// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ChatInput } from "../../web/src/components/ChatInput.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { getContextMenu, resetContextMenu } from "../../web/src/context-menu-state.js";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { UiEntryMenuProvider } from "../../web/src/ui-entry-menu.js";
import type { UiLayoutPrefs } from "../../web/src/types.js";
import type { UiSlotEntry } from "../../web/src/ui-slots.js";

let root: Root | null = null;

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

function mount(composerActions: UiSlotEntry[], layout?: UiLayoutPrefs) {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	setAppGlobals({ ready: true });
	localStorage.setItem("pi-web-ui:lang", "zh");
	const sent: unknown[] = [];
	setAppSend((m) => {
		sent.push(m);
		return true;
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(
					UiEntryMenuProvider,
					{ layout } as any,
					createElement(TemplateProvider, {
						currentModelId: null,
						children: createElement(ChatInput, {
							sessionId: "sess-1",
							streaming: false,
							messages: [],
							slashCommands: [],
							modelState: null,
							models: [],
							modelsLoading: false,
							defaultModel: null,
							attachments: [],
							onRemoveAttachment: () => {},
							onAddImageFiles: () => {},
							onAddLocalFiles: () => {},
							onNotice: () => {},
							onSent: () => {},
							onManageModels: () => {},
							providerKeys: {},
							quickPhrases: [],
							quickPhrasesEnabled: false,
							composerActions,
						}),
					}),
				),
			),
		);
	});
	return { container, sent };
}

afterEach(() => {
	resetContextMenu();
	resetAppGlobals();
	setAppSend(null);
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	document.body.innerHTML = "";
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("输入框工具栏条目的右键「隐藏」", () => {
	it("右键任意宿主按钮（模板 / 附件 …）都弹出该条目的菜单", () => {
		const { container } = mount([entry("host:composer-upload"), entry("host:composer-templates")]);
		const btn = container.querySelector('button[data-slot-entry="host:composer-templates"]');
		expect(btn).toBeNull();
		// 宿主节点自己不认插槽 id：靠锚点（display: contents）承接右键。
		const anchors = container.querySelectorAll(".composer-tools-left .ui-entry-anchor");
		expect(anchors.length).toBeGreaterThan(0);
		const templateAnchor = Array.from(anchors).find((a) => a.querySelector(".tpl-open"));
		expect(templateAnchor).toBeTruthy();

		act(() => {
			templateAnchor!.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }),
			);
		});
		const menu = getContextMenu();
		expect(menu?.target.id).toBe("host:composer-templates");
		expect(menu?.entries.map((e) => e.id)).toEqual(["host:hide-item"]);
	});

	it("点「隐藏」写进 uiLayout.hidden（与设置页同一个字段）", () => {
		const { container, sent } = mount([entry("host:composer-upload")], { shown: ["host:composer-upload"] });
		const anchor = container.querySelector(".composer-tools-left .ui-entry-anchor")!;
		act(() => {
			anchor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		});
		const menu = getContextMenu();
		act(() => {
			menu!.onHostAction?.(
				menu!.entries.find((e) => e.id === "host:hide-item")!,
				menu!.target,
			);
		});
		const msg = sent[0] as { type: string; uiLayout?: UiLayoutPrefs } | undefined;
		expect(msg?.type).toBe("set_settings");
		expect(msg?.uiLayout?.hidden).toEqual(["host:composer-upload"]);
		expect(msg?.uiLayout?.shown).toEqual([]);
	});
});
