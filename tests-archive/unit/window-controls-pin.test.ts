// @vitest-environment jsdom
/**
 * 顶栏窗口按钮的可见性矩阵（守「置顶在 macOS 上没有入口」这个回归）。
 *
 * 事实源：
 *   - 窗框三键（最小化/最大化/关闭）在 macOS 归系统红绿灯，自绘一份只是重复 → 不渲染；
 *   - 「置顶」系统没有任何原生控件，所以**不能**跟着三键一起消失，否则这个能力根本无从触发；
 *   - 普通浏览器（没有窗口桥）一颗都不渲染；
 *   - 老壳（preload 缺置顶 IPC）只是少那颗图钉，其余照常。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { WindowControls } from "../../web/src/components/WindowControls.js";
import { LanguageProvider } from "../../web/src/i18n.js";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

type Bridge = Record<string, unknown>;

/** 造一份 `window.piDesktop`：platform + 可选窗口桥（缺置顶方法 = 老壳）。 */
function installShell(platform: "darwin" | "win32" | "linux", opts: { pin: boolean; windowBridge?: boolean }) {
	const noop = (): void => {};
	const windowBridge: Bridge = {
		minimize: async () => true,
		toggleMaximize: async () => false,
		close: async () => true,
		isMaximized: async () => false,
		onMaximizedChange: () => noop,
	};
	if (opts.pin) {
		windowBridge.toggleAlwaysOnTop = async () => true;
		windowBridge.isAlwaysOnTop = async () => false;
		windowBridge.onAlwaysOnTopChange = () => noop;
	}
	(window as unknown as { piDesktop?: unknown }).piDesktop = {
		isDesktop: true,
		platform,
		browser: { getState: async () => ({ mode: "agent" }), onState: () => noop },
		...(opts.windowBridge === false ? {} : { window: windowBridge }),
	};
}

function mount() {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	container?.remove();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(LanguageProvider, null, createElement(WindowControls)));
	});
	return container;
}

beforeEach(() => {
	delete (window as unknown as { piDesktop?: unknown }).piDesktop;
});

afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	delete (window as unknown as { piDesktop?: unknown }).piDesktop;
});

const buttons = (el: HTMLElement) => Array.from(el.querySelectorAll("button"));
const pin = (el: HTMLElement) => el.querySelector(".win-ctrl-pin");

describe("WindowControls 的可见性矩阵", () => {
	it("普通浏览器（没有窗口桥）一颗都不渲染", () => {
		const dom = mount();
		expect(buttons(dom)).toHaveLength(0);
	});

	it("Windows/Linux 壳：图钉 + 最小化/最大化/关闭", () => {
		installShell("win32", { pin: true });
		const dom = mount();
		expect(buttons(dom)).toHaveLength(4);
		expect(pin(dom)).not.toBeNull();
	});

	it("macOS 壳：只留图钉（三键交给系统红绿灯，但置顶没有原生替代）", () => {
		installShell("darwin", { pin: true });
		const dom = mount();
		expect(buttons(dom)).toHaveLength(1);
		expect(pin(dom)).not.toBeNull();
	});

	it("macOS + 老壳（preload 缺置顶 IPC）：整组不渲染，但也不抛错", () => {
		installShell("darwin", { pin: false });
		const dom = mount();
		expect(buttons(dom)).toHaveLength(0);
	});

	it("老壳缺置顶 IPC 时 Windows 上只是少一颗图钉", () => {
		installShell("win32", { pin: false });
		const dom = mount();
		expect(buttons(dom)).toHaveLength(3);
		expect(pin(dom)).toBeNull();
	});
});
